/**
 * =============================================================================
 * @behemoth/agent-node — lib/honeypot.js: decoys + canaries for scanners
 * =============================================================================
 *   const trap = honeypot({ log: security });
 *   app.use(trap.canaries);   // early (after your body parser to see bodies too)
 *   app.use(trap.decoys);     // late — just before your 404 handler
 *
 * Bots fish all day for /.env, /.git/config, /wp-login.php, /.aws/credentials…
 * DECOYS answer those paths with FAKE content that looks real. Every response
 * gets ONE canary token (marker "BHMCANARY" + 24 hex), and every secret-
 * looking value in it carries that token — so whatever value comes back, it
 * names the exact response (who, when, which decoy) it leaked from.
 *
 * Logged (event.action; the SOC sees app.http.honeypot_*), labels = what
 * Behemoth's Honeypot tab shows IN FULL:
 *   http.honeypot_hit     (low)   decoy, path, proto, host, bytes,
 *                                 contentType, canary (the full token),
 *                                 served (the EXACT content handed back —
 *                                 capped at 20,000 characters)
 *   http.honeypot_canary  (high)  a planted token came BACK (URL, headers,
 *                                 body): canary (full), fromDecoy, fromPath,
 *                                 firstServedToIp, firstServedAt, proto, host
 *                                 — the attacker read a decoy and tried it.
 * The token registry (which token went to whom) holds the last 5,000
 * responses in memory; an older token is still caught (it has the marker),
 * just without "first served to".
 *
 * Safe by construction: nothing real is ever read. Hosts are *.invalid,
 * addresses are documentation ranges (203.0.113.x, 198.51.100.x), keys are
 * dead. Only paths a real app never serves are decoys (dotfiles, wp-*,
 * *.php, backups) — check `paths` against your routes; add / remove with
 * `extraPaths` ({ '/path': (token) => ({ type, body }) }) / `skipPaths`.
 * If nginx answers 404 for dotfiles itself, let these paths through.
 * =============================================================================
 */

const crypto = require('node:crypto');
const { clientIp } = require('./ip');

const SERVED_MAX = 20_000;
const REGISTRY_MAX = 5_000;

const hex = (n) => crypto.randomBytes(n).toString('hex');

/**
 * The decoys: path → { id, make(token) → { type, body } }. `id` is what the
 * SOC's Honeypot tab names ("env-file" → ".env secrets file").
 */
function decoyFiles() {
  // A fake secret: realistic prefix + THE response's token + a little random.
  const sec = (token, prefix = '', n = 8) => `${prefix}${token}${hex(n)}`;
  const env = (t) => ({ type: 'text/plain', body: `APP_ENV=production\nAPP_KEY=base64:${sec(t)}\nDB_HOST=db1.internal.invalid\nDB_USER=app\nDB_PASSWORD=${sec(t)}\nREDIS_URL=redis://:${sec(t)}@cache.internal.invalid:6379\nSTRIPE_SECRET_KEY=${sec(t, 'sk_live_')}\nAWS_ACCESS_KEY_ID=AKIA${hex(8).toUpperCase()}\nAWS_SECRET_ACCESS_KEY=${sec(t, '', 12)}\n` });
  const login = () => ({ type: 'text/html', body: '<!doctype html><html><head><title>Log In</title></head><body><form method="post" action="/wp-login.php"><p><label>Username<br><input name="log"></label></p><p><label>Password<br><input type="password" name="pwd"></label></p><p><input type="submit" value="Log In"></p></form></body></html>\n' });
  return {
    '/.env': { id: 'env-file', make: env },
    '/.env.production': { id: 'env-file', make: env },
    '/.git/config': { id: 'git-config', make: (t) => ({ type: 'text/plain', body: `[core]\n\trepositoryformatversion = 0\n\tfilemode = true\n\tbare = false\n[remote "origin"]\n\turl = https://deploy:${sec(t)}@git.internal.invalid/web/site.git\n\tfetch = +refs/heads/*:refs/remotes/origin/*\n[branch "main"]\n\tremote = origin\n\tmerge = refs/heads/main\n` }) },
    '/.aws/credentials': { id: 'aws-credentials', make: (t) => ({ type: 'text/plain', body: `[default]\naws_access_key_id = AKIA${hex(8).toUpperCase()}\naws_secret_access_key = ${sec(t, '', 12)}\nregion = us-east-1\n` }) },
    '/config.json': { id: 'config-json', make: (t) => ({ type: 'application/json', body: `${JSON.stringify({ database: { host: '198.51.100.23', user: 'app', password: sec(t) }, apiKey: sec(t), smtp: { host: 'mail.internal.invalid', pass: sec(t) } }, null, 2)}\n` }) },
    '/backup.sql': { id: 'backup-sql', make: (t) => ({ type: 'application/sql', body: `-- dump of app_production\nCREATE TABLE users (id INT PRIMARY KEY, email VARCHAR(200), password_hash VARCHAR(200), api_token VARCHAR(80));\nINSERT INTO users VALUES (1,'admin@example.com','$2b$12$${hex(22)}','${sec(t)}');\nINSERT INTO users VALUES (2,'ops@example.com','$2b$12$${hex(22)}','${sec(t)}');\n` }) },
    '/wp-login.php': { id: 'wordpress', make: login },
    '/wp-admin/': { id: 'wordpress', make: login },
    '/xmlrpc.php': { id: 'xmlrpc', make: () => ({ type: 'text/xml', body: '<?xml version="1.0"?><methodResponse><fault><value><string>XML-RPC server accepts POST requests only.</string></value></fault></methodResponse>\n' }) },
    '/phpinfo.php': { id: 'phpinfo', make: (t) => ({ type: 'text/html', body: `<html><body><h1>PHP Version 8.1.2</h1><table><tr><td>System</td><td>Linux web1 5.15.0</td></tr><tr><td>SERVER_ADDR</td><td>203.0.113.10</td></tr><tr><td>DB_PASSWORD</td><td>${sec(t)}</td></tr></table></body></html>\n` }) },
    '/phpmyadmin/': { id: 'phpmyadmin', make: () => ({ type: 'text/html', body: '<!doctype html><html><head><title>phpMyAdmin</title></head><body><form method="post"><input name="pma_username"><input type="password" name="pma_password"><button>Go</button></form></body></html>\n' }) },
  };
}

