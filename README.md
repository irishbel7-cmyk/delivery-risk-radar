# Delivery Risk Radar

**Codegeist 2026 — Apps for Software Teams. Bonus tracks entered: Best MCP App + Best Teamwork Graph.**

A Rovo agent + MCP tools that find work at risk of slipping — stuck,
overloaded, blocked, or known by only one person — before the standup does.
The same five tools power three surfaces: Rovo chat, MCP (Rovo Studio and
third-party agents via `skill.md`), and a "Risk Board" Jira project page.

## What it does

| Tool | Question it answers |
|---|---|
| `find_overloaded_people` | Who carries too much open work? |
| `find_stale_issues` | Which open issues have had no update or comment? |
| `find_blocked_issues` | Which open issues are blocked by other unfinished work? |
| `find_single_points_of_failure` | Which areas are known by only one person? |
| `team_risk_summary` | Overview: counts by level + top 10 risks |

Data comes from the **Atlassian Teamwork Graph** (curated GraphQL queries,
paging `first ≤ 25`, retry with backoff) with a **Jira REST fallback** when
a graph source cannot be read. Every answer carries an `incomplete` flag —
when a source fails, the agent says so instead of presenting a partial list
as complete. All tools are GET / read-only.

## Install (for judges)

1. Open the **installation link** from the Devpost submission and install
   the app on your test site (choose **Jira** as the install product).
   The installer must be an org admin (Teamwork Graph scopes require it).
2. Open any Jira project → **Risk Board** in the left nav to see the board.
3. In Rovo chat, ask: **"What's at risk this week?"** (or "Who is
   overloaded?", "Which work has gone stale?").
4. In Rovo Studio, add the **Delivery Risk Radar MCP** tools to a custom
   agent. Third-party agents (Claude/Cursor) can use `skill.md` in this repo.

## Demo data (to see it work)

Seed one project with two teams and ~30 issues in mixed states:

- 1 person with 8–10 open issues, 2–3 due this week → shows as HIGH overload.
- 3–4 issues untouched for 14+ days (no update, no comment) → HIGH stale.
- 2 issues with "is blocked by" links to unfinished issues → blocked.
- 1 component/label touched by only one assignee → single point of failure.
- The rest: healthy (recently updated, shared ownership) → LOW / no risk.

The Risk Board and the Rovo answer show the same numbers for the same data.

## Project layout

```
manifest.yml            # rovo:agent + rovo:mcp + 5 actions + jira:projectPage
prompts/prompt.md       # Rovo agent prompt (tool routing + "incomplete" rule)
skill.md                # open-source MCP skill for third-party agents
src/
  twg.js                # Teamwork Graph client (operation names, paging, retry)
  index.js              # 5 action handlers + Jira REST fallback
  risk.js               # pure risk scoring (overload/stale/blocked/SPOF)
  resolver.js           # UI Kit resolver for the Risk Board
  panel.jsx             # UI Kit project page — Risk Board
tests/                  # node:test suites (risk scoring, TWG client, actions)
```

## Local tests (no Atlassian account needed)

```bash
npm test          # 39 unit tests: risk.js (19), twg.js client (11), 5 actions (9)
npm run check     # node --check on all JS files
```

`src/panel.jsx` (UI Kit) is syntax-checked with esbuild; visual behaviour
requires a real dev site. The manifest is YAML-validated locally;
`forge validate` + deploy still need a human with an Atlassian account
(see `PROGRESS.md`).

## Known limits (honest)

- Teamwork Graph is in Preview: only curated queries, 25 rows/page,
  aggressive rate limits. Draft queries in `src/twg.js` (all but
  `atlassianUserAssignedJiraWorkItems`) must be confirmed against the live
  TWG schema before deploy; Jira REST covers the same data until then.
- Risk thresholds (capacity 5, stale 14/7/3 days) are documented
  assumptions, not Jira fields — see `src/risk.js`.
- Requires an org admin to install (Teamwork Graph scopes) and a
  Standard/Premium trial for Rovo.
