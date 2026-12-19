/**
 * index.js — Rovo action handlers for Delivery Risk Radar.
 *
 * All 5 actions are GET (read-only). Each handler:
 *   1. tries the Teamwork Graph first (src/twg.js),
 *   2. falls back to Jira REST via @forge/api when TWG is unavailable or
 *      incomplete, and marks the answer `incomplete: true` with a warning
 *      so the agent tells the user the answer may be partial.
 *
 * Handlers are created by `createHandlers(deps)` so unit tests can inject
 * mock TWG / Jira clients. The default (Forge) wiring is `createHandlers()`
 * with no arguments; @forge/api is imported lazily so this module can be
 * loaded in plain Node for tests.
 *
 * Payloads (all optional):
 *   { teamId?: string, projectKey?: string, days?: number, limit?: number,
 *     capacity?: number }
 *   - days: staleness threshold, default 14.
 *   - limit: max items returned per list, default 10.
 *   - capacity: default open-issue capacity per person, default 5.
 */

import {
  scoreOverload,
  scoreStale,
  scoreBlocked,
  scoreSpof,
  summarizeTeam,
  DEFAULT_CAPACITY,
  STALE_DAYS,
  DUE_SOON_DAYS,
  DAY_MS,
} from './risk.js';
import * as twg from './twg.js';

export const DEFAULT_STALE_DAYS = STALE_DAYS.HIGH; // 14
export const DEFAULT_LIMIT = 10;
export const OPEN_STATUSES_JQL = 'statusCategory != Done';

/**
 * Default Jira REST request (as the current user), lazy @forge/api import.
 * @param {string} path - e.g. '/rest/api/3/search/jql'
 * @param {Object} [init]
 * @returns {Promise<any>} parsed JSON body
 */
export async function defaultJiraRequest(path, init = {}) {
  const apiModule = await import('@forge/api');
  const api = apiModule.default?.default || apiModule.default || apiModule;
  // NOTE: `route` is a template TAG — route('/some/path') returns route "/"
  // only (verified against @forge/api 8.6.1 safeUrl.js; that bug made every
  // live request hit the Jira root and fail "Authentication Required").
  // Our paths are internal constants with encodeURIComponent'd keys, so
  // assumeTrustedRoute is the correct constructor.
  const assumeTrustedRoute =
    apiModule.assumeTrustedRoute || apiModule.default?.assumeTrustedRoute || api.assumeTrustedRoute;
  const requestInit = {
    method: init.method || 'GET',
    headers: { 'Content-Type': 'application/json', ...(init.headers || {}) },
    body: init.body ? JSON.stringify(init.body) : undefined,
  };
  let res = await api.asUser().requestJira(assumeTrustedRoute(path), requestInit);
  if (res.status === 401 || res.status === 403) {
    // No user context (resolver/board) or user lacks access: retry as the
    // app, which the read:jira-work / read:jira-user scopes authorize.
    res = await api.asApp().requestJira(assumeTrustedRoute(path), requestInit);
  }
  if (!res.ok) {
    let detail = '';
    try { detail = (await res.text()).slice(0, 200); } catch { /* ignore */ }
    throw new Error(`Jira REST ${res.status} on ${path}${detail ? `: ${detail}` : ''}`);
  }
  return res.json();
}

/**
 * Build a Jira REST client from a `request(path, init)` function.
 * @param {Function} request
 */
