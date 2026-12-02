#!/usr/bin/env bash
# =============================================================================
# deploy.sh — Deploy BEHEMOTH itself (never one of your sites)
# =============================================================================
# Huge in capability, light in footprint.
#
# Run as root (sudo). install.sh runs it once at the end of the install;
# after that, run it again (or press Deploy in Behemoth's Deploy center) to
# ship a new version. It:
#
#   1. updates the source checkout (git pull of BRANCH, or a given --ref)
#   2. copies it into a NEW release folder  /opt/behemoth/releases/<time>-<commit>
#   3. builds it AS THE behemoth USER (npm never runs as root), then makes
#      the release root-owned and read-only
#   4. installs the root helpers (files, ops), the firewall wrapper, the
#      sudoers rules, the systemd units, the nginx site + certificate, UFW
#   5. switches /opt/behemoth/current to the new release, restarts Behemoth
#      and waits for /api/health — if it doesn't come up healthy, current
#      goes BACK to the previous release automatically
#   6. keeps the last 5 releases (for --rollback)
#
# Usage:
#   sudo ./deploy.sh                        pull + deploy
#   sudo ./deploy.sh --ref <commit>         deploy that commit (pinned until
#                                           the next plain deploy)
#   sudo ./deploy.sh --no-pull              deploy the checkout as it is
#   sudo ./deploy.sh --rollback             back to the previous (older) release;
#                                           again = one further back
#   sudo ./deploy.sh --ssh-allow-from LIST  limit SSH to these addresses
#                                           (comma list; "any" = open again)
#   sudo ./deploy.sh --ops-totp-reset       new "Behemoth server actions" 2FA
#                                           secret (QR code shown here)
#   sudo ./deploy.sh --from-dir DIR         deploy an unpacked, signature-
#                                           checked RELEASE (the Deploy app's
#                                           "Update" — the ops helper runs this)
#   sudo ./deploy.sh --trust-release-key    replace the trusted release signing
#                                           key with this release's (key change)
#
# Settings it remembers: /etc/behemoth/deploy.conf (written by install.sh):
#   SOURCE_DIR BRANCH SERVER_NAME TLS_MODE LE_EMAIL CF_TEAM CF_AUD SSH_ALLOW_FROM
# Behemoth's own settings: /var/lib/behemoth/behemoth.env (never in a release).
# =============================================================================
set -Eeuo pipefail
umask 022

# ---- Fixed places -------------------------------------------------------------
APP_USER=behemoth
BASE=/opt/behemoth
RELEASES="$BASE/releases"
CURRENT="$BASE/current"
DATA=/var/lib/behemoth
LOG_DIR=/var/log/behemoth
ENV_FILE="$DATA/behemoth.env"
ETC=/etc/behemoth
CONF="$ETC/deploy.conf"
KEEP_RELEASES=5
ACME_ROOT=/var/www/certbot
NGINX_SITE=/etc/nginx/sites-available/behemoth

# ---- Output helpers -------------------------------------------------------------
if [[ -t 1 ]]; then C_G=$'\e[32m'; C_Y=$'\e[33m'; C_R=$'\e[31m'; C_B=$'\e[1m'; C_0=$'\e[0m'; else C_G=; C_Y=; C_R=; C_B=; C_0=; fi
step() { printf '\n%s==> %s%s\n' "$C_B" "$*" "$C_0"; }
ok() { printf '    %s✓%s %s\n' "$C_G" "$C_0" "$*"; }
warn() { printf '    %s!%s %s\n' "$C_Y" "$C_0" "$*" >&2; }
# A failed deploy removes its own (never-live) release folder, so --rollback
# can only ever land on releases that actually ran.
RELEASE=""
drop_failed_release() {
  [[ -n "$RELEASE" && -d "$RELEASE" ]] || return 0
  [[ "$(readlink -f "$CURRENT" 2>/dev/null || true)" == "$RELEASE" ]] && return 0
  rm -rf "$RELEASE"
}
die() {
  printf '\n%s✗ %s%s\n' "$C_R" "$*" "$C_0" >&2
  drop_failed_release
  exit 1
}
trap 'die "deploy.sh failed at line $LINENO (see the output above)."' ERR

[[ $EUID -eq 0 ]] || die "Run deploy.sh as root (sudo ./deploy.sh)."

