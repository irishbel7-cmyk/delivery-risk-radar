/**
 * twg.js — Teamwork Graph (TWG) client for Delivery Risk Radar.
 *
 * Facts from the Codegeist prep (verified against docs + the Nov 2026
 * tutorial "build a Rovo agent on the Atlassian Teamwork Graph API in Forge"):
 *  - Endpoint per site: POST https://<site>.atlassian.net/gateway/api/graphql/twg
 *  - Curated queries ONLY — raw Cypher at request time is rejected.
 *  - Every query MUST carry an operation name `company_operation`
 *    (company >= 3 chars, operation >= 4 chars). Without it the API
 *    answers HTTP 200 with a DataFetchingException — checking `res.ok`
 *    alone gives a false pass.
 *  - Paging: `first` max 25 per page.
 *  - Rate limit: ~128 calls in 20s can return empty lists — retry with
 *    backoff, and mark answers "incomplete" when a source could not be read.
 *
 * HONEST LIMIT: only ONE curated query name is verified from the prep
 * (`atlassianUserAssignedJiraWorkItems`). The other query documents below
 * are DRAFTS — their exact curated-query name and fields MUST be confirmed
 * against the live TWG schema
 * (https://<site>.atlassian.net/gateway/api/graphql/twg/schema, ~172 KB)
 * during the week-1 spike. Until then, index.js falls back to Jira REST
 * for the same data, so the app still works if a draft query is wrong.
 * Every draft is marked `status: 'draft'` in the QUERIES registry.
 *
 * Testability: every function takes an optional `fetchImpl` (a
 * `(path, init) => Promise<{ok, status, json()}>`). When omitted, the
 * default implementation calls the TWG endpoint via @forge/api
 * (lazy dynamic import, so this module can be unit-tested without
 * @forge/api installed).
 */

export const TWG_PATH = '/gateway/api/graphql/twg';

/** Maximum page size the TWG API accepts (`first`). */
export const MAX_PAGE_SIZE = 25;

/** Default retry budget for transient failures. */
export const DEFAULT_MAX_RETRIES = 3;

/** Base delay (ms) for exponential backoff: attempt n waits base * 2^n. */
export const DEFAULT_BACKOFF_BASE_MS = 500;

/**
 * Error thrown when a TWG call fails. `incomplete` is true when the
 * caller should tell the user the answer may be partial.
 */
export class TwgError extends Error {
  /**
   * @param {string} message
   * @param {{ incomplete?: boolean, status?: number, cause?: unknown }} [opts]
   */
  constructor(message, opts = {}) {
    super(message);
    this.name = 'TwgError';
    this.incomplete = opts.incomplete !== false;
    this.status = opts.status ?? null;
    this.cause = opts.cause ?? null;
  }
}

/**
 * Validate a TWG operation name: `company_operation`, company >= 3 chars,
 * operation >= 4 chars, letters/digits/underscore only.
 * @param {string} name
 * @throws {Error} when invalid
 */
export function validateOperationName(name) {
  if (typeof name !== 'string') {
    throw new Error(`TWG operation name must be a string, got ${typeof name}.`);
  }
  const match = /^([A-Za-z][A-Za-z0-9_]*)_([A-Za-z][A-Za-z0-9_]*)$/.exec(name);
  if (!match) {
    throw new Error(
      `Invalid TWG operation name "${name}": expected "company_operation" ` +
      `(letters/digits/underscore).`,
    );
  }
  const [, company, operation] = match;
  if (company.length < 3) {
    throw new Error(
      `Invalid TWG operation name "${name}": company part "${company}" ` +
      `must be at least 3 characters.`,
    );
  }
  if (operation.length < 4) {
    throw new Error(
      `Invalid TWG operation name "${name}": operation part "${operation}" ` +
      `must be at least 4 characters.`,
    );
  }
  return name;
}

/** Sleep helper (injectable in tests via `sleepImpl`). */
export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Default transport: POST to the TWG endpoint as the current user.
 * Kept behind a dynamic import so unit tests can run without @forge/api.
 * @param {string} path
 * @param {Object} init
 */
export async function defaultFetchImpl(path, init) {
  const apiModule = await import('@forge/api');
  const api = apiModule.default?.default || apiModule.default || apiModule;
  // NOTE: `route` is a template TAG — route('/some/path') returns route "/"
  // only (verified against @forge/api 8.6.1 safeUrl.js). Our paths are
  // internal constants, so assumeTrustedRoute is the correct constructor.
  const assumeTrustedRoute =
    apiModule.assumeTrustedRoute || apiModule.default?.assumeTrustedRoute || api.assumeTrustedRoute;
  let res = await api.asUser().requestJira(assumeTrustedRoute(path), init);
  if (res.status === 401 || res.status === 403) {
    // No user context (or user lacks access): retry as the app, which the
    // read:graph:* scopes authorize.
    res = await api.asApp().requestJira(assumeTrustedRoute(path), init);
  }
  return {
    ok: res.ok,
    status: res.status,
    json: () => res.json(),
  };
}

