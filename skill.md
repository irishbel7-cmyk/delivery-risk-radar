# Delivery Risk Radar — skill.md

Use this skill to let a third-party AI agent (Claude, Cursor, or any
MCP-capable agent) answer delivery-risk questions about an Atlassian site
using the Delivery Risk Radar MCP tools. This file is open-source and ships
with the app (see `README.md` for install).

## What the tools do

A Rovo MCP server exposes five read-only tools. They read Jira work through
the Atlassian Teamwork Graph (with a Jira REST fallback) and score it for
risk. They never create, update, or delete anything.

| Tool | Answers | Key inputs |
|---|---|---|
| `find_overloaded_people` | Who carries too much open work | `teamId?`, `projectKey?`, `limit?` (default 10), `capacity?` (default 5 open issues/person) |
| `find_stale_issues` | Open issues with no update or comment for a while | `teamId?`, `projectKey?`, `days?` (default 14), `limit?` |
| `find_blocked_issues` | Open issues blocked by other unfinished work | `teamId?`, `projectKey?`, `limit?` |
| `find_single_points_of_failure` | Areas/components known by only one person | `teamId?`, `projectKey?`, `limit?` |
| `team_risk_summary` | Counts by level (HIGH/MEDIUM/LOW) + top 10 risks | `teamId?`, `projectKey?`, `days?`, `limit?`, `capacity?` |

## How to use them

1. Connect the agent to the site's Rovo MCP server (the app's
   `rovo:mcp` module, key `risk-radar-mcp`). The tools run as the
   connected Atlassian user: results are permission-filtered to what
   that user can see.
2. Map the user's question to a tool (table above). For a general
   "what's at risk" question, call `team_risk_summary`.
3. Present the tool's `summary` first, then items with level + signals.
   The `signals` array holds the reasons — quote them.
4. Always link issue keys (e.g. `PROJ-123`).

## Reading the results

Every tool returns:

```json
{
  "ok": true,
  "incomplete": false,
  "warnings": [],
  "summary": "2 people are at or above capacity: Ana (9 open, HIGH); Ben (6 open, MEDIUM).",
  "people": [
    {
      "accountId": "712020:...",
      "displayName": "Ana",
      "openIssues": 9,
      "level": "HIGH",
      "score": 82,
      "signals": ["9 open issues vs capacity 5 (1.8x).", "3 due within 7 days."]
    }
  ]
}
```

- `incomplete: true` means some source could not be read (Teamwork Graph
  rate limit or a failed query). **Say so in the first line of the answer**
  and include `warnings` — never present a partial list as complete.
- Levels: HIGH (score ≥ 70), MEDIUM (40–69), LOW (< 40).
- Stale = no update AND no comment for `days` (default 14; HIGH at 14+,
  MEDIUM at 7+, LOW at 3+).
- Blocked = an open "is blocked by" link to an unfinished issue; a stale
  blocker raises the score.
- Single point of failure = an area/component with 1 recent assignee
  (HIGH at 3+ open issues) or 0 known owners with open issues.

## Limits an agent should know

- The Teamwork Graph API pages at most 25 rows per call and rate-limits
  aggressively (~128 calls / 20 s can return empty lists). The tools retry
  with backoff and fall back to Jira REST; large teams may still come back
  `incomplete`.
- `capacity` is a planning assumption (default 5 open issues), not a Jira
  field. Say what value you used when it matters.
- Results reflect the connected user's permissions, not the whole site.