# ---- Arguments --------------------------------------------------------------------
ARG_REF=""; DO_PULL=1; ROLLBACK=0; ARG_SSH=""; OPS_TOTP_RESET=0; FROM_DIR=""; TRUST_KEY=0
while [[ $# -gt 0 ]]; do
  case "$1" in
    --ref) ARG_REF="${2:-}"; shift 2 ;;
    --no-pull) DO_PULL=0; shift ;;
    --rollback) ROLLBACK=1; shift ;;
    --ssh-allow-from) ARG_SSH="${2:-}"; shift 2 ;;
    --ops-totp-reset) OPS_TOTP_RESET=1; shift ;;
    --from-dir) FROM_DIR="${2:-}"; shift 2 ;;
    --trust-release-key) TRUST_KEY=1; shift ;;
    -h | --help) sed -n '2,42p' "$0"; exit 0 ;;
    *) die "Unknown option: $1 (see --help)" ;;
  esac
done
[[ -z "$ARG_REF" || "$ARG_REF" =~ ^[0-9a-f]{7,40}$ ]] || die "--ref takes a commit id (7-40 hex characters)."
[[ -n "$FROM_DIR" && -n "$ARG_REF" ]] && die "--from-dir and --ref can't be combined."
if [[ -n "$FROM_DIR" ]]; then
  # A release unpacked by the ops helper: root-owned, not writable by others.
  FROM_DIR="$(cd "$FROM_DIR" 2>/dev/null && pwd)" || die "--from-dir: no such folder."
  [[ "$(stat -c %u "$FROM_DIR")" == 0 && $(( 0$(stat -c %a "$FROM_DIR") & 022 )) -eq 0 ]] || die "--from-dir: $FROM_DIR must be root-owned and not writable by others."
fi

# ---- Remembered settings ------------------------------------------------------------
[[ -f "$CONF" ]] || die "$CONF is missing — run install.sh first."
# shellcheck source=/dev/null
source "$CONF"
: "${SOURCE_DIR:?SOURCE_DIR missing in $CONF}" "${SERVER_NAME:?SERVER_NAME missing in $CONF}" "${TLS_MODE:?TLS_MODE missing in $CONF}"
BRANCH="${BRANCH:-main}"; LE_EMAIL="${LE_EMAIL:-}"; CF_TEAM="${CF_TEAM:-}"; CF_AUD="${CF_AUD:-}"; SSH_ALLOW_FROM="${SSH_ALLOW_FROM:-}"
if [[ -n "$ARG_SSH" ]]; then
  [[ "$ARG_SSH" == any ]] && SSH_ALLOW_FROM="" || SSH_ALLOW_FROM="$ARG_SSH"
fi
[[ "$TLS_MODE" == letsencrypt || "$TLS_MODE" == selfsigned ]] || die "TLS_MODE must be letsencrypt or selfsigned ($CONF)."
[[ -f "$ENV_FILE" ]] || die "$ENV_FILE is missing — run install.sh first."

save_conf() {
  local tmp; tmp="$(mktemp "$ETC/.deploy.conf.XXXX")"
  {
    echo "# Written by install.sh / deploy.sh — Behemoth's deploy settings."
    printf 'SOURCE_DIR=%q\nBRANCH=%q\nSERVER_NAME=%q\nTLS_MODE=%q\nLE_EMAIL=%q\nCF_TEAM=%q\nCF_AUD=%q\nSSH_ALLOW_FROM=%q\n' \
      "$SOURCE_DIR" "$BRANCH" "$SERVER_NAME" "$TLS_MODE" "$LE_EMAIL" "$CF_TEAM" "$CF_AUD" "$SSH_ALLOW_FROM"
  } >"$tmp"
  chmod 0644 "$tmp"; mv -f "$tmp" "$CONF"
}
save_conf

# One "KEY=value  # comment" from Behemoth's .env (quotes removed).
env_get() {
  local line value
  line="$(grep -E "^[[:space:]]*$1=" "$ENV_FILE" 2>/dev/null | tail -n1 || true)"
  value="${line#*=}"
  value="${value%%[[:space:]]#*}"
  value="$(printf '%s' "$value" | sed -e 's/^[[:space:]]*//' -e 's/[[:space:]]*$//')"
  value="${value#\"}"; value="${value%\"}"; value="${value#\'}"; value="${value%\'}"
  printf '%s' "$value"
}