/**
 * Run one TWG GraphQL query with retry + backoff.
 *
 * @param {Object} opts
 * @param {string} opts.operationName - validated `company_operation`
 * @param {string} opts.query - GraphQL document (must define the operation)
 * @param {Object} [opts.variables={}]
 * @param {Function} [opts.fetchImpl=defaultFetchImpl]
 * @param {number} [opts.maxRetries=DEFAULT_MAX_RETRIES]
 * @param {number} [opts.backoffBaseMs=DEFAULT_BACKOFF_BASE_MS]
 * @param {Function} [opts.sleepImpl=sleep]
 * @returns {Promise<{ data: any, errors: any[], incomplete: boolean }>}
 * @throws {TwgError} on transport failure after retries, or on GraphQL errors
 *   (including the HTTP-200 DataFetchingException for a missing/bad
 *   operation name).
 */
export async function runTwgQuery(opts) {
  const {
    operationName,
    query,
    variables = {},
    fetchImpl = defaultFetchImpl,
    maxRetries = DEFAULT_MAX_RETRIES,
    backoffBaseMs = DEFAULT_BACKOFF_BASE_MS,
    sleepImpl = sleep,
  } = opts;

  validateOperationName(operationName);
  if (typeof query !== 'string' || query.trim().length === 0) {
    throw new Error(`TWG query for operation "${operationName}" is empty.`);
  }
  if (Number.isInteger(variables.first) && variables.first > MAX_PAGE_SIZE) {
    throw new Error(
      `TWG paging: "first" must be <= ${MAX_PAGE_SIZE}, got ${variables.first}.`,
    );
  }

  const body = JSON.stringify({ query, variables, operationName });
  let lastError = null;

  for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
    try {
      const res = await fetchImpl(TWG_PATH, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body,
      });

      if (!res.ok) {
        // 429 / 5xx are transient: retry. Other 4xx are not.
        if ((res.status === 429 || res.status >= 500) && attempt < maxRetries) {
          lastError = new TwgError(
            `TWG HTTP ${res.status} for operation "${operationName}" (attempt ${attempt + 1}).`,
            { status: res.status },
          );
          await sleepImpl(backoffBaseMs * 2 ** attempt);
          continue;
        }
        throw new TwgError(
          `TWG HTTP ${res.status} for operation "${operationName}".`,
          { status: res.status, incomplete: true },
        );
      }

      const json = await res.json();

      if (Array.isArray(json.errors) && json.errors.length > 0) {
        const messages = json.errors.map((e) => e.message || String(e)).join(' | ');
        // HTTP 200 + errors is how TWG reports a missing/invalid operation
        // name (DataFetchingException) — never silently accept it.
        throw new TwgError(
          `TWG GraphQL errors for operation "${operationName}": ${messages}`,
          { incomplete: true },
        );
      }

      return { data: json.data ?? null, errors: [], incomplete: false };
    } catch (err) {
      if (err instanceof TwgError) throw err;
      lastError = err;
      if (attempt < maxRetries) {
        await sleepImpl(backoffBaseMs * 2 ** attempt);
      }
    }
  }

  throw new TwgError(
    `TWG request failed for operation "${operationName}" after ${maxRetries + 1} attempts: ` +
    `${lastError ? lastError.message : 'unknown error'}`,
    { cause: lastError, incomplete: true },
  );
}

/**
 * Fetch all pages of a connection-style TWG query.
 *
 * @param {Object} opts - same as runTwgQuery, plus:
 * @param {Function} opts.extractPage - (data) => { edges: any[], pageInfo: { hasNextPage, endCursor } }
 * @param {number} [opts.pageSize=MAX_PAGE_SIZE]
 * @returns {Promise<{ items: any[], incomplete: boolean, pagesFetched: number }>}
 *   When a page fails after retries, returns the items fetched so far with
 *   `incomplete: true` instead of throwing — the caller must surface that.
 */
export async function fetchAllPages(opts) {
  const { extractPage, pageSize = MAX_PAGE_SIZE, variables = {}, ...rest } = opts;
  if (pageSize > MAX_PAGE_SIZE) {
    throw new Error(`TWG paging: pageSize must be <= ${MAX_PAGE_SIZE}, got ${pageSize}.`);
  }
  if (typeof extractPage !== 'function') {
    throw new Error('fetchAllPages requires an extractPage(data) function.');
  }

  const items = [];
  let cursor = null;
  let pagesFetched = 0;
  let incomplete = false;
  let lastError = null;

  // Safety cap: never loop forever on a broken cursor.
  for (let page = 0; page < 200; page += 1) {
    let result;
    try {
      result = await runTwgQuery({
        ...rest,
        variables: { ...variables, first: pageSize, after: cursor },
      });
    } catch (err) {
      lastError = err;
      incomplete = true;
      break;
    }
    pagesFetched += 1;
    const { edges, pageInfo } = extractPage(result.data);
    items.push(...(edges || []));
    if (!pageInfo || !pageInfo.hasNextPage) break;
    cursor = pageInfo.endCursor;
    if (!cursor) {
      incomplete = true;
      break;
    }
  }

  return { items, incomplete, pagesFetched, error: lastError ? lastError.message : null };
}

