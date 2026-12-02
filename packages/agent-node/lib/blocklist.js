/**
 * =============================================================================
 * @behemoth/agent-node — lib/blocklist.js: refuse what Behemoth's SOC blocks
 * =============================================================================
 *   const blocked = blocklist({
 *     url: 'https://behemoth.example.com/feed/blocklist.txt',
 *     token: process.env.BEHEMOTH_FEED_TOKEN,   // Sites app → the site → App package
 *     log: security,                            // optional: log each refusal
 *   });
 *   app.use(blocked);                           // early — before your routes
 *
 * Fetches the list (one IP per line) every `intervalSec` (60) and answers
 * matching clients with 403. If Behemoth can't be reached it keeps the last
 * list it had ("fail open" — an outage of Behemoth never takes the site
 * down). blocked.ready is a promise for the first fetch; blocked.stop()
 * ends the timer; blocked.size() = how many addresses are on it.
 * For a Behemoth with a self-signed certificate, run your app with
 * NODE_EXTRA_CA_CERTS pointing at that certificate.
 * =============================================================================
 */

const net = require('node:net');
const { clientIp, normaliseIp } = require('./ip');

function blocklist({ url, token, intervalSec = 60, status = 403, message = 'Forbidden', log, onError = (err) => console.error(`[behemoth blocklist] ${err.message}`), fetchImpl = fetch } = {}) {
  if (!url || !token) throw new Error('blocklist: url and token are needed (Sites app → the site → App package).');
  let set = new Set();
  let timer = null;

  async function refresh() {
    try {
      const res = await fetchImpl(url, { headers: { Authorization: `Bearer ${token}`, 'User-Agent': '@behemoth/agent-node' }, signal: AbortSignal.timeout(15_000) });
      if (!res.ok) throw new Error(`the feed answered ${res.status}`);
      const text = await res.text();
      set = new Set(
        text
          .split('\n')
          .map((l) => normaliseIp(l.replace(/#.*/, '').trim()))
          .filter((l) => net.isIP(l)),
      );
    } catch (err) {
      onError(err); // keep the previous list
    }
  }

  const ready = refresh();
  timer = setInterval(refresh, Math.max(10, intervalSec) * 1000);
  timer.unref?.();

  function middleware(req, res, next) {
    const ip = clientIp(req);
    if (ip && set.has(ip)) {
      log?.event?.('http.blocked', { req, outcome: 'failure', category: 'network', severity: 'info', status, message: `Refused ${ip} (on Behemoth's block list)` });
      res.statusCode = status;
      res.setHeader('Content-Type', 'text/plain; charset=utf-8');
      return res.end(`${message}\n`);
    }
    return next();
  }
  middleware.ready = ready;
  middleware.refresh = refresh;
  middleware.size = () => set.size;
  middleware.has = (ip) => set.has(normaliseIp(ip));
  middleware.stop = () => clearInterval(timer);
  return middleware;
}

module.exports = { blocklist };