const protoOf = (req) => (req.protocol || (req.socket?.encrypted ? 'https' : 'http')).toLowerCase();

function honeypot({ log, marker = 'BHMCANARY', extraPaths = {}, skipPaths = [], maxBodyScan = 64 * 1024 } = {}) {
  if (!/^[A-Z0-9]{6,20}$/.test(marker)) throw new Error('honeypot: marker must be 6–20 capital letters / digits.');
  const files = decoyFiles();
  for (const [p, make] of Object.entries(extraPaths)) files[p] = { id: p, make };
  for (const p of skipPaths) delete files[p];
  const paths = new Map(Object.entries(files).map(([p, d]) => [p.toLowerCase(), d]));
  const tokenRe = new RegExp(`${marker}[0-9a-f]{24}`);

  // token → { decoy, path, ip, at } for the last REGISTRY_MAX responses.
  const registry = new Map();
  const remember = (token, info) => {
    registry.set(token, info);
    if (registry.size > REGISTRY_MAX) registry.delete(registry.keys().next().value);
  };

  const write = (action, req, severity, message, labels) => log?.event?.(action, { req, outcome: 'unknown', category: 'intrusion_detection', severity, message, labels });

  /** Answer a decoy path (GET / HEAD / POST), else pass on. */
  function decoys(req, res, next) {
    const p = String(req.originalUrl || req.url || '').split('?')[0].toLowerCase();
    const d = paths.get(p);
    if (!d || !['GET', 'HEAD', 'POST'].includes(req.method)) return next();
    const token = `${marker}${hex(12)}`;
    const out = d.make(token);
    const ip = clientIp(req);
    remember(token, { decoy: d.id, path: p, ip, at: new Date().toISOString() });
    write('http.honeypot_hit', req, 'low', `Decoy ${p} fetched by ${ip}`, {
      decoy: d.id,
      path: p,
      proto: protoOf(req),
      host: String(req.headers?.host || '').slice(0, 120) || undefined,
      bytes: Buffer.byteLength(out.body),
      contentType: out.type,
      canary: token,
      // The EXACT content handed to this attacker (all fake), for the SOC.
      served: out.body.length > SERVED_MAX ? `${out.body.slice(0, SERVED_MAX)}\n… (cut at ${SERVED_MAX} characters)` : out.body,
    });
    res.statusCode = 200;
    res.setHeader('Content-Type', `${out.type}; charset=utf-8`);
    res.setHeader('Cache-Control', 'no-store');
    return res.end(req.method === 'HEAD' ? undefined : out.body);
  }

  /** A planted token came back → log it (and carry on — the app answers normally). */
  function canaries(req, res, next) {
    const parts = [req.originalUrl || req.url || ''];
    for (const h of ['authorization', 'cookie', 'x-api-key', 'x-auth-token', 'referer']) if (req.headers?.[h]) parts.push(String(req.headers[h]));
    if (req.body && typeof req.body === 'object') {
      try {
        parts.push(JSON.stringify(req.body).slice(0, maxBodyScan));
      } catch {
        /* unserialisable body */
      }
    } else if (typeof req.body === 'string') parts.push(req.body.slice(0, maxBodyScan));
    const m = parts.join('\n').match(tokenRe);
    if (m) {
      const token = m[0];
      const origin = registry.get(token);
      write('http.honeypot_canary', req, 'high', `A planted fake secret came back from ${clientIp(req)}${origin ? ` — it was served in ${origin.path} to ${origin.ip}` : ''}`, {
        canary: token,
        fromDecoy: origin?.decoy,
        fromPath: origin?.path,
        firstServedToIp: origin?.ip,
        firstServedAt: origin?.at,
        proto: protoOf(req),
        host: String(req.headers?.host || '').slice(0, 120) || undefined,
      });
    }
    return next();
  }

  return { decoys, canaries, paths: [...paths.keys()] };
}

module.exports = { honeypot };
