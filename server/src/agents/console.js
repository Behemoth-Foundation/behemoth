/**
 * =============================================================================
 * agents/console.js — The Agents app's TEST CONSOLE
 * =============================================================================
 * Send an action the agent ALREADY supports and get back the raw request,
 * response and how long it took: status (a ping), inspect paths, an approved
 * site's process status / RESTART, the last lines of an approved site's log,
 * the firewall list — and firewall.test, which blocks then unblocks
 * 192.0.2.123 (TEST-NET-1, a documentation address that reaches nobody),
 * proving the firewall path works end to end. A restart only works for a
 * site approved on that agent (with that server's code, earlier).
 *
 * Anything that changes a site, a .env or runs a deploy still goes through
 * its own screen and the agent's own checks — the console never widens what
 * an agent will do (the agent decides; this only asks).
 *
 * run(agentId, action, params, by) → { action, ok, ms, request, response | error }
 *   (firewall.test → { action, ok, steps: [ …two of those… ] })
 * Used by routes/agents.js (POST /api/agents/:id/console) and the tests.
 * =============================================================================
 */

const agents = require('./index');

/** The paths `inspect` reads when the console gives none. */
const DEFAULT_INSPECT = [{ path: '/etc/os-release' }]; // exists / type / size (first lines only of *.example files — never secrets)

/** action → (params from the console) → the args sent to the agent. */
const ACTIONS = {
  status: () => ({}),
  inspect: (p) => ({
    paths: (Array.isArray(p?.paths) && p.paths.length ? p.paths : DEFAULT_INSPECT).slice(0, 10).map((x) => ({ path: String(x?.path || ''), firstLine: Boolean(x?.firstLine) })),
  }),
  'service.status': (p) => ({ siteId: String(p?.siteId || p?.id || '') }),
  'service.restart': (p) => ({ siteId: String(p?.siteId || p?.id || '') }),
  'log.tail': (p) => ({ siteId: String(p?.siteId || p?.id || ''), index: Math.max(0, Math.round(Number(p?.index) || 0)), lines: Math.min(Math.max(Math.round(Number(p?.lines) || 50), 1), 200) }),
  'firewall.list': () => ({}),
};

/** The address firewall.test blocks for a moment (RFC 5737 TEST-NET-1). */
const TEST_IP = '192.0.2.123';

const NAMES = [...Object.keys(ACTIONS), 'firewall.test'];

/** One action, timed. Never throws — a refusal is part of the answer. */
async function timed(agentId, action, request, by) {
  const t0 = Date.now();
  try {
    const response = await agents.send(agentId, action, request, { by });
    return { action, request, ok: true, ms: Date.now() - t0, response };
  } catch (err) {
    return { action, request, ok: false, ms: Date.now() - t0, error: err.message, status: err.status || 500, code: err.code || null };
  }
}

async function run(agentId, action, params, by) {
  const name = String(action || '');
  if (name === 'firewall.test') {
    const steps = [await timed(agentId, 'firewall.block', { ip: TEST_IP, minutes: 1, reason: 'Behemoth test console (TEST-NET address)' }, by)];
    // Unblock even if the block "failed" half-way — never leave a test rule behind.
    steps.push(await timed(agentId, 'firewall.unblock', { ip: TEST_IP }, by));
    return { action: name, ok: steps.every((s) => s.ok), steps };
  }
  if (!ACTIONS[name]) throw Object.assign(new Error(`The test console sends: ${NAMES.join(', ')}.`), { status: 400 });
  return timed(agentId, name, ACTIONS[name](params), by);
}

module.exports = { run, NAMES, TEST_IP };
