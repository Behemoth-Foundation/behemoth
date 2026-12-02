#!/usr/bin/env bash
# =============================================================================
# agent-go/install.sh — Install the Behemoth agent (Go) on Linux or macOS
# =============================================================================
# Served by Behemoth at /agent/install-go.sh; the Sites / Agents app gives the
# full command (it pins Behemoth's certificate when it's self-signed):
#   curl -fsSL [-k --pinnedpubkey sha256//PIN] https://behemoth…/agent/install-go.sh \
#     | sudo bash -s -- --url https://behemoth… --token T [--pin PIN] [--name "Web 1"]
#                        [--no-host-logs] [--new-code]
#
#   1. picks the build for this machine (linux|darwin × amd64|arm64)
#   2. downloads it + its signed release.json from that Behemoth and checks
#      the release SIGNATURE (Behemoth's release key, below) and the binary's
#      SHA-256 — with OpenSSL 3 (Linux; Homebrew's openssl on macOS). With no
#      release key yet / no OpenSSL 3, it says so and relies on the (pinned)
#      HTTPS connection, like the Node agent's installer.
#   3. /opt/behemoth-agent/behemoth-agent + the `behemoth-agent` command.
#      A Node agent already there is replaced — the Go agent uses the SAME
#      /etc/behemoth-agent (key, code, allow-list): no new enrolment needed.
#   4. behemoth-agent enroll (key, authenticator QR, one-time token) — unless
#      already enrolled and no --token given (an upgrade / a switch)
#   5. the service: systemd (behemoth-agent.service) or launchd
#      (/Library/LaunchDaemons/com.behemoth.agent.plist)
# =============================================================================
set -euo pipefail

DEST=/opt/behemoth-agent
# Behemoth's agent release key(s) — base64 SPKI DER (scripts/sign-agent.js
# keygen prints the line; the same as agent/lib/release.js RELEASE_KEYS).
RELEASE_KEYS=(
  'MCowBQYDK2VwAyEAtDmCMbziv5HdWLewcouW1dXr6nDqjy6M1KxSe5EpwaQ=' # keyId 01a93f16e7cc1aca, made 2026-11-13
)

ok() { printf '\033[32m✔\033[0m  %s\n' "$*"; }
warn() { printf '\033[33m⚠\033[0m  %s\n' "$*"; }
die() { printf '\033[31m✖  %s\033[0m\n' "$*" >&2; exit 1; }

URL="" PIN="" ARGS=() HAS_TOKEN=0
while [[ $# -gt 0 ]]; do
  case "$1" in
    --url) URL="$2"; ARGS+=("$1" "$2"); shift 2 ;;
    --pin) PIN="$2"; ARGS+=("$1" "$2"); shift 2 ;;
    --token) HAS_TOKEN=1; ARGS+=("$1" "$2"); shift 2 ;;
    --name) ARGS+=("$1" "$2"); shift 2 ;;
    --no-host-logs|--new-code) ARGS+=("$1"); shift ;;
    *) die "Unknown option: $1" ;;
  esac
done
[[ $EUID -eq 0 ]] || die "Run it as root (… | sudo bash -s -- …)."
[[ -n "$URL" ]] || die "Missing --url (copy the command from Behemoth's Agents app)."
[[ "$URL" == https://* ]] || die "Behemoth's address must start with https://."
URL="${URL%/}"

case "$(uname -s)" in
  Linux) OS=linux; [[ -d /run/systemd/system ]] || die "The agent needs systemd on Linux." ;;
  Darwin) OS=darwin ;;
  *) die "The Go agent runs on Linux and macOS." ;;
esac
case "$(uname -m)" in
  x86_64|amd64) ARCH=amd64 ;;
  aarch64|arm64) ARCH=arm64 ;;
  *) die "No build for $(uname -m)." ;;
esac
TARGET="$OS-$ARCH"

CURL=(curl -fsSL --retry 2)
[[ -n "$PIN" ]] && CURL+=(-k --pinnedpubkey "sha256//$PIN")

echo "== Behemoth agent (Go, $TARGET) → $URL =="

