/**
 * =============================================================================
 * utils/mongoUri.js — Is a MongoDB address safe to use?
 * =============================================================================
 * Shared by config/env.js (start-up refusal) and the setup wizard
 * (setup/setupServer.js — it tests a remote database before any .env
 * exists, so it can't load config/env.js).
 *
 *   insecureRemote(uri) → true when it's mongodb:// to a host that isn't this
 *   machine and TLS is off. mongodb+srv:// turns TLS on by default; tls=true
 *   / ssl=true turn it on. A local database (127.0.0.1, ::1, localhost, a
 *   Unix socket) is fine without TLS — nothing leaves the server.
 *
 *   redact(uri) → the address with any password replaced by ***
 * =============================================================================
 */

function insecureRemote(uri) {
  const s = String(uri).trim();
  if (/^mongodb\+srv:\/\//i.test(s)) return /[?&](tls|ssl)=false\b/i.test(s);
  const m = s.match(/^mongodb:\/\/(?:[^@/]*@)?([^/?]+)/i);
  if (!m) return false; // not a URI we understand — the driver will complain
  if (/[?&](tls|ssl)=true\b/i.test(s)) return false;
  // Every host in a replica-set list must be local for "no TLS" to be OK.
  const hosts = m[1].split(',').map((h) => decodeURIComponent(h).replace(/:\d+$/, '').replace(/^\[|\]$/g, '').toLowerCase());
  return hosts.some((h) => !['127.0.0.1', 'localhost', '::1'].includes(h) && !h.endsWith('.sock'));
}

/** "mongodb://user:secret@host/db" → "mongodb://user:***@host/db" */
function redact(uri) {
  return String(uri).replace(/(\/\/[^:@/]+:)[^@/]*@/, '$1***@');
}

/** Looks like a MongoDB connection string at all? */
const looksValid = (uri) => /^mongodb(\+srv)?:\/\/[^\s]+$/i.test(String(uri).trim());

module.exports = { insecureRemote, redact, looksValid };
