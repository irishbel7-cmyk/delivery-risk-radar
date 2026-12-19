/**
 * risk.js — pure delivery-risk scoring for Delivery Risk Radar.
 *
 * No Forge / network dependencies: every function is deterministic and
 * takes `now` (ms epoch) explicitly so unit tests can freeze time.
 *
 * Levels: HIGH / MEDIUM / LOW. Each scorer returns { level, score, signals[] }
 * where `signals` are short human-readable reasons shown in the Risk Board
 * and in Rovo answers.
 */

export const LEVELS = Object.freeze({ HIGH: 'HIGH', MEDIUM: 'MEDIUM', LOW: 'LOW' });

/** Default capacity (open issues) assumed for a person when Jira gives no explicit capacity. */
export const DEFAULT_CAPACITY = 5;

/** Stale thresholds in days (no update AND no comment). */
export const STALE_DAYS = Object.freeze({ HIGH: 14, MEDIUM: 7, LOW: 3 });

/** "Due soon" window in days, used by the overload scorer. */
export const DUE_SOON_DAYS = 7;

/** One day in milliseconds. */
export const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * Map a numeric score (0-100) to a level.
 * @param {number} score
 * @returns {'HIGH'|'MEDIUM'|'LOW'}
 */
export function levelFromScore(score) {
  if (score >= 70) return LEVELS.HIGH;
  if (score >= 40) return LEVELS.MEDIUM;
  return LEVELS.LOW;
}

/**
 * Score one person's workload.
 *
 * @param {Object} person
 * @param {string} person.accountId
 * @param {string} [person.displayName]
 * @param {number} person.openIssues - count of open assigned issues
 * @param {number} [person.capacity] - planned capacity (open issues); defaults to DEFAULT_CAPACITY
 * @param {number} [person.dueSoon=0] - open issues due within DUE_SOON_DAYS
 * @param {number} [person.highPriority=0] - open issues with High/Highest priority
 * @returns {{ level: string, score: number, signals: string[] }}
 */
export function scoreOverload(person) {
  const capacity = Number.isFinite(person.capacity) && person.capacity > 0
    ? person.capacity
    : DEFAULT_CAPACITY;
  const open = Math.max(0, person.openIssues || 0);
  const dueSoon = Math.max(0, person.dueSoon || 0);
  const highPriority = Math.max(0, person.highPriority || 0);

  const ratio = open / capacity;
  // Base score from load ratio: 1.0x capacity -> ~45, 1.5x -> ~70, 2x -> ~90.
  let score = Math.min(95, Math.round((ratio * 45) + (ratio > 1 ? (ratio - 1) * 40 : 0)));
  const signals = [];

  if (open === 0) {
    return { level: LEVELS.LOW, score: 0, signals: ['No open issues assigned.'] };
  }

  signals.push(`${open} open issue${open === 1 ? '' : 's'} vs capacity ${capacity} (${ratio.toFixed(1)}x).`);
  if (dueSoon > 0) {
    score = Math.min(100, score + dueSoon * 5);
    signals.push(`${dueSoon} due within ${DUE_SOON_DAYS} days.`);
  }
  if (highPriority > 0) {
    score = Math.min(100, score + highPriority * 3);
    signals.push(`${highPriority} high-priority.`);
  }

  return { level: levelFromScore(score), score, signals };
}

/**
 * Days between two epoch-ms timestamps, rounded down, never negative.
 * @param {number} fromMs
 * @param {number} toMs
 * @returns {number}
 */
export function daysBetween(fromMs, toMs) {
  if (!Number.isFinite(fromMs) || !Number.isFinite(toMs)) return 0;
  return Math.max(0, Math.floor((toMs - fromMs) / DAY_MS));
}

/**
 * Score one issue for staleness (no update AND no comment for a while).
 *
 * @param {Object} issue
 * @param {string} issue.key
 * @param {string} [issue.summary]
 * @param {string} [issue.updated] - ISO timestamp of last issue update
 * @param {string} [issue.lastCommentAt] - ISO timestamp of last comment (may be null)
 * @param {string} [issue.status]
 * @param {number} [nowMs=Date.now()]
 * @returns {{ level: string, score: number, daysStale: number, lastActivityAt: string|null, signals: string[] }}
 */
export function scoreStale(issue, nowMs = Date.now()) {
  const updatedMs = issue.updated ? Date.parse(issue.updated) : NaN;
  const commentMs = issue.lastCommentAt ? Date.parse(issue.lastCommentAt) : NaN;
  const lastMs = Math.max(
    Number.isFinite(updatedMs) ? updatedMs : -Infinity,
    Number.isFinite(commentMs) ? commentMs : -Infinity,
  );
  const hasActivity = Number.isFinite(lastMs);
  const daysStale = hasActivity ? daysBetween(lastMs, nowMs) : STALE_DAYS.HIGH + 1;
  const lastActivityAt = hasActivity ? new Date(lastMs).toISOString() : null;

  let score;
  if (daysStale >= STALE_DAYS.HIGH) score = 85;
  else if (daysStale >= STALE_DAYS.MEDIUM) score = 60;
  else if (daysStale >= STALE_DAYS.LOW) score = 35;
  else score = 10;

  const signals = [];
  if (!hasActivity) {
    signals.push('No recorded update or comment timestamp.');
  } else if (daysStale === 0) {
    signals.push('Updated today.');
  } else {
    signals.push(`No update or comment for ${daysStale} day${daysStale === 1 ? '' : 's'}.`);
  }
  if (issue.status) signals.push(`Status: ${issue.status}.`);

  return { level: levelFromScore(score), score, daysStale, lastActivityAt, signals };
}

