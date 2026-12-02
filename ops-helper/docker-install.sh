#!/usr/bin/env bash
# =============================================================================
# ops-helper/docker-install.sh — Install Docker Engine for Vessels (as root)
# =============================================================================
# Run by the ops helper (POST /docker/install, with the server code) in a
# transient unit. No input from Behemoth: everything here is fixed.
#   1. Docker's OFFICIAL apt repository; its signing key must have the pinned
#      fingerprint below (like install.sh does for NodeSource) — else stop.
#   2. docker-ce, docker-ce-cli, containerd.io, docker-buildx-plugin,
#      docker-compose-plugin; docker.service on.
#   3. The Docker helper (behemoth-docker) from this Behemoth release —
#      Behemoth's user is NEVER added to the docker group (that is root).
# Usage: docker-install.sh <BEHEMOTH_ROOT> <node binary> <app group>
#        docker-install.sh --check-key <file>   (tests: only the key check)
# =============================================================================
set -euo pipefail
export DEBIAN_FRONTEND=noninteractive PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin

# Docker's release signing key (docs.docker.com/engine/install).
DOCKER_KEY_FPR=9DC858229FC7DD38854AE2D88D81803C0EBFCD88

check_key() { # check_key <armored key file> → 0 when it's Docker's
  gpg --show-keys --with-colons "$1" 2>/dev/null | grep -q "^fpr:::::::::${DOCKER_KEY_FPR}:"
}

if [[ "${1:-}" == "--check-key" ]]; then
  check_key "$2" && echo "key OK" && exit 0
  echo "key MISMATCH" >&2
  exit 1
fi

ROOT="${1:?BEHEMOTH_ROOT}"
NODE="${2:?node}"
GROUP="${3:?app group}"
say() { printf '{"t":"log","msg":"%s"}\n' "$*"; }

[[ $EUID -eq 0 ]] || { echo "needs root" >&2; exit 1; }
. /etc/os-release
case "$ID" in ubuntu | debian) ;; *) say "Docker install: only Ubuntu / Debian here (this is $ID)."; exit 1 ;; esac

if ! command -v docker >/dev/null 2>&1; then
  say "Installing Docker Engine from Docker's apt repository…"
  apt-get update -qq
  apt-get install -y -qq ca-certificates curl gnupg >/dev/null
  install -d -m 0755 /etc/apt/keyrings
  key="$(mktemp)"
  curl -fsSL "https://download.docker.com/linux/$ID/gpg" -o "$key"
  if ! check_key "$key"; then
    rm -f "$key"
    say "Docker's signing key does NOT have the expected fingerprint — refusing to trust it."
    exit 1
  fi
  gpg --dearmor --yes -o /etc/apt/keyrings/docker.gpg <"$key"
  rm -f "$key"
  chmod 0644 /etc/apt/keyrings/docker.gpg
  echo "deb [arch=$(dpkg --print-architecture) signed-by=/etc/apt/keyrings/docker.gpg] https://download.docker.com/linux/$ID ${VERSION_CODENAME} stable" >/etc/apt/sources.list.d/docker.list
  apt-get update -qq
  apt-get install -y -qq docker-ce docker-ce-cli containerd.io docker-buildx-plugin docker-compose-plugin >/dev/null
fi
systemctl enable --now docker >/dev/null
say "Docker $(docker version --format '{{.Server.Version}}' 2>/dev/null || echo '?') is running."

# The Docker helper — same files + unit as deploy.sh puts in.
install -d -m 0755 /opt/behemoth-docker
install -m 0644 "$ROOT"/docker-helper/{helper.js,rules.js} /opt/behemoth-docker/
printf '%s\n' "# Written by docker-install.sh (Vessels)." "DOCKER_HELPER_SOCKET=/run/behemoth-docker/docker.sock" "DOCKER_HELPER_GROUP=$GROUP" \
  "DOCKER_SOCK=/var/run/docker.sock" "OPS_SOCKET=/run/behemoth-ops/ops.sock" >/etc/behemoth/docker-helper.env
chmod 0644 /etc/behemoth/docker-helper.env
sed -e "s|__NODE__|$NODE|g" "$ROOT/deploy/systemd/behemoth-docker.service.template" >/etc/systemd/system/behemoth-docker.service
systemctl daemon-reload
systemctl enable --now behemoth-docker >/dev/null
systemctl restart behemoth-docker
if id -nG "$GROUP" 2>/dev/null | tr ' ' '\n' | grep -qx docker; then gpasswd -d "$GROUP" docker >/dev/null || true; fi
say "Vessels is ready (behemoth-docker)."
printf '{"t":"result","ok":true}\n'