export function createJiraClient(request = defaultJiraRequest) {
  return {
    /**
     * Search issues via the /rest/api/3/search/jql endpoint (POST, paged
     * with nextPageToken). Returns the flat issue array.
     * @param {string} jql
     * @param {string[]} fields
     * @param {number} [maxTotal=200]
     */
    async search(jql, fields, maxTotal = 200) {
      const issues = [];
      let nextPageToken = undefined;
      while (issues.length < maxTotal) {
        const body = {
          jql,
          fields,
          maxResults: Math.min(100, maxTotal - issues.length),
        };
        if (nextPageToken) body.nextPageToken = nextPageToken;
        const json = await request('/rest/api/3/search/jql', { method: 'POST', body });
        issues.push(...(json.issues || []));
        nextPageToken = json.nextPageToken;
        if (!nextPageToken) break;
      }
      return issues;
    },

    /** GET one issue with the given fields. */
    async getIssue(key, fields) {
      const qs = fields ? `?fields=${fields.join(',')}` : '';
      return request(`/rest/api/3/issue/${encodeURIComponent(key)}${qs}`);
    },

    /** Latest comment of an issue (1 row, newest first). */
    async getLatestComment(key) {
      const json = await request(
        `/rest/api/3/issue/${encodeURIComponent(key)}/comment?maxResults=1&orderBy=-created`,
      );
      return (json.comments || [])[0] || null;
    },
  };
}

/**
 * Normalize a Jira REST issue into the shape the risk scorers expect.
 * @param {any} raw
 */
export function normalizeIssue(raw) {
  const f = raw.fields || {};
  return {
    id: raw.id,
    key: raw.key,
    summary: f.summary || '',
    status: f.status ? f.status.name : '',
    statusCategory: f.status && f.status.statusCategory ? f.status.statusCategory.key : '',
    priority: f.priority ? f.priority.name : '',
    assignee: f.assignee
      ? { accountId: f.assignee.accountId, displayName: f.assignee.displayName }
      : null,
    updated: f.updated || null,
    dueDate: f.duedate || null,
    components: (f.components || []).map((c) => c.name),
    labels: f.labels || [],
    issueLinks: (f.issuelinks || []).map((l) => ({
      typeName: l.type ? l.type.name : '',
      inward: l.type ? l.type.inward : '',
      outward: l.type ? l.type.outward : '',
      inwardIssue: l.inwardIssue
        ? { key: l.inwardIssue.key, status: l.inwardIssue.fields?.status?.name || '' }
        : null,
      outwardIssue: l.outwardIssue
        ? { key: l.outwardIssue.key, status: l.outwardIssue.fields?.status?.name || '' }
        : null,
    })),
  };
}

/** Is this Jira priority "high"? */
function isHighPriority(name) {
  return name === 'Highest' || name === 'High';
}

/** Is this status name a done status? */
function isDoneStatus(name) {
  return typeof name === 'string' && name.toLowerCase() === 'done';
}

/**
 * Create the 5 action handlers with injectable dependencies.
 *
 * @param {Object} [deps]
 * @param {Object} [deps.twgClient] - defaults to the real twg.js readers
 * @param {Object} [deps.jira] - defaults to the real Jira REST client
 * @param {number} [deps.nowMs=Date.now()]
 */
