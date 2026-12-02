/**
 * =============================================================================
 * agent/lib/http.js — The agent's ONLY connection: signed HTTPS to Behemoth
 * =============================================================================
 * The agent always calls OUT to Behemoth (no port is opened on this server).
 * Every request carries:
 *   X-Agent-Id         which agent (its id from enrolment)
 *   X-Agent-Time       now, in ms (Behemoth refuses anything > 2 min off)
 *   X-Agent-Nonce      16 random bytes (Behemoth refuses a repeat)
 *   X-Agent-Signature  Ed25519 signature (base64) of canonical():
 *     "behemoth-agent-v1\n<METHOD>\n<path?query>\n<agentId>\n<time>\n<nonce>\n<sha256 hex of the body>"
 * Behemoth checks it with the public key it stored at enrolment — the
 * private key (/etc/behemoth-agent/key.pem, root 0600) never leaves here.
 * (server/src/agents/index.js verifyRequest() is the other half — the
 * canonical string MUST stay identical.)
 *
 * TLS: a normal certificate (Let's Encrypt…) is checked the normal way.
 * A self-signed Behemoth (IP-only installs) is PINNED: the install command
 * carries the SHA-256 of Behemoth's public key (`--pin`); at enrolment the
 * agent fetches the certificate, checks it against the pin and keeps it
 * (/etc/behemoth-agent/server.pem) as the only CA it trusts — and every
 * connection re-checks the pin.
 * =============================================================================
 */

const crypto = require('node:crypto');
const fs = require('node:fs');
const https = require('node:https');
const net = require('node:net');
const tls = require('node:tls');
const { PATHS, VERSION, fail } = require('./util');

const PROTOCOL = 'behemoth-agent-v1';

const canonical = ({ method, path, agentId, time, nonce, body }) =>
  [PROTOCOL, method.toUpperCase(), path, agentId, String(time), nonce, crypto.createHash('sha256').update(body || '').digest('hex')].join('\n');

/** base64 SHA-256 of a certificate's public key (SPKI DER) — curl's --pinnedpubkey format. */
function spkiPin(certDer) {
  const spki = new crypto.X509Certificate(certDer).publicKey.export({ type: 'spki', format: 'der' });
  return crypto.createHash('sha256').update(spki).digest('base64');
}

/**
 * Fetch Behemoth's certificate WITHOUT trusting it, and keep it only if its
 * key matches the pin from the install command. → PEM
 */
function fetchPinnedCert(url, pin) {
  const u = new URL(url);
  return new Promise((resolve, reject) => {
    const sock = tls.connect({ host: u.hostname, port: Number(u.port) || 443, servername: net.isIP(u.hostname) ? undefined : u.hostname, rejectUnauthorized: false, timeout: 15_000 }, () => {
      const cert = sock.getPeerCertificate(true);
      sock.end();
      if (!cert?.raw) return reject(fail(502, 'Behemoth sent no certificate.'));
      const got = spkiPin(cert.raw);
      if (got !== pin) return reject(fail(502, `Behemoth's certificate doesn't match the pin in the install command (got ${got}). Copy the command again from the Sites app.`, 'PIN_MISMATCH'));
      resolve(new crypto.X509Certificate(cert.raw).toString());
    });
    sock.on('timeout', () => sock.destroy(fail(504, `No answer from ${u.host}.`)));
    sock.on('error', reject);
  });
}

/**
 * The client. cfg = { url, agentId, pin? }, key = Ed25519 KeyObject.
 * request(method, path, body?) → parsed JSON (throws { status, message, code }).
 */
function client(cfg, key, { timeoutMs = 40_000 } = {}) {
  const base = new URL(cfg.url);
  let ca = null;
  if (cfg.pin) {
    try {
      ca = fs.readFileSync(PATHS.ca, 'utf8');
    } catch {
      ca = null;
    }
  }

  // raw: true → the response body as a Buffer (downloads: the agent update),
  // up to maxBytes; otherwise parsed JSON (up to 4 MB).
  function request(method, path, body, { agentId = cfg.agentId, timeout = timeoutMs, raw = false, maxBytes = 4 * 1024 * 1024 } = {}) {
    const data = body === undefined ? '' : JSON.stringify(body);
    const time = Date.now();
    const nonce = crypto.randomBytes(16).toString('hex');
    const signature = crypto.sign(null, Buffer.from(canonical({ method, path, agentId, time, nonce, body: data })), key).toString('base64');
    return new Promise((resolve, reject) => {
      const req = https.request(
        {
          host: base.hostname,
          port: Number(base.port) || 443,
          method,
          path,
          headers: {
            'Content-Type': 'application/json',
            'Content-Length': Buffer.byteLength(data),
            'User-Agent': `behemoth-agent/${VERSION}`,
            'X-Agent-Id': agentId,
            'X-Agent-Time': String(time),
            'X-Agent-Nonce': nonce,
            'X-Agent-Signature': signature,
          },
          timeout,
          ...(ca ? { ca } : {}),
          // Pinned: the CA check above (only Behemoth's own certificate) AND
          // the key must still be the pinned one.
          checkServerIdentity: (host, cert) => {
            const err = tls.checkServerIdentity(host, cert);
            if (err) return err;
            if (cfg.pin && spkiPin(cert.raw) !== cfg.pin) return fail(502, "Behemoth's certificate key changed — it no longer matches this agent's pin.", 'PIN_MISMATCH');
            return undefined;
          },
        },
        (res) => {
          const chunks = [];
          let size = 0;
          res.on('data', (c) => {
            size += c.length;
            if (size <= maxBytes) chunks.push(c);
            else if (raw) res.destroy(fail(413, 'The download is bigger than expected.', 'TOO_BIG'));
          });
          res.on('error', reject);
          res.on('end', () => {
            if (raw && res.statusCode < 400) return resolve(Buffer.concat(chunks));
            let json = {};
            try {
              json = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
            } catch {
              /* keep {} */
            }
            if (res.statusCode >= 400) return reject(fail(res.statusCode, json.error || `Behemoth answered ${res.statusCode}.`, json.code));
            return resolve(json);
          });
        },
      );
      req.on('timeout', () => req.destroy(fail(504, 'Behemoth took too long to answer.')));
      req.on('error', (err) => reject(err.status ? err : fail(503, `Can't reach Behemoth: ${err.code || err.message}`, 'UNREACHABLE')));
      req.end(data);
    });
  }

  return { request };
}

module.exports = { client, fetchPinnedCert, spkiPin, canonical, PROTOCOL };