/**
 * Score one issue for being blocked by other open issues.
 *
 * @param {Object} issue
 * @param {string} issue.key
 * @param {Array<{ key: string, status: string, stale?: boolean }>} [issue.blockedBy=[]]
 *   - open blockers only; each may carry `stale: true` when the blocker itself is stale
 * @returns {{ level: string, score: number, openBlockers: number, signals: string[] }}
 */
export function scoreBlocked(issue) {
  const blockers = Array.isArray(issue.blockedBy) ? issue.blockedBy : [];
  const openBlockers = blockers.filter((b) => b && b.status && b.status.toLowerCase() !== 'done');
  const staleBlockers = openBlockers.filter((b) => b.stale === true);

  let score = 0;
  if (openBlockers.length >= 2) score = 80;
  else if (openBlockers.length === 1) score = 55;
  if (staleBlockers.length > 0) score = Math.min(100, score + 15);

  const signals = [];
  if (openBlockers.length === 0) {
    signals.push('No open blockers.');
  } else {
    signals.push(`Blocked by ${openBlockers.length} open issue${openBlockers.length === 1 ? '' : 's'}: ${openBlockers.map((b) => b.key).join(', ')}.`);
    if (staleBlockers.length > 0) {
      signals.push(`${staleBlockers.length} blocker${staleBlockers.length === 1 ? ' is' : 's are'} itself stale.`);
    }
  }

  return { level: levelFromScore(score), score, openBlockers: openBlockers.length, signals };
}

/**
 * Score one area/component for single-point-of-failure risk.
 *
 * @param {Object} area
 * @param {string} area.name - component / label / area name
 * @param {string[]} [area.assignees=[]] - distinct accountIds who worked on it recently
 * @param {number} [area.openIssues=0]
 * @returns {{ level: string, score: number, signals: string[] }}
 */
export function scoreSpof(area) {
  const assignees = Array.isArray(area.assignees) ? [...new Set(area.assignees)] : [];
  const open = Math.max(0, area.openIssues || 0);

  let score = 0;
  const signals = [];
  if (assignees.length === 0) {
    score = open > 0 ? 70 : 20;
    signals.push(open > 0
      ? `${open} open issue${open === 1 ? '' : 's'} with no known owner.`
      : 'No recent assignees and no open issues.');
  } else if (assignees.length === 1) {
    score = open >= 3 ? 85 : (open >= 1 ? 60 : 30);
    signals.push(`Only one person has worked on this area recently (${open} open issue${open === 1 ? '' : 's'}).`);
  } else if (assignees.length === 2) {
    score = open >= 5 ? 55 : 25;
    signals.push(`Only two people have worked on this area recently (${open} open issues).`);
  } else {
    score = 10;
    signals.push(`${assignees.length} people have worked on this area recently — knowledge is shared.`);
  }

  return { level: levelFromScore(score), score, signals };
}

/**
 * Aggregate a team's risk findings into a summary.
 *
 * @param {Object} findings
 * @param {Array} [findings.overloaded=[]] - scoreOverload results (with person attached)
 * @param {Array} [findings.stale=[]]
 * @param {Array} [findings.blocked=[]]
 * @param {Array} [findings.spof=[]]
 * @returns {{ counts: { HIGH: number, MEDIUM: number, LOW: number, total: number },
 *            topRisks: Array<{ type: string, level: string, label: string, signals: string[] }> }}
 */
export function summarizeTeam(findings) {
  const all = [];
  const push = (type, list, labelOf) => {
    for (const item of list || []) {
      all.push({ type, level: item.level, score: item.score, label: labelOf(item), signals: item.signals || [] });
    }
  };
  push('overload', findings.overloaded, (i) => i.displayName || i.accountId || 'Unknown person');
  push('stale', findings.stale, (i) => i.key || 'Unknown issue');
  push('blocked', findings.blocked, (i) => i.key || 'Unknown issue');
  push('spof', findings.spof, (i) => i.name || 'Unknown area');

  const counts = { HIGH: 0, MEDIUM: 0, LOW: 0, total: all.length };
  for (const r of all) counts[r.level] += 1;

  const rank = { HIGH: 0, MEDIUM: 1, LOW: 2 };
  const topRisks = [...all]
    .sort((a, b) => rank[a.level] - rank[b.level] || b.score - a.score)
    .slice(0, 10)
    .map(({ type, level, label, signals }) => ({ type, level, label, signals }));

  return { counts, topRisks };
}
