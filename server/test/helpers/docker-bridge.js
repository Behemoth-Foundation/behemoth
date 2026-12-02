/**
 * =============================================================================
 * test/helpers/docker-bridge.js — Let agent containers reach a test server
 * =============================================================================
 * The agent tests run a Behemoth server on 127.0.0.1 and an agent in a Docker
 * container that calls it at host.docker.internal (--add-host
 * host.docker.internal:host-gateway).
 *
 *   macOS / Windows (Docker Desktop): host.docker.internal reaches the host's
 *     127.0.0.1 — nothing to do.
 *   Linux (CI, servers): host-gateway is the Docker bridge's address on the
 *     host (e.g. 172.17.0.1), and a server on 127.0.0.1 never answers there.
 *
 * So on Linux we ALSO listen on that bridge address — same port — and hand
 * each connection to the same server. Never 0.0.0.0: the test server stays
 * off the network; only containers on this host can reach it.
 * =============================================================================
 */
const net = require('node:net');
const { spawnSync } = require('node:child_process');

/** The address host-gateway means on this host (Linux), or null. */
function bridgeGateway() {
  if (process.platform !== 'linux') return null;
  const r = spawnSync('docker', ['network', 'inspect', 'bridge', '--format', '{{(index .IPAM.Config 0).Gateway}}'], { encoding: 'utf8' });
  const ip = (r.stdout || '').trim();
  return r.status === 0 && net.isIPv4(ip) ? ip : null;
}

/**
 * After srv.listen(0, '127.0.0.1'): on Linux, also accept connections on the
 * Docker bridge at the same port. Returns a close() for t.after().
 */
async function alsoOnDockerBridge(srv) {
  const ip = bridgeGateway();
  if (!ip) return async () => {};
  const bridge = net.createServer((sock) => srv.emit('connection', sock));
  await new Promise((resolve, reject) => {
    bridge.once('error', reject);
    bridge.listen(srv.address().port, ip, resolve);
  });
  return () => new Promise((r) => bridge.close(() => r()));
}

module.exports = { alsoOnDockerBridge, bridgeGateway };