NODE_BIN="$(command -v node || true)"
[[ -n "$NODE_BIN" ]] || die "Node.js isn't installed — run install.sh first."
PORT="$(env_get BEHEMOTH_PORT)"; PORT="${PORT:-5055}"
[[ "$PORT" =~ ^[0-9]{2,5}$ ]] || die "BEHEMOTH_PORT in $ENV_FILE isn't a port number."
# OpenClaw's own origin (Phase 20): Behemoth's second loopback port, and the
# public port nginx serves it on (8444 — 8443 is the install's setup page).
OC_PORT="$(env_get BEHEMOTH_OPENCLAW_PORT)"; OC_PORT="${OC_PORT:-5056}"
OC_PUBLIC="$(env_get BEHEMOTH_OPENCLAW_PUBLIC_PORT)"; OC_PUBLIC="${OC_PUBLIC:-8444}"
[[ "$OC_PORT" =~ ^[0-9]{2,5}$ && "$OC_PUBLIC" =~ ^[0-9]{2,5}$ ]] || die "BEHEMOTH_OPENCLAW_PORT / BEHEMOTH_OPENCLAW_PUBLIC_PORT in $ENV_FILE aren't port numbers."
[[ "$OC_PORT" != "$PORT" ]] || die "BEHEMOTH_OPENCLAW_PORT can't be BEHEMOTH_PORT ($PORT)."
[[ "$OC_PUBLIC" != 443 && "$OC_PUBLIC" != 80 && "$OC_PUBLIC" != 8443 ]] || die "BEHEMOTH_OPENCLAW_PUBLIC_PORT can't be 80, 443 or 8443 (Behemoth and its setup page use them)."
# Hermes Agent's own origin (Phase 20d): the same, on 5057 / 8445.
HM_PORT="$(env_get BEHEMOTH_HERMES_PORT)"; HM_PORT="${HM_PORT:-5057}"
HM_PUBLIC="$(env_get BEHEMOTH_HERMES_PUBLIC_PORT)"; HM_PUBLIC="${HM_PUBLIC:-8445}"
[[ "$HM_PORT" =~ ^[0-9]{2,5}$ && "$HM_PUBLIC" =~ ^[0-9]{2,5}$ ]] || die "BEHEMOTH_HERMES_PORT / BEHEMOTH_HERMES_PUBLIC_PORT in $ENV_FILE aren't port numbers."
[[ "$HM_PORT" != "$PORT" && "$HM_PORT" != "$OC_PORT" ]] || die "BEHEMOTH_HERMES_PORT can't be BEHEMOTH_PORT or BEHEMOTH_OPENCLAW_PORT."
[[ "$HM_PUBLIC" != 443 && "$HM_PUBLIC" != 80 && "$HM_PUBLIC" != 8443 && "$HM_PUBLIC" != "$OC_PUBLIC" ]] || die "BEHEMOTH_HERMES_PUBLIC_PORT can't be 80, 443, 8443 or OpenClaw's public port."
UPLOAD_MB="$(env_get BEHEMOTH_UPLOAD_MAX_MB)"; UPLOAD_MB="${UPLOAD_MB:-100}"
[[ "$UPLOAD_MB" =~ ^[0-9]{1,5}$ ]] || UPLOAD_MB=100

as_app() { runuser -u "$APP_USER" -- env HOME="$DATA" npm_config_cache="$DATA/.npm" PATH="$PATH" "$@"; }

health() {
  local _i
  for _i in $(seq 1 30); do
    if curl -fsS --max-time 3 "http://127.0.0.1:$PORT/api/health" 2>/dev/null | grep -q '"status":"ok"'; then return 0; fi
    sleep 1
  done
  return 1
}

# Point "current" at a release atomically (a new symlink renamed over the old).
switch_to() {
  ln -sfn "$1" "$BASE/.current.new"
  mv -Tf "$BASE/.current.new" "$CURRENT"
}

# Releases, newest first.
releases() { find "$RELEASES" -mindepth 1 -maxdepth 1 -type d -printf '%f\n' 2>/dev/null | sort -r; }

# =============================================================================
# --rollback: back to the release before the current one
# =============================================================================
if [[ $ROLLBACK -eq 1 ]]; then
  step "Rolling back"
  now="$(basename "$(readlink -f "$CURRENT" || true)")"
  # The newest release OLDER than the running one (names start with the build
  # time, so name order = age) — rolling back again goes further back.
  prev="$(releases | awk -v now="$now" '$0 < now' | head -n1 || true)"
  [[ -n "$prev" ]] || die "There's no older release to roll back to."
  switch_to "$RELEASES/$prev"
  systemctl restart behemoth
  health || die "Rolled back to $prev, but Behemoth isn't answering — journalctl -u behemoth -n 50"
  ok "Now running $prev (was $now)"
  exit 0
fi

# =============================================================================
# 1. Source
# =============================================================================
# This run builds from BUILD_SRC: the git checkout (SOURCE_DIR), or a signed
# release unpacked by the ops helper (--from-dir). deploy.conf keeps SOURCE_DIR.
BUILD_SRC="${FROM_DIR:-$SOURCE_DIR}"
step "Source: $BUILD_SRC"
[[ -d "$BUILD_SRC/server" && -d "$BUILD_SRC/client" ]] || die "$BUILD_SRC doesn't look like a Behemoth source folder."
SHA="nogit"
if [[ -n "$FROM_DIR" ]]; then
  SHA="v$(node -p "require('$FROM_DIR/server/package.json').version" 2>/dev/null || echo unknown)"
  ok "Release $SHA (signature checked by the ops helper)"
