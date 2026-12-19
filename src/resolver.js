/**
 * resolver.js — UI Kit resolver for the Risk Board project page.
 *
 * The panel (src/panel.jsx) calls `invoke('getRiskBoard', { projectKey })`.
 * This resolver runs the same risk logic as the Rovo actions
 * (team_risk_summary) so the board and the agent always agree.
 *
 * NOTE (19 Dec 2026): this deliberately does NOT import @forge/resolver.
 * Live crash: "out_namespaceObject is not a constructor" at
 * `new Resolver()` — Forge's webpack bundling hands back a namespace
 * object for the CJS default export of @forge/resolver 2.0.2 in this
 * ESM ("type": "module") project. The handler below implements the
 * exact invocation shape @forge/resolver's getDefinitions() expects
 * ({ call: { functionKey, payload } }) with zero dependencies.
 */

import { createHandlers } from './index.js';

const definitions = {
  async getRiskBoard(req) {
    const payload = (req && req.payload) || {};
    const projectKey = payload.projectKey ? payload.projectKey : undefined;
    const handlers = createHandlers();
    return handlers.teamRiskSummary({ projectKey, limit: 50 });
  },
};

export const handler = async (event) => {
  const call = (event && event.call) || {};
  const functionKey = call.functionKey;
  const fn = definitions[functionKey];
  if (!fn) {
    return {
      ok: false,
      incomplete: true,
      warnings: [`Unknown resolver function: ${String(functionKey)}`],
      counts: { HIGH: 0, MEDIUM: 0, LOW: 0, total: 0 },
      topRisks: [],
      summary: 'Unknown resolver function.',
    };
  }
  try {
    const result = await fn({ payload: call.payload || {} });
    // Same sanitization @forge/resolver applied (strip non-JSON values).
    return JSON.parse(JSON.stringify(result));
  } catch (err) {
    return {
      ok: false,
      incomplete: true,
      warnings: [`Risk Board backend error: ${err && err.message ? err.message : String(err)}`],
      counts: { HIGH: 0, MEDIUM: 0, LOW: 0, total: 0 },
      topRisks: [],
      summary: 'Delivery risks could not be loaded.',
    };
  }
};