// ---------------------------------------------------------------------------
// Curated-query registry.
// `status: 'verified-name'` = the query name comes from Atlassian docs /
// the tutorial cited in the prep. `status: 'draft'` = name + fields are a
// best-effort draft and MUST be confirmed against the live TWG schema
// before deploy; index.js has a Jira REST fallback for the same data.
// ---------------------------------------------------------------------------

export const QUERIES = Object.freeze({
  // Verified 2026-12-19 against the LIVE TWG schema
  // (GET /gateway/api/graphql/twg/schema, Accept: text/plain):
  //  - atlassianUserAssignedJiraWorkItems(userId: ID!, first, after),
  //    node is union -> JiraWorkItem (key, summary, status{name}, dueAt,
  //    createdAt; NO priority, NO updated field exists).
  //  - atlassianTeamMembers(teamAri: ID!, first, after),
  //    node is union -> AtlassianUser (accountId, name, email).
  //  - There is NO issue-links curated query and comments require the
  //    issue ARI (jiraWorkItemComments(id: ID!)), so blocked/comment data
  //    comes from Jira REST instead — see src/index.js.
  assignedWork: Object.freeze({
    operationName: 'riskradar_assignedWork',
    status: 'verified-live-schema',
    document: `query riskradar_assignedWork($userId: ID!, $first: Int!, $after: String) {
      atlassianUserAssignedJiraWorkItems(userId: $userId, first: $first, after: $after) {
        edges {
          node {
            ... on JiraWorkItem {
              id
              key
              summary
              status { name }
              dueAt
              createdAt
            }
          }
        }
        pageInfo { hasNextPage endCursor }
      }
    }`,
  }),

  teamMembers: Object.freeze({
    operationName: 'riskradar_teamMembers',
    status: 'verified-live-schema',
    document: `query riskradar_teamMembers($teamAri: ID!, $first: Int!, $after: String) {
      atlassianTeamMembers(teamAri: $teamAri, first: $first, after: $after) {
        edges {
          node {
            ... on AtlassianUser {
              accountId
              name
              email
            }
          }
        }
        pageInfo { hasNextPage endCursor }
      }
    }`,
  }),
});

/**
 * Extract the `edges`/`pageInfo` of a named connection from TWG data.
 * @param {any} data
 * @param {string} connectionName
 */
export function extractConnection(data, connectionName) {
  const conn = data && data[connectionName];
  if (!conn) return { edges: [], pageInfo: { hasNextPage: false, endCursor: null } };
  return {
    edges: (conn.edges || []).map((e) => e.node || e),
    pageInfo: conn.pageInfo || { hasNextPage: false, endCursor: null },
  };
}

// ---------------------------------------------------------------------------
// Convenience readers used by src/index.js. Each returns
// { items, incomplete, errors } and never throws for a single-source
// failure — the caller decides the fallback.
// ---------------------------------------------------------------------------

/**
 * Issues assigned to one user (verified curated query).
 * @param {string} accountId
 * @param {Object} [opts] - { fetchImpl, maxRetries, backoffBaseMs, sleepImpl }
 */
export async function getAssignedWork(accountId, opts = {}) {
  const q = QUERIES.assignedWork;
  try {
    const { items, incomplete, error } = await fetchAllPages({
      operationName: q.operationName,
      query: q.document,
      variables: { userId: accountId },
      extractPage: (data) => extractConnection(data, 'atlassianUserAssignedJiraWorkItems'),
      ...opts,
    });
    return { items, incomplete, errors: error ? [error] : [] };
  } catch (err) {
    return { items: [], incomplete: true, errors: [err.message] };
  }
}

/**
 * Members of one team (DRAFT query — verify against schema).
 * @param {string} teamId
 * @param {Object} [opts]
 */
export async function getTeamMembers(teamId, opts = {}) {
  const q = QUERIES.teamMembers;
  try {
    const { items, incomplete, error } = await fetchAllPages({
      operationName: q.operationName,
      query: q.document,
      variables: { teamAri: teamId },
      extractPage: (data) => extractConnection(data, 'atlassianTeamMembers'),
      ...opts,
    });
    return {
      items: items.map((m) => ({ ...m, displayName: m.displayName || m.name || m.accountId })),
      incomplete,
      errors: error ? [error] : [],
    };
  } catch (err) {
    return { items: [], incomplete: true, errors: [err.message] };
  }
}
