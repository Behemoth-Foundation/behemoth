/**
 * =============================================================================
 * ai/openclawProxy.js — OpenClaw's web UI on its own origin (ai/agentProxy.js)
 * =============================================================================
 * Behemoth's port for OpenClaw (BEHEMOTH_OPENCLAW_PORT, 5056; nginx serves it
 * on 8444). The sign-in chain is agentProxy's; what's OpenClaw's:
 *   - its credential: the trusted-proxy identity OpenClaw allows (the sealed
 *     secret "behemoth-<hex>") in x-behemoth-user, + x-forwarded-for / proto
 *     / host (ai/openclaw.js proxyHeaders — a loopback client is sent as
 *     192.0.2.1: OpenClaw refuses a loopback client behind a proxy);
 *   - a browser's x-openclaw-scopes is dropped (it could only narrow, but
 *     Behemoth decides what goes on).
 * =============================================================================
 */

const config = require('../config/env');
const agentProxy = require('./agentProxy');
const openclaw = require('./openclaw');

const agent = {
  label: 'OpenClaw',
  auditPrefix: 'console.ai.openclaw',
  port: config.openclaw.port,
  publicPort: config.openclaw.publicPort,
  origins: () => openclaw.origins(),
  access: () => openclaw.access(),
  strip: /^x-openclaw-scopes$/i,
  credentialHeaders: (a, req) => {
    const proto = req.protocol === 'https' || req.get?.('x-forwarded-proto') === 'https' ? 'https' : 'http';
    return openclaw.proxyHeaders(a.identity, { proto, host: req.get?.('host') || '', client: req.ip });
  },
};

module.exports = {
  agent,
  start: () => agentProxy.start(agent),
  createApp: () => agentProxy.createApp(agent),
  withoutSession: agentProxy.withoutSession,
  /** (req, identity) → the headers OpenClaw gets (kept for the tests' sake). */
  forwardHeaders: (req, identity, opts) => agentProxy.forwardHeaders(agent, req, { identity }, opts),
};
