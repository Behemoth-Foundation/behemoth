/**
 * =============================================================================
 * soc/vuln/web.js — Our websites from the outside: certificate, TLS, headers
 * =============================================================================
 * For each address in VULN_SCAN_URLS (e.g. https://example.com,
 * https://behemoth.example.com):
 *   certificate   valid? expires in < 14 days → high, < 30 → medium
 *                 (behind Cloudflare this is Cloudflare's edge certificate)
 *   old TLS       does it still accept TLS 1.0 / 1.1? → medium
 *                 (if this Node's OpenSSL can't even offer them the test is
 *                 skipped, never reported as "fine")
 *   http://       redirects to https:// ? → medium if not
 *   headers       Strict-Transport-Security (≥ 180 days), X-Content-Type-
 *                 Options, clickjacking (X-Frame-Options or CSP frame-
 *                 ancestors), Content-Security-Policy, Referrer-Policy,
 *                 version numbers in Server / X-Powered-By
 * Redirects on the same host are followed (up to 3). A redirect to ANOTHER
 * host (e.g. Cloudflare Access's login page in front of Behemoth) means
 * we can't see the real app's headers — the header checks are skipped for
 * that site and the note says so (certificate + TLS are still checked).
 * Only GET / HEAD of the home page — nothing intrusive, nothing a WAF would
 * mind.
 * =============================================================================
 */

const tls = require('node:tls');
const https = require('node:https');
const http = require('node:http');
const config = require('../../config/env');

const DAY = 24 * 60 * 60 * 1000;
const HALF_YEAR_S = 15_552_000;

const finding = (host, key, severity, title, fix, details = '') => ({ key: `web|${host}|${key}`, category: 'web', target: host, severity, title: `${host}: ${title}`, fix, details });

/** GET a URL without following redirects → { status, headers, cert } */
function get(url, { method = 'GET' } = {}) {
  return new Promise((resolve, reject) => {
    const lib = url.startsWith('https:') ? https : http;
    const req = lib.request(url, { method, timeout: 15_000, headers: { 'User-Agent': 'Behemoth-VulnScan/1.0' } }, (res) => {
      const cert = res.socket.getPeerCertificate ? res.socket.getPeerCertificate() : null;
      res.resume(); // we only need the head
      resolve({ status: res.statusCode, headers: res.headers, cert, protocol: res.socket.getProtocol ? res.socket.getProtocol() : null });
    });
    req.on('timeout', () => req.destroy(new Error('timed out')));
    req.on('error', reject);
    req.end();
  });
}

/** Does the host complete a handshake with ONLY this old TLS version? true / false / null (can't test). */
function acceptsOldTls(host, port, version) {
  return new Promise((resolve) => {
    let sock;
    try {
      sock = tls.connect({ host, port, servername: host, minVersion: version, maxVersion: version, ciphers: 'DEFAULT@SECLEVEL=0', rejectUnauthorized: false, timeout: 10_000 }, () => {
        const got = sock.getProtocol(); // must really be the old version we asked for
        sock.destroy();
        resolve(got === version);
      });
    } catch {
      return resolve(null); // this Node can't offer that version at all
    }
    sock.on('timeout', () => (sock.destroy(), resolve(null)));
    sock.on('error', (err) => {
      // Our own side refusing ("no protocols available", "unsupported protocol"
      // before anything was sent) = can't test; the server refusing = false.
      resolve(/no protocols available|NO_SUITABLE|unsupported protocol/i.test(err.message) && !/alert/i.test(err.message) ? null : false);
    });
  });
}