fi
# The checkout usually belongs to an ordinary user; git refuses to work on
# someone else's repository ("dubious ownership") unless told it's safe.
git() { command git -c safe.directory="$SOURCE_DIR" "$@"; }
if [[ -z "$FROM_DIR" ]] && git -C "$SOURCE_DIR" rev-parse --git-dir >/dev/null 2>&1; then
  owner="$(stat -c %U "$SOURCE_DIR")"
  as_owner() { runuser -u "$owner" -- "$@"; } # runs the real git as the owner (their repo, their credentials)
  [[ "$owner" == root ]] && as_owner() { "$@"; }
  if [[ -n "$ARG_REF" ]]; then
    as_owner git -C "$SOURCE_DIR" fetch --quiet origin || warn "git fetch failed — using the commits already here"
    as_owner git -C "$SOURCE_DIR" checkout --quiet --detach "$ARG_REF" || die "Commit $ARG_REF isn't in $SOURCE_DIR."
    ok "Pinned to $ARG_REF (a plain deploy follows $BRANCH again)"
  elif [[ $DO_PULL -eq 1 ]]; then
    as_owner git -C "$SOURCE_DIR" checkout --quiet "$BRANCH"
    as_owner git -C "$SOURCE_DIR" pull --quiet --ff-only origin "$BRANCH" || die "git pull failed (local changes in $SOURCE_DIR? network?)."
    ok "Up to date with origin/$BRANCH"
  fi
  SHA="$(git -C "$SOURCE_DIR" rev-parse --short=12 HEAD)"
fi
RELEASE_ID="$(date -u +%Y%m%d%H%M%S)-$SHA"
RELEASE="$RELEASES/$RELEASE_ID"

# =============================================================================
# 2. Release folder + build (as the behemoth user)
# =============================================================================
step "Building release $RELEASE_ID"
install -d -m 0755 "$RELEASES"
install -d -o "$APP_USER" -g "$APP_USER" -m 0750 "$DATA" "$DATA/data" "$LOG_DIR"
# Public status pages (Uptime → Status pages): Behemoth writes their static
# files here; nginx serves them (world-readable — they hold only public data).
install -d -o "$APP_USER" -g "$APP_USER" -m 0755 /var/www/behemoth-status
# (Repairs ownership too, should anything have changed it.)
chown -R -h "$APP_USER:$APP_USER" "$DATA/data" "$LOG_DIR"
[[ -d "$DATA/.npm" ]] && chown -R -h "$APP_USER:$APP_USER" "$DATA/.npm"
rsync -a --delete \
  --exclude '.git' --exclude 'node_modules' --exclude 'client/dist' \
  --exclude 'server/.env' --exclude 'server/.env.bak*' --exclude 'server/data' --exclude 'server/logs' \
  --exclude 'scripts/.denylist' --exclude '.DS_Store' \
  "$BUILD_SRC/" "$RELEASE/"
chown -R "$APP_USER:$APP_USER" "$RELEASE"
build_ok=1
as_app bash -c "cd '$RELEASE/server' && npm ci --omit=dev --no-fund --no-audit --loglevel=error" || build_ok=0
[[ $build_ok -eq 1 ]] && { as_app bash -c "cd '$RELEASE/client' && npm ci --no-fund --no-audit --loglevel=error && npm run build --silent" || build_ok=0; }
if [[ $build_ok -eq 0 ]]; then
  rm -rf "$RELEASE"
  die "The build failed — nothing was changed (Behemoth keeps running the current release)."
fi
rm -rf "$RELEASE/client/node_modules" # only needed to build
rm -rf "$RELEASE/server/data" "$RELEASE/server/logs"
# Root-owned and read-only from here on: Behemoth can't change its own code.
# (-h: never follow a symbolic link to change something outside the release.)
chown -R -h root:root "$RELEASE"
chmod -R go-w "$RELEASE"
# Behemoth's runtime folders live OUTSIDE the release (kept across deploys) —
# linked in only AFTER the ownership change above.
ln -s "$DATA/data" "$RELEASE/server/data"
ln -s "$LOG_DIR" "$RELEASE/server/logs"
chmod 0755 "$RELEASE/deploy.sh" "$RELEASE/install.sh" 2>/dev/null || true
ok "Built"