# 1–2. Download + check
tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT
"${CURL[@]}" "$URL/agent/go/$TARGET/behemoth-agent" -o "$tmp/behemoth-agent" || die "Couldn't download the agent for $TARGET from $URL."
have_release=1
"${CURL[@]}" "$URL/agent/go/$TARGET/release.json" -o "$tmp/release.json" 2>/dev/null || have_release=0

# An OpenSSL that knows Ed25519 (3.x; macOS's own LibreSSL doesn't).
OPENSSL=""
for o in openssl /opt/homebrew/opt/openssl@3/bin/openssl /usr/local/opt/openssl@3/bin/openssl; do
  if command -v "$o" >/dev/null 2>&1 && "$o" version 2>/dev/null | grep -q '^OpenSSL [3-9]'; then OPENSSL="$o"; break; fi
done
json_field() { # json_field <file> <key>: a top-level string field (no jq needed)
  sed -n "s/.*\"$2\"[[:space:]]*:[[:space:]]*\"\\([^\"]*\\)\".*/\\1/p" "$1" | head -n1
}
sha256_of() { if command -v sha256sum >/dev/null 2>&1; then sha256sum "$1" | cut -d' ' -f1; else shasum -a 256 "$1" | cut -d' ' -f1; fi; }

if [[ ${#RELEASE_KEYS[@]} -eq 0 ]]; then
  warn "No release key built into this installer yet — trusting the download over $( [[ -n "$PIN" ]] && echo 'the pinned' || echo 'the' ) HTTPS connection."
elif [[ $have_release -eq 0 ]]; then
  die "Behemoth has no signed release for $TARGET — refusing an unsigned agent."
elif [[ -z "$OPENSSL" ]]; then
  warn "No OpenSSL 3 here to check the release signature (macOS: brew install openssl@3) — trusting the HTTPS connection."
else
  manifest="$(node -e 1 >/dev/null 2>&1 && node -e 'process.stdout.write(JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")).manifest)' "$tmp/release.json" || true)"
  if [[ -z "$manifest" ]]; then
    # No node: the manifest string, un-escaped (it only holds \" escapes).
    manifest="$(sed -n 's/.*"manifest"[[:space:]]*:[[:space:]]*"\(\([^"\\]\|\\.\)*\)".*/\1/p' "$tmp/release.json" | sed 's/\\"/"/g')"
  fi
  printf 'behemoth-release-v1\n%s' "$manifest" >"$tmp/signed"
  json_field "$tmp/release.json" signature | "$OPENSSL" base64 -d -A >"$tmp/sig"
  verified=0
  for k in "${RELEASE_KEYS[@]}"; do
    printf -- '-----BEGIN PUBLIC KEY-----\n%s\n-----END PUBLIC KEY-----\n' "$k" >"$tmp/key.pem"
    if "$OPENSSL" pkeyutl -verify -pubin -inkey "$tmp/key.pem" -rawin -in "$tmp/signed" -sigfile "$tmp/sig" >/dev/null 2>&1; then verified=1; break; fi
  done
  [[ $verified -eq 1 ]] || die "The release's signature doesn't check out — refusing to install it."
  printf '%s' "$manifest" | grep -q "\"product\":\"behemoth-agent-go-$TARGET\"" || die "That release isn't for $TARGET."
  want="$(printf '%s' "$manifest" | sed -n 's/.*"behemoth-agent":"\([0-9a-f]\{64\}\)".*/\1/p')"
  [[ "$(sha256_of "$tmp/behemoth-agent")" == "$want" ]] || die "The binary doesn't match the signed release — refusing it."
  ok "Release signature + checksum verified"
fi
chmod 755 "$tmp/behemoth-agent"
"$tmp/behemoth-agent" version >/dev/null 2>&1 || die "That download isn't a working agent for $TARGET."

# 3. Install (replacing a Node agent if there is one)
if [[ $OS == linux ]]; then systemctl stop behemoth-agent 2>/dev/null || true; else launchctl bootout system/com.behemoth.agent 2>/dev/null || true; fi
rm -rf "$DEST.new"
mkdir -p "$DEST.new"
cp "$tmp/behemoth-agent" "$DEST.new/behemoth-agent"
chown -R root:"$( [[ $OS == linux ]] && echo root || echo wheel )" "$DEST.new"
chmod 755 "$DEST.new" "$DEST.new/behemoth-agent"
if [[ -f "$DEST/agent.js" ]]; then
  rm -rf "$DEST.node-old"; mv "$DEST" "$DEST.node-old"
  ok "The Node agent is replaced (kept in $DEST.node-old — remove it once happy)"
fi
rm -rf "$DEST.old"
[[ -d "$DEST" ]] && mv "$DEST" "$DEST.old"
mv "$DEST.new" "$DEST"
rm -rf "$DEST.old"
SBIN=/usr/local/sbin; [[ $OS == darwin ]] && SBIN=/usr/local/bin
mkdir -p "$SBIN"
ln -sf "$DEST/behemoth-agent" "$SBIN/behemoth-agent"
ok "Agent $("$DEST/behemoth-agent" version) in $DEST"

# 4. Enrol
if [[ $HAS_TOKEN -eq 1 ]]; then
  "$DEST/behemoth-agent" enroll "${ARGS[@]}"
else
  [[ -f /etc/behemoth-agent/agent.json ]] || die "Missing --token (copy the command from Behemoth's Agents app)."
  ok "Already enrolled — upgraded only."
fi

# 5. Run it
if [[ $OS == linux ]]; then
  cat >/etc/systemd/system/behemoth-agent.service <<'UNIT'
# Behemoth agent (Go) — installed by agent-go/install.sh
# Runs as root on purpose (restarts services, firewall sets, approved deploys
# as their own users, approved .env files) — limited by its allow-list, which
# only a code from this server's own authenticator entry can change. It opens
# no port: it only calls out to Behemoth.
[Unit]
Description=Behemoth agent
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
ExecStart=/opt/behemoth-agent/behemoth-agent run
WorkingDirectory=/opt/behemoth-agent
Restart=always
RestartSec=5
# 78 = not enrolled yet: don't restart in a loop.
RestartPreventExitStatus=78
NoNewPrivileges=yes
PrivateTmp=yes
ProtectKernelModules=yes
ProtectClock=yes
ProtectHostname=yes
LockPersonality=yes
RestrictSUIDSGID=yes
RestrictRealtime=yes
UMask=0077

[Install]
WantedBy=multi-user.target
UNIT
  systemctl daemon-reload
  systemctl enable --now behemoth-agent >/dev/null 2>&1
  sleep 2
  systemctl is-active --quiet behemoth-agent || die "The agent didn't start — journalctl -u behemoth-agent"
  ok "Running (systemctl status behemoth-agent · journalctl -u behemoth-agent -f)"
else
  cat >/Library/LaunchDaemons/com.behemoth.agent.plist <<'PLIST'
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<!-- Behemoth agent (Go) — installed by agent-go/install.sh. Runs as root; calls out to Behemoth only. -->
<plist version="1.0">
<dict>
  <key>Label</key><string>com.behemoth.agent</string>
  <key>ProgramArguments</key>
  <array><string>/opt/behemoth-agent/behemoth-agent</string><string>run</string></array>
  <key>WorkingDirectory</key><string>/opt/behemoth-agent</string>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key>
  <dict><key>SuccessfulExit</key><true/><key>Crashed</key><true/></dict>
  <key>ThrottleInterval</key><integer>5</integer>
  <key>Umask</key><integer>63</integer>
  <key>StandardOutPath</key><string>/var/log/behemoth-agent.log</string>
  <key>StandardErrorPath</key><string>/var/log/behemoth-agent.log</string>
</dict>
</plist>
PLIST
  chown root:wheel /Library/LaunchDaemons/com.behemoth.agent.plist
  chmod 644 /Library/LaunchDaemons/com.behemoth.agent.plist
  launchctl bootstrap system /Library/LaunchDaemons/com.behemoth.agent.plist
  ok "Running (sudo launchctl print system/com.behemoth.agent · tail -f /var/log/behemoth-agent.log)"
fi