async function checkOne(raw) {
  const out = [];
  let u;
  try {
    u = new URL(raw);
  } catch {
    return { findings: [], problem: `${raw}: not a URL` };
  }
  if (u.protocol !== 'https:') u = new URL(`https://${u.host}${u.pathname}`);
  const host = u.hostname;
  const port = Number(u.port) || 443;

  // 1. HTTPS + certificate + headers
  let r;
  try {
    r = await get(u.href);
  } catch (err) {
    if (/certificate|self.signed|CERT_|unable to verify/i.test(err.message)) out.push(finding(host, 'cert-invalid', 'critical', `the HTTPS certificate is not trusted (${err.message})`, 'Renew / fix the certificate (Cloudflare edge cert, or certbot on the origin).'));
    else return { findings: [], problem: `${host}: ${err.message}` };
  }
  // Follow same-host redirects; another host = a login gate in front.
  let gated = null;
  for (let hops = 0; r && r.status >= 300 && r.status < 400 && r.headers.location && hops < 3; hops += 1) {
    const next = new URL(r.headers.location, u.href);
    if (next.hostname !== host) {
      gated = next.hostname;
      break;
    }
    try {
      const cert = r.cert;
      r = await get(next.href);
      r.cert = r.cert?.valid_to ? r.cert : cert;
    } catch {
      break;
    }
  }
  if (r) {
    const days = r.cert?.valid_to ? Math.floor((new Date(r.cert.valid_to).getTime() - Date.now()) / DAY) : null;
    if (days != null && days < 14) out.push(finding(host, 'cert-expiry', 'high', `HTTPS certificate expires in ${days} day(s)`, 'Renew it now (Cloudflare renews edge certificates itself — check SSL/TLS → Edge Certificates; origin: sudo certbot renew).'));
    else if (days != null && days < 30) out.push(finding(host, 'cert-expiry', 'medium', `HTTPS certificate expires in ${days} days`, 'Check that automatic renewal is working.'));

  }
  if (r && !gated) {
    const h = r.headers;
    const hsts = String(h['strict-transport-security'] || '');
    const maxAge = Number((hsts.match(/max-age=(\d+)/i) || [])[1]);
    if (!hsts) out.push(finding(host, 'hsts', 'medium', 'no Strict-Transport-Security header (browsers may still try plain http)', 'Turn on HSTS (Cloudflare → SSL/TLS → Edge Certificates → HSTS, or add_header Strict-Transport-Security "max-age=31536000; includeSubDomains" always; in nginx).'));
    else if (maxAge < HALF_YEAR_S) out.push(finding(host, 'hsts-short', 'low', `Strict-Transport-Security max-age is only ${Math.round(maxAge / 86400)} days`, 'Use max-age=31536000 (1 year).'));
    if (String(h['x-content-type-options'] || '').toLowerCase() !== 'nosniff') out.push(finding(host, 'nosniff', 'low', 'no "X-Content-Type-Options: nosniff" header', 'Add it (helmet() sets it in Express; or add_header in nginx).'));
    const csp = String(h['content-security-policy'] || '');
    if (!h['x-frame-options'] && !/frame-ancestors/i.test(csp)) out.push(finding(host, 'clickjacking', 'medium', 'can be framed by other sites (no X-Frame-Options / CSP frame-ancestors) — clickjacking', 'Send X-Frame-Options: DENY (or SAMEORIGIN), or CSP frame-ancestors \'self\'.'));
    if (!csp) out.push(finding(host, 'csp', 'low', 'no Content-Security-Policy header', 'Add a Content-Security-Policy (helmet\'s default is a good start).'));
    if (!h['referrer-policy']) out.push(finding(host, 'referrer', 'low', 'no Referrer-Policy header', 'Send Referrer-Policy: strict-origin-when-cross-origin (or no-referrer).'));
    if (/\d/.test(String(h.server || ''))) out.push(finding(host, 'server-version', 'low', `the Server header gives away a version ("${h.server}")`, 'nginx: server_tokens off;'));
    if (h['x-powered-by']) out.push(finding(host, 'powered-by', 'low', `the X-Powered-By header gives away the stack ("${h['x-powered-by']}")`, 'Express: app.disable(\'x-powered-by\') (helmet does it).'));
  }

  // 2. Old TLS versions
  const old = [];
  let untested = 0;
  for (const [v, label] of [
    ['TLSv1', 'TLS 1.0'],
    ['TLSv1.1', 'TLS 1.1'],
  ]) {
    const ok = await acceptsOldTls(host, port, v);
    if (ok === true) old.push(label);
    if (ok === null) untested += 1;
  }
  if (old.length) out.push(finding(host, 'old-tls', 'medium', `still accepts ${old.join(' and ')}`, 'Cloudflare → SSL/TLS → Edge Certificates → Minimum TLS Version: 1.2 (origin nginx: ssl_protocols TLSv1.2 TLSv1.3;).'));

  // 3. http:// → https://
  try {
    const p = await get(`http://${host}/`, { method: 'HEAD' });
    const loc = String(p.headers.location || '');
    if (!(p.status >= 300 && p.status < 400 && loc.startsWith('https://'))) out.push(finding(host, 'no-https-redirect', 'medium', `http:// answers ${p.status} instead of redirecting to https://`, 'Cloudflare → SSL/TLS → Edge Certificates → Always Use HTTPS (or a 301 in nginx).'));
  } catch {
    /* port 80 closed entirely = fine */
  }

  const problems = [];
  if (gated) problems.push(`${host}: sends visitors to a sign-in on ${gated} — headers not checked`);
  if (untested === 2) problems.push(`${host}: old-TLS test not possible from this Node`);
  return { findings: out, problem: problems.join('; ') || null };
}

async function web() {
  if (!config.vuln.urls.length) return { ok: false, unavailable: true, note: 'No websites to check — set VULN_SCAN_URLS in the Behemoth .env (e.g. https://example.com,https://behemoth.example.com).', findings: [] };
  const findings = [];
  const problems = [];
  for (const url of config.vuln.urls) {
    const r = await checkOne(url);
    findings.push(...r.findings);
    if (r.problem) problems.push(r.problem);
  }
  return { ok: true, note: `${config.vuln.urls.length} site(s)${problems.length ? ` — ${problems.join('; ')}` : ''}`, findings };
}

module.exports = { web, checkOne };