# The settings deploy.sh owns (everything else in the .env stays as it is).
origin="https://$SERVER_NAME"
[[ "$SERVER_NAME" == _ ]] && origin="https://$(env_get BEHEMOTH_PUBLIC_IP)"
printf '{"NODE_ENV":"production","SERVE_CLIENT":"true","TRUST_PROXY":"1","BEHEMOTH_ROOT":"%s","BEHEMOTH_SOURCE_DIR":"%s","BEHEMOTH_RESTART_MODE":"systemd","BEHEMOTH_ORIGIN":"%s","BEHEMOTH_CF_ACCESS_TEAM_DOMAIN":"%s","BEHEMOTH_CF_ACCESS_AUD":"%s","DEPLOY_BRANCH":"%s"}' \
  "$CURRENT" "$SOURCE_DIR" "$origin" "$CF_TEAM" "$CF_AUD" "$BRANCH" |
  "$NODE_BIN" "$RELEASE/server/scripts/write-env.js" "$ENV_FILE" >/dev/null
chown "$APP_USER:$APP_USER" "$ENV_FILE"; chmod 0600 "$ENV_FILE"

# =============================================================================
# 3. Root helpers (Files app, Deploy center / Jobs) — code copied root-owned
# =============================================================================
step "Root helpers"
install -d -m 0755 "$ETC" /opt/behemoth-files /opt/behemoth-ops
install -m 0644 "$RELEASE"/files-helper/{helper.js,fileOps.js,fileRules.js} /opt/behemoth-files/
install -m 0644 "$RELEASE"/ops-helper/{helper.js,totp.js,minisign.js,backup.js,update.js,hosting.js,tunnel.js,docker-install.sh} /opt/behemoth-ops/
# Site deploy allow-list: root-only (the ops helper writes it, with a server code).
install -d -m 0700 -o root -g root "$ETC/deploy-targets.d"
# Self-updates: Behemoth downloads releases here; the helper unpacks them,
# after checking the signature, into $BASE/update-src (root-owned).
install -d -o "$APP_USER" -g "$APP_USER" -m 0750 "$DATA/data/updates"
install -d -m 0755 -o root -g root "$BASE/update-src"
# The release signing key this server trusts: installed ONCE (first deploy),
# then only replaced on purpose (--trust-release-key) — an update can never
# swap the key it's checked with.
KEY_SRC="$RELEASE/deploy/release-key.pub"
if [[ -s "$KEY_SRC" ]] && { [[ ! -s "$ETC/release-key.pub" ]] || [[ $TRUST_KEY -eq 1 ]]; }; then
  install -m 0644 -o root -g root "$KEY_SRC" "$ETC/release-key.pub"
  ok "Trusting release signing key $(grep -o 'public key [0-9A-F]*' "$ETC/release-key.pub" | cut -d' ' -f3)"
elif [[ -s "$KEY_SRC" ]] && ! cmp -s "$KEY_SRC" "$ETC/release-key.pub"; then
  warn "This release ships a DIFFERENT signing key than the one this server trusts — kept the old one (sudo ./deploy.sh --trust-release-key to switch)."
fi
printf '%s\n' "# Written by deploy.sh." "FILES_SOCKET=/run/behemoth/files.sock" "FILES_SOCKET_GROUP=$APP_USER" \
  "BEHEMOTH_ROOT=$CURRENT" "FILES_TRASH_DIR=/var/lib/behemoth-trash" "FILES_TRASH_DAYS=7" "FILES_UPLOAD_MAX_MB=$UPLOAD_MB" >"$ETC/files-helper.env"
TOTP_FILE="$ETC/ops-totp"
if [[ ! -s "$TOTP_FILE" || $OPS_TOTP_RESET -eq 1 ]]; then
  secret="$("$NODE_BIN" -e "process.stdout.write(require('/opt/behemoth-ops/totp.js').generateSecret())")"
  (umask 077 && printf '%s\n' "$secret" >"$TOTP_FILE")
  chown root:root "$TOTP_FILE"; chmod 0600 "$TOTP_FILE"
  uri="$(SECRET="$secret" HOST="$SERVER_NAME" "$NODE_BIN" -e "process.stdout.write(require('/opt/behemoth-ops/totp.js').otpauthUri({ secret: process.env.SECRET, account: process.env.HOST === '_' ? 'server' : process.env.HOST, issuer: 'Behemoth server actions' }))")"
  printf '\n    %sScan this with your authenticator app — "Behemoth server actions".%s\n' "$C_Y" "$C_0"
  printf '    Deploy / updates / reboot / Vault ask for its code. It is shown ONLY now\n'
  printf '    (re-run with --ops-totp-reset for a new one).\n\n'
  if command -v qrencode >/dev/null 2>&1; then qrencode -t ANSIUTF8 "$uri"; fi
  printf '\n    Cannot scan it? Enter this key by hand: %s\n\n' "$secret"
  unset secret uri
