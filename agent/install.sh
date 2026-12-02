#!/usr/bin/env bash
# =============================================================================
# agent/install.sh — Install the Behemoth agent on ANOTHER server
# =============================================================================
# Huge in capability, light in footprint.
#
# Behemoth's Sites app (Agents → Add a server) shows the exact command, e.g.:
#   curl -fsSL https://behemoth.example.com/agent/install.sh \
#     | sudo bash -s -- --url https://behemoth.example.com --token XXXX
# A Behemoth with a self-signed certificate adds a PIN (the SHA-256 of its
# key) — curl checks it (--pinnedpubkey) and so does the agent, forever:
#   curl -fsSL -k --pinnedpubkey sha256//PIN https://203.0.113.5/agent/install.sh \
#     | sudo bash -s -- --url https://203.0.113.5 --token XXXX --pin PIN
#
# What it does (Ubuntu / Debian with systemd):
#   1. Node.js ≥ 22 — if missing, Node 26 from NodeSource's signed apt
#      repository (key fingerprint checked, like Behemoth's own installer)
#   2. downloads the agent from that Behemoth into /opt/behemoth-agent
#      (root-owned) + `behemoth-agent` command
#   3. behemoth-agent enroll — makes the agent's key, shows the QR code for
#      its authenticator entry (scan it!), registers with the one-time token
#   4. starts behemoth-agent.service
# Re-running it upgrades the agent (and re-enrols with a new token).
# Options after `--`:  --url URL --token T [--pin P] [--name N]
#                      [--no-host-logs] [--new-code]
# =============================================================================
set -euo pipefail

NODE_MAJOR=26
NODE_KEY_URL=https://deb.nodesource.com/gpgkey/nodesource-repo.gpg.key
NODE_KEY_FPR=6F71F525282841EEDAF851B42F59B5F99B1BE0B4
DEST=/opt/behemoth-agent

ok() { printf '\033[32m✔\033[0m  %s\n' "$*"; }
die() { printf '\033[31m✖  %s\033[0m\n' "$*" >&2; exit 1; }

URL="" PIN="" ARGS=()
while [[ $# -gt 0 ]]; do
  case "$1" in
    --url) URL="$2"; ARGS+=("$1" "$2"); shift 2 ;;
    --pin) PIN="$2"; ARGS+=("$1" "$2"); shift 2 ;;
    --token|--name) ARGS+=("$1" "$2"); shift 2 ;;
    --no-host-logs|--new-code) ARGS+=("$1"); shift ;;
    *) die "Unknown option: $1" ;;
  esac
done
[[ $EUID -eq 0 ]] || die "Run it as root (… | sudo bash -s -- …)."
[[ -n "$URL" ]] || die "Missing --url (copy the command from Behemoth's Sites app → Agents)."
[[ "$URL" == https://* ]] || die "Behemoth's address must start with https://."
[[ -d /run/systemd/system ]] || die "The agent needs systemd."
URL="${URL%/}"

# curl options for talking to Behemoth: normal TLS, or exactly the pinned key.
CURL=(curl -fsSL --retry 2)
[[ -n "$PIN" ]] && CURL+=(-k --pinnedpubkey "sha256//$PIN")

echo "== Behemoth agent → $URL =="

# 1. Node.js
have_node=0
if command -v node >/dev/null 2>&1; then
  major="$(node -p 'process.versions.node.split(".")[0]' 2>/dev/null || echo 0)"
  [[ "$major" -ge 22 ]] && have_node=1
fi
if [[ $have_node -eq 0 ]]; then
  command -v apt-get >/dev/null 2>&1 || die "Node.js 22+ is needed — install it first (this installer only knows apt)."
  echo "   Installing Node.js $NODE_MAJOR (NodeSource)…"
  export DEBIAN_FRONTEND=noninteractive
  apt-get update -qq
  apt-get install -y -qq ca-certificates curl gnupg >/dev/null
  install -d -m 0755 /etc/apt/keyrings
  key="$(mktemp)"
  curl -fsSL "$NODE_KEY_URL" -o "$key" || die "Couldn't download NodeSource's signing key."
  fpr="$(gpg --show-keys --with-colons "$key" 2>/dev/null || true)"
  [[ "$fpr" == *"fpr:::::::::${NODE_KEY_FPR}:"* ]] || { rm -f "$key"; die "NodeSource's signing key doesn't have the expected fingerprint — refusing to trust it."; }
  gpg --dearmor --yes -o /etc/apt/keyrings/nodesource.gpg <"$key"
  rm -f "$key"
  echo "deb [signed-by=/etc/apt/keyrings/nodesource.gpg] https://deb.nodesource.com/node_${NODE_MAJOR}.x nodistro main" >/etc/apt/sources.list.d/nodesource.list
  apt-get update -qq && apt-get install -y -qq nodejs >/dev/null
fi
ok "Node.js $(node -v)"
# A QR code in the terminal is nicer than typing a secret (optional).
if ! command -v qrencode >/dev/null 2>&1 && command -v apt-get >/dev/null 2>&1; then
  DEBIAN_FRONTEND=noninteractive apt-get install -y -qq qrencode >/dev/null 2>&1 || true
fi

# 2. The agent itself (from Behemoth — the same version it runs)
tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT
"${CURL[@]}" "$URL/agent/behemoth-agent.tar.gz" -o "$tmp/agent.tar.gz" || die "Couldn't download the agent from $URL."
mkdir -p "$tmp/x"
tar -xzf "$tmp/agent.tar.gz" -C "$tmp/x" --no-same-owner
[[ -f "$tmp/x/agent/agent.js" ]] || die "That download isn't the Behemoth agent."
systemctl stop behemoth-agent 2>/dev/null || true
rm -rf "$DEST.new"
mv "$tmp/x/agent" "$DEST.new"
chown -R root:root "$DEST.new"
chmod -R go-w "$DEST.new"
rm -rf "$DEST.old"
[[ -d "$DEST" ]] && mv "$DEST" "$DEST.old"
mv "$DEST.new" "$DEST"
rm -rf "$DEST.old"
cat >/usr/local/sbin/behemoth-agent <<'EOF'
#!/bin/sh
exec /usr/bin/env node /opt/behemoth-agent/cli.js "$@"
EOF
chmod 755 /usr/local/sbin/behemoth-agent
ok "Agent $(node -p 'require("/opt/behemoth-agent/package.json").version') in $DEST"

# 3. Enrol (key, authenticator entry, one-time token)
if printf '%s ' "${ARGS[@]}" | grep -- '--token' >/dev/null; then
  /usr/local/sbin/behemoth-agent enroll "${ARGS[@]}"
else
  [[ -f /etc/behemoth-agent/agent.json ]] || die "Missing --token (copy the command from Behemoth's Sites app → Agents)."
  ok "Already enrolled — upgraded only."
fi

# 4. Run it
install -m 0644 "$DEST/behemoth-agent.service" /etc/systemd/system/behemoth-agent.service
systemctl daemon-reload
systemctl enable --now behemoth-agent >/dev/null 2>&1
systemctl restart behemoth-agent
sleep 2
systemctl is-active --quiet behemoth-agent || die "The agent didn't start — see: journalctl -u behemoth-agent"
ok "Running — it shows as online in Behemoth (Sites → Agents) within seconds."
echo "   Logs: journalctl -u behemoth-agent -f      Status: sudo behemoth-agent status"