export function createHandlers(deps = {}) {
  const twgClient = deps.twgClient || {
    getTeamMembers: twg.getTeamMembers,
    getAssignedWork: twg.getAssignedWork,
  };
  const jira = deps.jira || createJiraClient();
  const nowMs = deps.nowMs || Date.now();

  const daysAgo = (days) => new Date(nowMs - days * DAY_MS).toISOString();

  // -- helpers ---------------------------------------------------------------

  /** Group normalized issues by assignee accountId. */
  function groupByAssignee(issues) {
    const map = new Map();
    for (const issue of issues) {
      if (!issue.assignee) continue;
      const id = issue.assignee.accountId;
      if (!map.has(id)) {
        map.set(id, { accountId: id, displayName: issue.assignee.displayName, issues: [] });
      }
      map.get(id).issues.push(issue);
    }
    return [...map.values()];
  }

  /** Build an overload finding for one person from their open issues. */
  function overloadFinding(person) {
    const dueSoon = person.issues.filter(
      (i) => i.dueDate && Date.parse(i.dueDate) <= nowMs + DUE_SOON_DAYS * DAY_MS,
    ).length;
    const highPriority = person.issues.filter((i) => isHighPriority(i.priority)).length;
    const scored = scoreOverload({
      accountId: person.accountId,
      displayName: person.displayName,
      openIssues: person.issues.length,
      capacity: person.capacity,
      dueSoon,
      highPriority,
    });
    return {
      ...scored,
      ...person,
      openIssues: person.issues.length,
      issueKeys: person.issues.map((i) => i.key),
    };
  }

  /** REST fallback: all open issues of a project (or whole site). */
  async function restOpenIssues(projectKey, fields) {
    const jql = projectKey
      ? `project = ${projectKey} AND ${OPEN_STATUSES_JQL}`
      : OPEN_STATUSES_JQL;
    const raw = await jira.search(jql, fields, 200);
    return raw.map(normalizeIssue);
  }

  // -- action 1: find_overloaded_people --------------------------------------

  async function findOverloadedPeople(payload = {}) {
    const warnings = [];
    const limit = payload.limit ?? DEFAULT_LIMIT;
    const capacity = payload.capacity ?? DEFAULT_CAPACITY;
    let people = [];
    let incomplete = false;

    if (payload.teamId) {
      const members = await twgClient.getTeamMembers(payload.teamId);
      if (members.incomplete) {
        incomplete = true;
        warnings.push('Teamwork Graph could not read the full team roster; results may be incomplete.');
      }
      for (const m of members.items) {
        const work = await twgClient.getAssignedWork(m.accountId);
        if (work.incomplete) {
          incomplete = true;
          warnings.push(`Could not read all assigned work for ${m.displayName || m.accountId}.`);
        }
        const issues = work.items.map((w) => ({
          key: w.key,
          priority: w.priority ? w.priority.name : '',
          dueDate: w.dueAt || w.dueDate || null,
        }));
        people.push({ accountId: m.accountId, displayName: m.displayName, capacity, issues });
      }
    }

    if (people.length === 0) {
      // Fallback (also the path when no teamId is given): Jira REST JQL.
      try {
        const issues = await restOpenIssues(payload.projectKey, [
          'summary', 'status', 'priority', 'assignee', 'duedate',
        ]);
        people = groupByAssignee(issues).map((p) => ({ ...p, capacity }));
        if (payload.teamId) {
          incomplete = true;
          warnings.push('Teamwork Graph returned no team data; used Jira REST instead.');
        }
      } catch (err) {
        throw new Error(`Could not read workload data: ${err.message}`);
      }
    }

    const findings = people
      .map(overloadFinding)
      .filter((f) => f.level === 'HIGH' || f.level === 'MEDIUM')
      .sort((a, b) => b.score - a.score)
      .slice(0, limit);

    return {
      ok: true,
      incomplete,
      warnings,
      summary: findings.length === 0
        ? 'No one looks overloaded.'
        : `${findings.length} person${findings.length === 1 ? ' is' : 's are'} at or above capacity: ` +
          findings.map((f) => `${f.displayName} (${f.openIssues} open, ${f.level})`).join('; ') + '.',
      people: findings,
    };
  }

  // -- action 2: find_stale_issues -------------------------------------------

  async function findStaleIssues(payload = {}) {
    const warnings = [];
    const limit = payload.limit ?? DEFAULT_LIMIT;
    const days = payload.days ?? DEFAULT_STALE_DAYS;
    let incomplete = false;

    let issues = [];
    if (payload.teamId) {
      // TWG first: members -> assigned work -> last comment per issue.
      const members = await twgClient.getTeamMembers(payload.teamId);
      if (members.incomplete) {
        incomplete = true;
        warnings.push('Teamwork Graph could not read the full team roster; results may be incomplete.');
      }
      const seen = new Map();
      for (const m of members.items) {
        const work = await twgClient.getAssignedWork(m.accountId);
        if (work.incomplete) {
          incomplete = true;
          warnings.push(`Could not read all assigned work for ${m.displayName || m.accountId}.`);
        }
        for (const w of work.items) {
          if (!seen.has(w.key)) {
            seen.set(w.key, {
              key: w.key,
              summary: w.summary || '',
              status: w.status ? w.status.name : '',
              updated: w.updated || null,
              lastCommentAt: null,
            });
          }
        }
      }
      issues = [...seen.values()];
      // Enrich the oldest candidates with their last comment time.
      const candidates = issues
        .map((i) => ({ ...i, scored: scoreStale(i, nowMs) }))
        .filter((i) => i.scored.daysStale >= STALE_DAYS.LOW)
        .sort((a, b) => b.scored.daysStale - a.scored.daysStale)
        .slice(0, limit * 2);
      for (const c of candidates) {
        // TWG has no comments-by-key query (jiraWorkItemComments needs the
        // issue ARI); enrich via Jira REST latest comment instead.
        try {
          const latest = await jira.getLatestComment(c.key);
          if (latest && latest.created) c.lastCommentAt = latest.created;
        } catch {
          incomplete = true;
          warnings.push(`Could not read comments for ${c.key}; staleness is based on the last update only.`);
        }
        c.scored = scoreStale(c, nowMs);
      }
      issues = candidates;
    }

    if (issues.length === 0) {
      // Fallback (also the path when no teamId is given): Jira REST JQL.
      try {
        const staleClause = days > 0 ? ` AND updated <= -${days}d` : '';
        const jql = payload.projectKey
          ? `project = ${payload.projectKey} AND ${OPEN_STATUSES_JQL}${staleClause}`
          : `${OPEN_STATUSES_JQL}${staleClause}`;
        const raw = await jira.search(jql, ['summary', 'status', 'updated'], 200);
        issues = raw.map(normalizeIssue).map((i) => ({ ...i, scored: scoreStale(i, nowMs) }));
        if (payload.teamId) {
          incomplete = true;
          warnings.push('Teamwork Graph returned no team data; used Jira REST instead.');
        }
      } catch (err) {
        throw new Error(`Could not read stale-issue data: ${err.message}`);
      }
    }

    const findings = issues
      .map((i) => ({ ...i.scored, key: i.key, summary: i.summary, status: i.status }))
      .sort((a, b) => b.daysStale - a.daysStale)
      .slice(0, limit);

    return {
      ok: true,
      incomplete,
      warnings,
      summary: findings.length === 0
        ? `No issues stale for ${days}+ days.`
        : `${findings.length} issue${findings.length === 1 ? ' is' : 's are'} stale (${days}+ days without update or comment): ` +
          findings.map((f) => `${f.key} (${f.daysStale}d, ${f.level})`).join('; ') + '.',
      issues: findings,
    };
  }

  // -- action 3: find_blocked_issues -----------------------------------------

  async function findBlockedIssues(payload = {}) {
    const warnings = [];
    const limit = payload.limit ?? DEFAULT_LIMIT;
    let incomplete = false;

    let issues = [];
    try {
      issues = await restOpenIssues(payload.projectKey, [
        'summary', 'status', 'assignee', 'issuelinks', 'updated',
      ]);
    } catch (err) {
      throw new Error(`Could not read issue data: ${err.message}`);
    }

    const findings = [];
    for (const issue of issues) {
      // No TWG curated query exposes issue links (verified against the live
      // TWG schema 2026-12-19); Jira REST issuelinks is the source.
      const blockedBy = issue.issueLinks
        .filter((l) => l.inwardIssue && l.inward === 'is blocked by')
        .map((l) => ({ key: l.inwardIssue.key, status: l.inwardIssue.status, stale: false }));
      // A blocker is stale when it has not been updated for 14+ days.
      const staleCutoff = nowMs - STALE_DAYS.HIGH * DAY_MS;
      for (const b of blockedBy) {
        const blocker = issues.find((i) => i.key === b.key);
        if (blocker && blocker.updated && Date.parse(blocker.updated) < staleCutoff) b.stale = true;
      }
      const scored = scoreBlocked({ key: issue.key, blockedBy });
      if (scored.openBlockers > 0) {
        findings.push({
          ...scored,
          key: issue.key,
          summary: issue.summary,
          status: issue.status,
          assignee: issue.assignee ? issue.assignee.displayName : null,
        });
      }
    }

    findings.sort((a, b) => b.score - a.score);

    return {
      ok: true,
      incomplete,
      warnings,
      summary: findings.length === 0
        ? 'No open issues are currently blocked.'
        : `${findings.length} open issue${findings.length === 1 ? ' is' : 's are'} blocked: ` +
          findings.map((f) => `${f.key} (${f.openBlockers} blocker${f.openBlockers === 1 ? '' : 's'}, ${f.level})`).join('; ') + '.',
      issues: findings.slice(0, limit),
    };
  }

  // -- action 4: find_single_points_of_failure -------------------------------

  async function findSinglePointsOfFailure(payload = {}) {
    const warnings = [];
    const limit = payload.limit ?? DEFAULT_LIMIT;
    let incomplete = false;

    let issues = [];
    let usedTwg = false;
    if (payload.teamId) {
      const members = await twgClient.getTeamMembers(payload.teamId);
      if (members.incomplete) {
        incomplete = true;
        warnings.push('Teamwork Graph could not read the full team roster; results may be incomplete.');
      }
      usedTwg = true;
      for (const m of members.items) {
        const work = await twgClient.getAssignedWork(m.accountId);
        if (work.incomplete) {
          incomplete = true;
          warnings.push(`Could not read all assigned work for ${m.displayName || m.accountId}.`);
        }
        for (const w of work.items) {
          issues.push({
            key: w.key,
            assignee: { accountId: m.accountId, displayName: m.displayName },
            components: [],
            labels: [],
          });
        }
      }
    }

    // The TWG assigned-work query carries no component/label data, so a
    // TWG-only SPOF grouping would lump everything under "No component".
    // Fall back to Jira REST for area data when TWG cannot provide it.
    const hasAreaData = issues.some(
      (i) => (i.components && i.components.length > 0) || (i.labels && i.labels.length > 0),
    );
    if (issues.length === 0 || (usedTwg && !hasAreaData)) {
      const twgHadItems = issues.length > 0;
      try {
        const raw = await restOpenIssues(payload.projectKey, [
          'summary', 'status', 'assignee', 'components', 'labels',
        ]);
        issues = raw;
        if (payload.teamId) {
          incomplete = true;
          warnings.push(usedTwg && twgHadItems && !hasAreaData
            ? 'Teamwork Graph work items carry no component/label data; used Jira REST instead.'
            : 'Teamwork Graph returned no team data; used Jira REST instead.');
        }
      } catch (err) {
        throw new Error(`Could not read issue data: ${err.message}`);
      }
    }

    // Group by component (fallback: label, fallback: "No component").
    const areas = new Map();
    for (const issue of issues) {
      const names = issue.components && issue.components.length > 0
        ? issue.components
        : (issue.labels && issue.labels.length > 0 ? issue.labels.map((l) => `label:${l}`) : ['No component']);
      for (const name of names) {
        if (!areas.has(name)) areas.set(name, { name, assignees: new Set(), openIssues: 0 });
        const area = areas.get(name);
        area.openIssues += 1;
        if (issue.assignee) area.assignees.add(issue.assignee.accountId);
      }
    }

    const findings = [...areas.values()]
      .map((a) => {
        const scored = scoreSpof({ name: a.name, assignees: [...a.assignees], openIssues: a.openIssues });
        return { ...scored, name: a.name, assignees: a.assignees.size, openIssues: a.openIssues };
      })
      .filter((f) => f.level !== 'LOW')
      .sort((a, b) => b.score - a.score)
      .slice(0, limit);

    return {
      ok: true,
      incomplete,
      warnings,
      summary: findings.length === 0
        ? 'No single points of failure found.'
        : `${findings.length} area${findings.length === 1 ? ' has' : 's have'} concentrated knowledge: ` +
          findings.map((f) => `${f.name} (${f.assignees} owner${f.assignees === 1 ? '' : 's'}, ${f.openIssues} open, ${f.level})`).join('; ') + '.',
      areas: findings,
    };
  }

  // -- action 5: team_risk_summary -------------------------------------------

  async function teamRiskSummary(payload = {}) {
    const settled = await Promise.allSettled([
      findOverloadedPeople(payload),
      findStaleIssues(payload),
      findBlockedIssues(payload),
      findSinglePointsOfFailure(payload),
    ]);
    const empty = (label) => (r) =>
      r.status === 'fulfilled'
        ? r.value
        : {
            ok: false,
            incomplete: true,
            warnings: [`${label} check failed: ${r.reason && r.reason.message ? r.reason.message : String(r.reason)}`],
            people: [],
            issues: [],
            areas: [],
          };
    const [overloaded, stale, blocked, spof] = [
      empty('Overload')(settled[0]),
      empty('Stale')(settled[1]),
      empty('Blocked')(settled[2]),
      empty('Single-point-of-failure')(settled[3]),
    ];
    const incomplete = overloaded.incomplete || stale.incomplete || blocked.incomplete || spof.incomplete;
    const warnings = [
      ...overloaded.warnings, ...stale.warnings, ...blocked.warnings, ...spof.warnings,
    ];

    const summary = summarizeTeam({
      overloaded: overloaded.people,
      stale: stale.issues,
      blocked: blocked.issues,
      spof: spof.areas,
    });

    return {
      ok: true,
      incomplete,
      warnings,
      counts: summary.counts,
      topRisks: summary.topRisks,
      summary: summary.counts.total === 0
        ? 'No delivery risks found for this scope.'
        : `Delivery risk: ${summary.counts.HIGH} HIGH, ${summary.counts.MEDIUM} MEDIUM, ${summary.counts.LOW} LOW. ` +
          `Top risk: ${summary.topRisks[0].label} (${summary.topRisks[0].type}, ${summary.topRisks[0].level}).`,
      details: { overloaded, stale, blocked, spof },
    };
  }

  return {
    findOverloadedPeople,
    findStaleIssues,
    findBlockedIssues,
    findSinglePointsOfFailure,
    teamRiskSummary,
  };
}

/** Default Forge wiring: the 5 action handlers with real TWG + Jira clients. */
const defaultHandlers = createHandlers();

/**
 * Rovo action payloads may arrive as the inputs object directly or wrapped
 * ({ payload: {...} } / { inputs: {...} }). Normalize, and never throw out
 * of a handler — return a structured incomplete result instead.
 */
function wrapHandler(fn) {
  return async (event = {}) => {
    const payload =
      event && typeof event === 'object'
        ? event.payload || event.inputs || event
        : {};
    try {
      return await fn(payload || {});
    } catch (err) {
      return {
        ok: false,
        incomplete: true,
        warnings: [`Backend error: ${err && err.message ? err.message : String(err)}`],
        summary: 'Delivery risk check failed; see warnings.',
      };
    }
  };
}

export const findOverloadedPeople = wrapHandler(defaultHandlers.findOverloadedPeople);
export const findStaleIssues = wrapHandler(defaultHandlers.findStaleIssues);
export const findBlockedIssues = wrapHandler(defaultHandlers.findBlockedIssues);
export const findSinglePointsOfFailure = wrapHandler(defaultHandlers.findSinglePointsOfFailure);
export const teamRiskSummary = wrapHandler(defaultHandlers.teamRiskSummary);