fi
printf '%s\n' "# Written by deploy.sh." "OPS_SOCKET=/run/behemoth-ops/ops.sock" "OPS_SOCKET_GROUP=$APP_USER" \
  "BEHEMOTH_ROOT=$CURRENT" "OPS_TOTP_FILE=$TOTP_FILE" "UPDATE_STAGING_DIR=$DATA/data/updates" >"$ETC/ops-helper.env"
chmod 0644 "$ETC/files-helper.env" "$ETC/ops-helper.env"
for unit in behemoth-files behemoth-ops; do
  sed -e "s|__NODE__|$NODE_BIN|g" "$RELEASE/deploy/systemd/$unit.service.template" >"/etc/systemd/system/$unit.service"
done
systemctl daemon-reload
systemctl enable --quiet behemoth-files behemoth-ops
systemctl restart behemoth-files behemoth-ops
ok "behemoth-files + behemoth-ops running"

# The Docker helper (Vessels) — only where Docker is installed. Behemoth's user
# is NEVER added to the `docker` group (that is root); it asks this helper.
if [[ -S /var/run/docker.sock ]] || command -v docker >/dev/null 2>&1; then
  install -d -m 0755 /opt/behemoth-docker
  install -m 0644 "$RELEASE"/docker-helper/{helper.js,rules.js} /opt/behemoth-docker/
  printf '%s\n' "# Written by deploy.sh." "DOCKER_HELPER_SOCKET=/run/behemoth-docker/docker.sock" "DOCKER_HELPER_GROUP=$APP_USER" \
    "DOCKER_SOCK=/var/run/docker.sock" "OPS_SOCKET=/run/behemoth-ops/ops.sock" >"$ETC/docker-helper.env"
  chmod 0644 "$ETC/docker-helper.env"
  sed -e "s|__NODE__|$NODE_BIN|g" "$RELEASE/deploy/systemd/behemoth-docker.service.template" >/etc/systemd/system/behemoth-docker.service
  systemctl daemon-reload
  systemctl enable --quiet behemoth-docker
  systemctl restart behemoth-docker
  ok "behemoth-docker running (Vessels)"
  if id -nG "$APP_USER" | tr ' ' '\n' | grep -qx docker; then
    warn "$APP_USER is in the docker group — that is root. Removing it (Vessels uses the Docker helper)."
    gpasswd -d "$APP_USER" docker >/dev/null || true
  fi
else
  printf '    %s\n' "No Docker here — Vessels stays unavailable (install Docker, then run deploy.sh again)."
fi

