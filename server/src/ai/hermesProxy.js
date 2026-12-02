/**
 * =============================================================================
 * ai/hermesProxy.js — Hermes Agent's web UI on its own origin (ai/agentProxy.js)
 * =============================================================================
 * Behemoth's port for Hermes (BEHEMOTH_HERMES_PORT, 5057; nginx serves it on
 * 8445). The sign-in chain is agentProxy's; what's Hermes's:
 *   - its credential: the deployment session token (sealed — ai/hermes.js)
 *     as `Authorization: Bearer`, on every request. Hermes's UI needs nothing
 *     else: no login page, no cookie; its WebSockets carry one-time tickets
 *     it gets through this same proxy;
 *   - a browser's own Authorization (dropped by agentProxy) or
 *     X-Hermes-Session-Token is never passed on.
 * The dashboard only — Hermes's API (for AI Chat) is called by Behemoth's
 * server itself (ai/chat.js), never through here.
 * =============================================================================
 */

const config = require('../config/env');
const agentProxy = require('./agentProxy');
const hermes = require('./hermes');

const agent = {
  label: 'Hermes Agent',
  auditPrefix: 'console.ai.hermes',
  port: config.hermes.port,
  publicPort: config.hermes.publicPort,
  origins: () => hermes.origins(),
  access: () => hermes.access(),
  strip: /^x-hermes-session-token$/i,
  credentialHeaders: (a) => ({ authorization: `Bearer ${a.token}` }),
};

module.exports = {
  agent,
  start: () => agentProxy.start(agent),
  createApp: () => agentProxy.createApp(agent),
  forwardHeaders: (req, token, opts) => agentProxy.forwardHeaders(agent, req, { token }, opts),
};
