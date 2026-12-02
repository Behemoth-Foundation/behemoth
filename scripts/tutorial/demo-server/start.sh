#!/usr/bin/env bash
# =============================================================================
# scripts/tutorial/demo-server/start.sh — (Re)start the tutorial's demo server
# =============================================================================
#   start.sh base      a fresh container from the "base" snapshot (Behemoth
#                      installed by install.sh + the demo sites' files, no sites
#                      added yet) — the state the recorded chapters start from
#   start.sh noble     a bare Ubuntu (then run install.sh in it yourself)
# Ports on this machine (127.0.0.1 only — never the network): 80, 443 (Behemoth), 8443 (install's setup page),
# 8444 / 8445 (the AI agents). --privileged: systemd + ufw need it — a
# developer machine only.
# /.dockerenv is removed: Behemoth would otherwise (rightly) think it runs in
# a container and hide the host-only apps; the demo plays a real server.
# =============================================================================
set -euo pipefail
TAG="${1:-base}"
docker rm -f bhm-demo-server >/dev/null 2>&1 || true
docker run -d --name bhm-demo-server --hostname demo-server --privileged --cgroupns=host \
  -v /sys/fs/cgroup:/sys/fs/cgroup:rw -v "$(cd "$(dirname "$0")/../../.." && pwd)":/mnt/behemoth:ro \
  -p 127.0.0.1:80:80 -p 127.0.0.1:443:443 -p 127.0.0.1:8443:8443 -p 127.0.0.1:8444:8444 -p 127.0.0.1:8445:8445 --tmpfs /run --tmpfs /run/lock \
  "behemoth-demo-server:$TAG" >/dev/null
sleep 6
docker exec bhm-demo-server bash -c 'rm -f /.dockerenv; systemctl restart behemoth 2>/dev/null || true'
# The demo sites' files (only once Behemoth is installed — a bare server gets them after install.sh).
[[ "$TAG" == base ]] && docker exec -i bhm-demo-server bash -s < "$(dirname "$0")/prepare.sh"
for _ in $(seq 1 40); do curl -skf https://127.0.0.1/api/health >/dev/null 2>&1 && { echo "demo server up: https://127.0.0.1"; exit 0; }; sleep 2; done
[[ "$TAG" == base ]] && { echo "Behemoth didn't come up — docker exec -it bhm-demo-server journalctl -u behemoth"; exit 1; } || echo "bare server up"