# =============================================================================
# 4. Firewall wrapper + sudoers (exactly these root commands, nothing else)
# =============================================================================
step "Firewall wrapper + sudo rules"
install -m 0755 -o root -g root "$RELEASE/deploy/behemoth-fw" /usr/local/sbin/behemoth-fw
trusted="$(env_get SOC_TRUSTED_IPS)"
printf '# Written by deploy.sh from SOC_TRUSTED_IPS — never blocked by the SOC.\n%s\n' "${trusted//,/$'\n'}" >"$ETC/soc-trusted"
chmod 0644 "$ETC/soc-trusted"
units="$(env_get BEHEMOTH_SYSTEMD_UNITS)"; units="${units:-nginx,ssh,cron}"
rules=""
for unit in ${units//,/ }; do
  [[ "$unit" =~ ^[a-zA-Z0-9@._-]+$ ]] || { warn "BEHEMOTH_SYSTEMD_UNITS: skipping odd name '$unit'"; continue; }
  for verb in restart reload start stop; do
    [[ "$verb" == stop && ( "$unit" == nginx || "$unit" == ssh || "$unit" == sshd ) ]] && continue
    rules+="${rules:+, }/usr/bin/systemctl $verb $unit.service"
  done
done
rules+="${rules:+, }/usr/sbin/ufw status verbose, /usr/local/sbin/behemoth-fw block *, /usr/local/sbin/behemoth-fw unblock *, /usr/local/sbin/behemoth-fw list"
tmp="$(mktemp)"
{ echo "# Written by deploy.sh — Behemoth's root commands. Change BEHEMOTH_SYSTEMD_UNITS and redeploy."; echo "$APP_USER ALL=(root) NOPASSWD: $rules"; } >"$tmp"
if visudo -cqf "$tmp"; then
  install -m 0440 -o root -g root "$tmp" /etc/sudoers.d/behemoth
  ok "Service controls for: ${units//,/, } (+ SOC firewall blocks)"
else
  warn "The generated sudo rules failed visudo — not installed (service buttons won't work)"
fi
rm -f "$tmp"
# Logs app: nginx logs + the journal are readable by "adm".
id -nG "$APP_USER" | tr ' ' '\n' | grep -qx adm || { usermod -aG adm "$APP_USER"; ok "Added $APP_USER to the adm group"; }

# =============================================================================
# 5. HTTPS certificate + nginx
# =============================================================================
step "nginx + HTTPS ($TLS_MODE)"
install -d -m 0755 "$ACME_ROOT"
# A fresh server may not have nginx running yet — start it (reloads below
# then work; reload-or-restart also covers a stopped nginx).
systemctl enable --quiet --now nginx
if [[ "$TLS_MODE" == selfsigned ]]; then
  CERT="$ETC/tls/cert.pem"; KEY="$ETC/tls/key.pem"
  if [[ ! -s "$CERT" ]]; then
    install -d -m 0700 "$ETC/tls"
    ip="$(env_get BEHEMOTH_PUBLIC_IP)"
    openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:prime256v1 -nodes -days 825 \
      -subj "/CN=Behemoth" -addext "subjectAltName=IP:${ip:-127.0.0.1}" -keyout "$KEY" -out "$CERT" 2>/dev/null
    chmod 0600 "$KEY"
    ok "Self-signed certificate made (SHA-256: $(openssl x509 -in "$CERT" -noout -fingerprint -sha256 | cut -d= -f2))"
  fi
else
  CERT="/etc/letsencrypt/live/$SERVER_NAME/fullchain.pem"; KEY="/etc/letsencrypt/live/$SERVER_NAME/privkey.pem"
  if [[ ! -s "$CERT" ]]; then
    # A tiny HTTP-only site just for the first certificate.
    printf 'server {\n  listen 80;\n  listen [::]:80;\n  server_name %s;\n  location ^~ /.well-known/acme-challenge/ { root %s; }\n  location / { return 503; }\n}\n' "$SERVER_NAME" "$ACME_ROOT" >"$NGINX_SITE"
    ln -sf "$NGINX_SITE" /etc/nginx/sites-enabled/behemoth
    nginx -t -q && systemctl reload-or-restart nginx
    certbot certonly --webroot -w "$ACME_ROOT" -d "$SERVER_NAME" --email "$LE_EMAIL" --agree-tos --no-eff-email --non-interactive ||
      die "Let's Encrypt refused the certificate — check that $SERVER_NAME's DNS points at this server (and isn't proxied the first time), then run deploy.sh again."
    ok "Certificate issued for $SERVER_NAME"
  fi
fi
guard=""
# shellcheck disable=SC2016 # $http_cf_access_jwt_assertion is an NGINX variable
[[ -n "$CF_TEAM" && -n "$CF_AUD" ]] && guard='if ($http_cf_access_jwt_assertion = "") { return 403; }'
# IP-only: Behemoth must be nginx's DEFAULT site (requests carry the bare IP,
# not a name). Debian/Ubuntu's stock "default" site claims that slot, so it
# is switched off — only when it's still the untouched stock file.
default_server=""
if [[ "$SERVER_NAME" == _ ]]; then
  default_server=" default_server"
  if [[ -L /etc/nginx/sites-enabled/default ]] && cmp -s "$(readlink -f /etc/nginx/sites-enabled/default)" /etc/nginx/sites-available/default &&
    grep -q "default_server" /etc/nginx/sites-available/default && grep -q "/var/www/html" /etc/nginx/sites-available/default; then
    rm -f /etc/nginx/sites-enabled/default
    ok "Switched off nginx's stock default site (Behemoth answers on this IP)"
  fi
fi
sed -e "s|__BEHEMOTH_DOMAIN__|$SERVER_NAME|g" -e "s|__DEFAULT_SERVER__|$default_server|g" -e "s|__BEHEMOTH_PORT__|$PORT|g" -e "s|__UPLOAD_MAX_MB__|$UPLOAD_MB|g" \
  -e "s|__OPENCLAW_PORT__|$OC_PORT|g" -e "s|__OPENCLAW_PUBLIC_PORT__|$OC_PUBLIC|g" \
  -e "s|__HERMES_PORT__|$HM_PORT|g" -e "s|__HERMES_PUBLIC_PORT__|$HM_PUBLIC|g" \
  -e "s|__SSL_CERT__|$CERT|g" -e "s|__SSL_KEY__|$KEY|g" -e "s|__CF_ACCESS_GUARD__|$guard|g" \
  "$RELEASE/deploy/nginx/behemoth.conf.template" >"$NGINX_SITE.new"
cp -f "$NGINX_SITE" "$NGINX_SITE.prev" 2>/dev/null || true
mv -f "$NGINX_SITE.new" "$NGINX_SITE"
ln -sf "$NGINX_SITE" /etc/nginx/sites-enabled/behemoth
if ! nginx -t -q 2>/dev/null; then
  # Never leave a broken nginx behind: put the previous site back.
  if [[ -f "$NGINX_SITE.prev" ]]; then mv -f "$NGINX_SITE.prev" "$NGINX_SITE"; else rm -f /etc/nginx/sites-enabled/behemoth; fi
  nginx -t 2>&1 | tail -5 >&2 || true
  die "nginx rejected the new site (the previous one was put back)."
fi
systemctl reload-or-restart nginx
ok "nginx site installed ($([[ -n "$guard" ]] && echo "Cloudflare Access required" || echo "no Cloudflare Access"))"

# =============================================================================
# 6. UFW (SSH first, so enabling it can't lock you out)
# =============================================================================
if command -v ufw >/dev/null 2>&1; then
  step "Firewall (UFW)"
  if [[ -n "$SSH_ALLOW_FROM" ]]; then
    for ip in ${SSH_ALLOW_FROM//,/ }; do
      ufw allow from "$ip" to any port 22 proto tcp comment 'Behemoth SSH (allow-listed)' >/dev/null
    done
    ufw delete allow OpenSSH >/dev/null 2>&1 || true
    ufw delete allow 22/tcp >/dev/null 2>&1 || true
    ok "SSH only from: $SSH_ALLOW_FROM"
  else
    ufw allow 22/tcp comment 'Behemoth SSH' >/dev/null
  fi
  ufw allow 80/tcp comment 'Behemoth HTTP (redirect + certificates)' >/dev/null
  ufw allow 443/tcp comment 'Behemoth HTTPS' >/dev/null
  # OpenClaw's own origin (Behemoth checks the sign-in there too).
  ufw allow "$OC_PUBLIC/tcp" comment 'Behemoth OpenClaw (signed-in admins)' >/dev/null
  ufw allow "$HM_PUBLIC/tcp" comment 'Behemoth Hermes Agent (signed-in admins)' >/dev/null
  ufw --force enable >/dev/null
  ok "UFW on: SSH, 80, 443"
fi

# =============================================================================
# 7. Switch to the new release — and back if it isn't healthy
# =============================================================================
step "Switching to $RELEASE_ID"
sed -e "s|__NODE__|$NODE_BIN|g" "$RELEASE/deploy/systemd/behemoth.service.template" >/etc/systemd/system/behemoth.service
systemctl daemon-reload
systemctl enable --quiet behemoth
# The release running now (only if "current" really is a link to one).
previous=""
if [[ -L "$CURRENT" ]]; then
  previous="$(readlink -f "$CURRENT" || true)"
  [[ "$previous" == "$RELEASES"/* && -d "$previous" && "$previous" != "$RELEASE" ]] || previous=""
fi
switch_to "$RELEASE"
systemctl restart behemoth
if health; then
  ok "Behemoth is running $RELEASE_ID and healthy"
else
  if [[ -n "$previous" ]]; then
    switch_to "$previous"
    systemctl restart behemoth
    health && warn "Rolled back to $(basename "$previous") — it is healthy again."
  fi
  die "The new release didn't come up healthy — journalctl -u behemoth -n 80"
fi

# Unpacked update sources: keep the newest 3 (they're only needed to build).
find "$BASE/update-src" -mindepth 1 -maxdepth 1 -type d -printf '%T@ %p\n' 2>/dev/null | sort -rn | tail -n +4 | cut -d' ' -f2- | while read -r old; do rm -rf "$old"; done

# Keep the newest releases (never the current one).
live="$(basename "$(readlink -f "$CURRENT")")"
# ("|| true": on a fresh server there's nothing else yet — grep finding no
# line must not count as a failure.)
{ releases | grep -vx "$live" || true; } | tail -n +"$KEEP_RELEASES" | while read -r old; do rm -rf "${RELEASES:?}/$old"; done

trap - ERR
printf '\n%sDeployed%s → https://%s\n' "$C_G" "$C_0" "$([[ "$SERVER_NAME" == _ ]] && env_get BEHEMOTH_PUBLIC_IP || echo "$SERVER_NAME")"
printf '  Logs: journalctl -u behemoth -f     Roll back: sudo %s/deploy.sh --rollback\n' "$CURRENT"
