#!/usr/bin/env bash
# =============================================================================
# install.sh — Install Behemoth on a server (Ubuntu 22.04 / 24.04, Debian 12)
# =============================================================================
# Huge in capability, light in footprint.
#
# Run it as root from a checkout of the Behemoth repository:
#
#   sudo ./install.sh                 the setup wizard, right here in the terminal
#   sudo ./install.sh --gui           the setup wizard in your BROWSER (it prints
#                                     an address + a one-time setup token)
#   sudo ./install.sh --unattended …  no questions — everything from options
#                                     (see --help)
#
# What it does:
#   1. checks the system (OS, systemd, a previous install)
#   2. asks: database (local / remote), first admin, address (domain / IP)
#   3. installs what's missing: Node.js 26 (NodeSource apt repo), nginx,
#      certbot, ufw, git, rsync, qrencode, unattended-upgrades, bzip2,
#      unzip… and MongoDB 9.0 (official apt
#      repo) for a local database — it lists them and asks first
#   4. creates the "behemoth" system user and its folders
#   5. sets up the database (local: bound to 127.0.0.1, password-protected,
#      its own user; remote: connection + TLS checked)
#   6. writes Behemoth's settings (/var/lib/behemoth/behemoth.env, 0600 —
#      fresh session secret and 2FA key)
#   7. deploys Behemoth (./deploy.sh: build, helpers, nginx + HTTPS, UFW,
#      systemd) and creates the first admin
#
# --gui: steps 2 happen in the browser. install.sh starts a small setup page
# (as the unprivileged behemoth user, temporary HTTPS on port 8443), waits for
# the answers, then does all the root work itself — the browser never runs
# anything as root.
#
# Behemoth itself deploys with ./deploy.sh from now on (or the Deploy center).
# In Docker? Use compose.yaml instead (see README.md).
# =============================================================================
set -Eeuo pipefail
umask 022

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
APP_USER=behemoth
DATA=/var/lib/behemoth
ENV_FILE="$DATA/behemoth.env"
ETC=/etc/behemoth
CONF="$ETC/deploy.conf"
BOOT=/opt/behemoth/bootstrap
SETUP_DIR="$DATA/setup"
SETUP_PORT=8443
NODE_MAJOR=26      # Node.js LTS (verified Nov 2026) — 24 is the minimum
MONGO_SERIES=9.0   # MongoDB Community (verified Nov 2026)
# MongoDB 9's apt repository signing key, and its fingerprint (checked
# against the repository's Release.gpg, Nov 2026). The download is refused
# unless it has exactly this fingerprint.
MONGO_KEY_URL=https://pgp.mongodb.com/server-9.asc
MONGO_KEY_FPR=B3B42B6C39E5CDDEC0A27E3CF366D55B602E502D
# NodeSource's apt repository signing key (fingerprint checked Nov 2026).
NODE_KEY_URL=https://deb.nodesource.com/gpgkey/nodesource-repo.gpg.key
NODE_KEY_FPR=6F71F525282841EEDAF851B42F59B5F99B1BE0B4

if [[ -t 1 ]]; then C_G=$'\e[32m'; C_Y=$'\e[33m'; C_R=$'\e[31m'; C_B=$'\e[1m'; C_D=$'\e[2m'; C_0=$'\e[0m'; else C_G=; C_Y=; C_R=; C_B=; C_D=; C_0=; fi
step() { printf '\n%s==> %s%s\n' "$C_B" "$*" "$C_0"; status_set "$*" running; }
ok() { printf '    %s✓%s %s\n' "$C_G" "$C_0" "$*"; }
warn() { printf '    %s!%s %s\n' "$C_Y" "$C_0" "$*" >&2; }
die() {
  printf '\n%s✗ %s%s\n' "$C_R" "$*" "$C_0" >&2
  status_error "$*"
  exit 1
}
trap 'die "install.sh failed at line $LINENO (see the output above)."' ERR

# =============================================================================
# Options
# =============================================================================
MODE=interactive; ASSUME_YES=0
SOURCE_DIR="$SCRIPT_DIR"; BRANCH=main
DB_MODE=""; DB_URI="${BEHEMOTH_DB_URI:-}"; ALLOW_INSECURE_DB=false
SERVER_NAME=""; TLS_MODE=""; LE_EMAIL=""; PUBLIC_IP=""; CF_TEAM=""; CF_AUD=""
ADMIN_USER=""; ADMIN_EMAIL=""; ADMIN_NAME=""; SSH_ALLOW_FROM=""

usage() {
  cat <<EOF
Usage: sudo ./install.sh [--gui | --unattended] [options]

  --gui                      answer the setup questions in a browser
  --unattended               no questions (needs --db, an address and --admin)
  -y, --yes                  don't ask before installing packages

  --db local|remote          where Behemoth's MongoDB is
                             (remote: put the URI in the BEHEMOTH_DB_URI
                             environment variable — never on the command line)
  --allow-insecure-db        accept a remote database WITHOUT TLS (private links only)
  --domain NAME --email ADDR a domain with a Let's Encrypt certificate
  --ip-only [--ip ADDR]      no domain: self-signed certificate on the IP address
  --cf-team T --cf-aud A     Behemoth sits behind Cloudflare Access
  --admin USER [--admin-email ADDR] [--admin-name "Name"]
                             the first admin (terminal / unattended modes)
  --ssh-allow-from LIST      limit SSH to these addresses (comma list)
  --branch NAME              the git branch deploys follow (main)
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --gui) MODE=gui; shift ;;
    --unattended) MODE=unattended; ASSUME_YES=1; shift ;;
    -y | --yes) ASSUME_YES=1; shift ;;
    --db) DB_MODE="${2:-}"; shift 2 ;;
    --allow-insecure-db) ALLOW_INSECURE_DB=true; shift ;;
    --domain) SERVER_NAME="${2:-}"; TLS_MODE=letsencrypt; shift 2 ;;
    --email) LE_EMAIL="${2:-}"; shift 2 ;;
    --ip-only) SERVER_NAME=_; TLS_MODE=selfsigned; shift ;;
    --ip) PUBLIC_IP="${2:-}"; shift 2 ;;
    --cf-team) CF_TEAM="${2:-}"; shift 2 ;;
    --cf-aud) CF_AUD="${2:-}"; shift 2 ;;
    --admin) ADMIN_USER="${2:-}"; shift 2 ;;
    --admin-email) ADMIN_EMAIL="${2:-}"; shift 2 ;;
    --admin-name) ADMIN_NAME="${2:-}"; shift 2 ;;
    --ssh-allow-from) SSH_ALLOW_FROM="${2:-}"; shift 2 ;;
    --branch) BRANCH="${2:-}"; shift 2 ;;
    -h | --help) usage; exit 0 ;;
    *) printf 'Unknown option: %s\n\n' "$1" >&2; usage >&2; exit 1 ;;
  esac
done

# =============================================================================
# Progress for the browser wizard (status.json — read by the setup page)
# =============================================================================
STATUS_FILE="$SETUP_DIR/status.json"
status_on() { [[ "$MODE" == gui && -d "$SETUP_DIR" ]] && command -v node >/dev/null 2>&1; }
# status_set "<step name>" running|done|failed ["detail"] — the previous
# running step is marked done when a new one starts.
status_set() {
  status_on || return 0
  STEP_NAME="$1" STEP_STATE="$2" STEP_DETAIL="${3:-}" FILE="$STATUS_FILE" node -e '
    const fs = require("fs"); const f = process.env.FILE;
    let s = { steps: [], done: false }; try { s = JSON.parse(fs.readFileSync(f, "utf8")); } catch {}
    if (process.env.STEP_STATE === "running") for (const x of s.steps) if (x.state === "running") x.state = "done";
    const name = process.env.STEP_NAME.replace(/^=+> /, "");
    let x = s.steps.find((y) => y.name === name); if (!x) { x = { name }; s.steps.push(x); }
    x.state = process.env.STEP_STATE; if (process.env.STEP_DETAIL) x.detail = process.env.STEP_DETAIL;
    fs.writeFileSync(f + ".tmp", JSON.stringify(s)); fs.renameSync(f + ".tmp", f);' 2>/dev/null || true
  [[ -f "$STATUS_FILE" ]] && chown "$APP_USER" "$STATUS_FILE" 2>/dev/null || true
}
status_error() {
  status_on || return 0
  ERR="$1" FILE="$STATUS_FILE" node -e '
    const fs = require("fs"); const f = process.env.FILE; let s = { steps: [] };
    try { s = JSON.parse(fs.readFileSync(f, "utf8")); } catch {}
    for (const x of s.steps) if (x.state === "running") x.state = "failed";
    s.error = process.env.ERR; fs.writeFileSync(f, JSON.stringify(s));' 2>/dev/null || true
}
status_done() {
  status_on || return 0
  URL="$1" FILE="$STATUS_FILE" node -e '
    const fs = require("fs"); const f = process.env.FILE; let s = { steps: [] };
    try { s = JSON.parse(fs.readFileSync(f, "utf8")); } catch {}
    for (const x of s.steps) if (x.state === "running") x.state = "done";
    s.done = true; s.url = process.env.URL; fs.writeFileSync(f, JSON.stringify(s));' 2>/dev/null || true
}

# =============================================================================
# Small helpers
# =============================================================================
ask() { # ask VAR "Question" [default]
  local __v __d="${3:-}"
  read -r -p "    $2${__d:+ [$__d]}: " __v || true
  printf -v "$1" '%s' "${__v:-$__d}"
}
ask_secret() { # ask_secret VAR "Question"
  local __v
  read -r -s -p "    $2: " __v || true
  echo
  printf -v "$1" '%s' "$__v"
}
confirm() { # confirm "Question" → 0 yes
  [[ $ASSUME_YES -eq 1 ]] && return 0
  local a; read -r -p "    $1 [Y/n] " a || true
  [[ -z "$a" || "$a" =~ ^[Yy] ]]
}
valid_domain() { [[ "$1" =~ ^([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$ ]]; }
valid_email() { [[ "$1" =~ ^[^@[:space:]]+@[^@[:space:]]+\.[^@[:space:]]+$ ]]; }
valid_user() { [[ "$1" =~ ^[a-z0-9][a-z0-9._-]{2,49}$ ]]; }
as_app() { runuser -u "$APP_USER" -- env HOME="$DATA" npm_config_cache="$DATA/.npm" PATH="$PATH" "$@"; }

# Write settings into Behemoth's .env: write_env KEY=VALUE … (values go to
# write-env.js as JSON on stdin — never on a command line).
write_env() {
  local kv
  local -a keys=()
  for kv in "$@"; do
    export "BHM_SET_${kv%%=*}=${kv#*=}"
    keys+=("${kv%%=*}")
  done
  KEYS="${keys[*]}" node -e 'const o = {}; for (const k of process.env.KEYS.split(" ")) o[k] = process.env["BHM_SET_" + k]; process.stdout.write(JSON.stringify(o));' |
    node "$BOOT/server/scripts/write-env.js" "$ENV_FILE" >/dev/null
  for kv in "$@"; do unset "BHM_SET_${kv%%=*}"; done
  chown "$APP_USER:$APP_USER" "$ENV_FILE"; chmod 0600 "$ENV_FILE"
}

# =============================================================================
# 1. Checks
# =============================================================================
printf '%sBehemoth installer%s — huge in capability, light in footprint.\n' "$C_B" "$C_0"
[[ $EUID -eq 0 ]] || die "Run install.sh as root: sudo ./install.sh"
[[ -d "$SOURCE_DIR/server" && -f "$SOURCE_DIR/deploy.sh" ]] || die "Run install.sh from a Behemoth checkout (it needs server/, client/ and deploy.sh next to it)."
[[ -f "$CONF" ]] && die "Behemoth is already installed here ($CONF). Update it with: sudo ./deploy.sh"
[[ -d /run/systemd/system ]] || die "This system doesn't run systemd (a container?). In Docker, use compose.yaml instead — see README.md."
# shellcheck source=/dev/null
. /etc/os-release
case "${ID:-}:${VERSION_ID:-}" in
  ubuntu:22.04 | ubuntu:24.04 | debian:12) ;;
  *) die "Supported: Ubuntu 22.04 / 24.04 and Debian 12 — this is ${PRETTY_NAME:-unknown}." ;;
esac
CODENAME="${VERSION_CODENAME:-}"
ARCH="$(dpkg --print-architecture)"
[[ "$ARCH" == amd64 || "$ARCH" == arm64 ]] || die "Supported CPUs: amd64 and arm64 (this is $ARCH)."
[[ -z "$PUBLIC_IP" ]] && PUBLIC_IP="$(ip -4 route get 1.1.1.1 2>/dev/null | awk '{for (i = 1; i <= NF; i++) if ($i == "src") { print $(i + 1); exit }}')"
ok "${PRETTY_NAME} ($ARCH), systemd — IP ${PUBLIC_IP:-unknown}"
# Port 5055 taken by something ELSE? (Behemoth itself, left running by an
# earlier attempt that failed later on, is fine — a re-run just carries on.)
if ss -ltn 2>/dev/null | grep -qE ':5055\b' && ! systemctl is-active --quiet behemoth 2>/dev/null; then
  die "Port 5055 (Behemoth's) is already in use by another program."
fi

# =============================================================================
# 2. Questions (terminal / unattended — the browser asks them in --gui)
# =============================================================================
if [[ "$MODE" == interactive ]]; then
  c="" # set by ask (printf -v)
  step "A few questions"
  if [[ -z "$DB_MODE" ]]; then
    echo "    Where should Behemoth keep its data (MongoDB)?"
    echo "      1) on this server (installed now, reachable only from this machine)"
    echo "      2) a remote database (MongoDB Atlas / another server — must use TLS)"
    ask c "Choose 1 or 2" 1
    [[ "$c" == 2 ]] && DB_MODE=remote || DB_MODE=local
  fi
  [[ "$DB_MODE" == remote && -z "$DB_URI" ]] && ask_secret DB_URI "Connection string (mongodb+srv://… — hidden)"
  if [[ -z "$TLS_MODE" ]]; then
    echo "    How will you reach Behemoth?"
    echo "      1) a domain, with a free Let's Encrypt certificate (point its DNS here first)"
    echo "      2) this server's IP address only (self-signed certificate — browsers warn)"
    ask c "Choose 1 or 2" 1
    if [[ "$c" == 2 ]]; then SERVER_NAME=_; TLS_MODE=selfsigned; else TLS_MODE=letsencrypt; fi
  fi
  [[ "$TLS_MODE" == letsencrypt && -z "$SERVER_NAME" ]] && ask SERVER_NAME "Domain (e.g. behemoth.example.com)"
  [[ "$TLS_MODE" == letsencrypt && -z "$LE_EMAIL" ]] && ask LE_EMAIL "Email for Let's Encrypt (expiry warnings)"
  [[ "$TLS_MODE" == selfsigned ]] && ask PUBLIC_IP "This server's IP address" "$PUBLIC_IP"
  [[ -z "$ADMIN_USER" ]] && ask ADMIN_USER "First admin's username" admin
  [[ -z "$ADMIN_EMAIL" ]] && ask ADMIN_EMAIL "Their email (optional)"
fi

check_answers() {
  [[ "$DB_MODE" == local || "$DB_MODE" == remote ]] || die "Choose the database: --db local or --db remote."
  [[ "$DB_MODE" == remote && -z "$DB_URI" ]] && die "A remote database needs its URI in the BEHEMOTH_DB_URI environment variable."
  [[ "$TLS_MODE" == letsencrypt || "$TLS_MODE" == selfsigned ]] || die "Choose an address: --domain NAME --email ADDR, or --ip-only."
  if [[ "$TLS_MODE" == letsencrypt ]]; then
    SERVER_NAME="${SERVER_NAME,,}"
    valid_domain "$SERVER_NAME" || die "'$SERVER_NAME' isn't a domain name."
    valid_email "$LE_EMAIL" || die "Let's Encrypt needs a valid email (--email)."
  else
    [[ "$PUBLIC_IP" =~ ^[0-9]{1,3}(\.[0-9]{1,3}){3}$ ]] || die "IP-only installs need this server's IPv4 address (--ip)."
  fi
  if [[ -n "$CF_TEAM$CF_AUD" ]]; then
    [[ "$CF_TEAM" =~ ^[a-z0-9-]+\.cloudflareaccess\.com$ && "$CF_AUD" =~ ^[0-9a-f]{32,128}$ ]] || die "Cloudflare Access needs --cf-team yourteam.cloudflareaccess.com AND --cf-aud <hex AUD tag>."
  fi
  [[ -n "$SSH_ALLOW_FROM" && ! "$SSH_ALLOW_FROM" =~ ^[0-9a-fA-F.:/,]+$ ]] && die "--ssh-allow-from takes addresses / ranges, comma-separated."
  return 0
}
if [[ "$MODE" != gui ]]; then
  check_answers
  valid_user "$ADMIN_USER" || die "The admin username: 3–50 characters, a–z 0–9 . _ - (--admin)."
  [[ -z "$ADMIN_EMAIL" ]] || valid_email "$ADMIN_EMAIL" || die "The admin email doesn't look right."
fi

# =============================================================================
# 3. Packages
# =============================================================================
step "Packages"
need=()
# unattended-upgrades: the Updates app's security updates; bzip2 + unzip: the
# Backups app unpacks restic / rclone with them. (Stock Ubuntu images often
# have them — minimal ones don't; found by the tutorial recording, 2026-12.)
for p in curl ca-certificates gnupg git rsync nginx certbot ufw qrencode openssl unattended-upgrades bzip2 unzip; do
  dpkg -s "$p" >/dev/null 2>&1 || need+=("$p")
done
node_major="$(node -v 2>/dev/null | sed -E 's/^v([0-9]+).*/\1/' || true)"
want_node=0; [[ -z "$node_major" || "$node_major" -lt 24 ]] && want_node=1
want_mongo=0
[[ "$MODE" != gui && "$DB_MODE" == local ]] && ! command -v mongod >/dev/null 2>&1 && want_mongo=1
if [[ ${#need[@]} -eq 0 && $want_node -eq 0 && $want_mongo -eq 0 ]]; then
  ok "Everything needed is already installed"
else
  echo "    To install: ${need[*]:-}$([[ $want_node -eq 1 ]] && echo " nodejs-$NODE_MAJOR (NodeSource)")$([[ $want_mongo -eq 1 ]] && echo " mongodb-org-$MONGO_SERIES (MongoDB)")"
  confirm "Install these now?" || die "Nothing installed — run install.sh again when you're ready."
  export DEBIAN_FRONTEND=noninteractive
  apt-get update -qq
  [[ ${#need[@]} -gt 0 ]] && apt-get install -y -qq "${need[@]}" >/dev/null
  install -d -m 0755 /etc/apt/keyrings
  if [[ $want_node -eq 1 ]]; then
    # NodeSource's signed apt repository (no curl | bash) — key fingerprint
    # checked before apt trusts it.
    key="$(mktemp)"
    curl -fsSL "$NODE_KEY_URL" -o "$key" || die "Couldn't download NodeSource's signing key."
    gpg --show-keys --with-colons "$key" 2>/dev/null | grep -q "^fpr:::::::::${NODE_KEY_FPR}:" ||
      { rm -f "$key"; die "NodeSource's signing key doesn't have the expected fingerprint — refusing to trust it."; }
    gpg --dearmor --yes -o /etc/apt/keyrings/nodesource.gpg <"$key"
    rm -f "$key"
    echo "deb [signed-by=/etc/apt/keyrings/nodesource.gpg] https://deb.nodesource.com/node_${NODE_MAJOR}.x nodistro main" >/etc/apt/sources.list.d/nodesource.list
    apt-get update -qq && apt-get install -y -qq nodejs >/dev/null
  fi
  ok "Installed — Node.js $(node -v)"
fi

install_mongo() {
  command -v mongod >/dev/null 2>&1 && return 0
  # MongoDB's signed apt repository for this release — its key is checked
  # against the pinned fingerprint before apt is allowed to trust it.
  local key; key="$(mktemp)"
  curl -fsSL "$MONGO_KEY_URL" -o "$key" || die "Couldn't download MongoDB's signing key ($MONGO_KEY_URL)."
  gpg --show-keys --with-colons "$key" 2>/dev/null | grep -q "^fpr:::::::::${MONGO_KEY_FPR}:" ||
    { rm -f "$key"; die "MongoDB's signing key doesn't have the expected fingerprint — refusing to trust it."; }
  gpg --dearmor --yes -o "/etc/apt/keyrings/mongodb-server-${MONGO_SERIES}.gpg" <"$key"
  rm -f "$key"
  if [[ "$ID" == ubuntu ]]; then
    echo "deb [arch=amd64,arm64 signed-by=/etc/apt/keyrings/mongodb-server-${MONGO_SERIES}.gpg] https://repo.mongodb.org/apt/ubuntu ${CODENAME}/mongodb-org/${MONGO_SERIES} multiverse"
  else
    echo "deb [signed-by=/etc/apt/keyrings/mongodb-server-${MONGO_SERIES}.gpg] https://repo.mongodb.org/apt/debian ${CODENAME}/mongodb-org/${MONGO_SERIES} main"
  fi >"/etc/apt/sources.list.d/mongodb-org-${MONGO_SERIES}.list"
  apt-get update -qq || die "MongoDB's apt repository didn't answer for ${CODENAME} — check https://www.mongodb.com/docs/manual/installation/"
  DEBIAN_FRONTEND=noninteractive apt-get install -y -qq mongodb-org >/dev/null
}

# =============================================================================
# 4. The behemoth user + a bootstrap build (for the setup page + helpers)
# =============================================================================
step "Behemoth user"
id -u "$APP_USER" >/dev/null 2>&1 || useradd --system --home-dir "$DATA" --shell /usr/sbin/nologin --user-group "$APP_USER"
install -d -o "$APP_USER" -g "$APP_USER" -m 0750 "$DATA"
install -d -m 0755 "$ETC" /opt/behemoth
ok "User $APP_USER, $DATA"
# The Deploy center shows the checkout's git status as the behemoth user.
if [[ -d "$SOURCE_DIR/.git" ]] && ! runuser -u "$APP_USER" -- test -r "$SOURCE_DIR/.git/HEAD"; then
  warn "The behemoth user can't read $SOURCE_DIR (a private home folder?) — deploys still work, but the"
  warn "Deploy center can't show its git status. Tip: keep the checkout in /opt/behemoth-src instead."
fi

step "Preparing (a first build)"
rm -rf "$BOOT"
rsync -a --exclude '.git' --exclude 'node_modules' --exclude 'client/dist' --exclude 'server/.env' --exclude 'server/data' --exclude 'server/logs' "$SOURCE_DIR/" "$BOOT/"
chown -R "$APP_USER:$APP_USER" "$BOOT"
as_app bash -c "cd '$BOOT/server' && npm ci --omit=dev --no-fund --no-audit --loglevel=error" || die "npm ci failed (network?)."
if [[ "$MODE" == gui ]]; then
  as_app bash -c "cd '$BOOT/client' && npm ci --no-fund --no-audit --loglevel=error && npm run build --silent" || die "Building the setup page failed."
fi
ok "Ready"

# Fresh secrets — generated here, written straight into the 0600 .env.
step "Settings"
if [[ ! -s "$ENV_FILE" ]]; then
  write_env "NODE_ENV=production" "BEHEMOTH_SESSION_SECRET=$(openssl rand -hex 64)" "BEHEMOTH_2FA_KEY=$(openssl rand -hex 32)" "BEHEMOTH_PORT=5055"
fi
ok "$ENV_FILE (0600)"
env_get() { grep -E "^$1=" "$ENV_FILE" | tail -n1 | cut -d= -f2- | sed -e 's/[[:space:]]*#.*$//' -e 's/^"//' -e 's/"$//'; }

# =============================================================================
# 2b. --gui: the browser asks the questions
# =============================================================================
SETUP_PID=""
cleanup_setup() {
  [[ -n "$SETUP_PID" ]] && kill "$SETUP_PID" 2>/dev/null || true
  command -v ufw >/dev/null 2>&1 && ufw status 2>/dev/null | grep -q "^Status: active" && ufw delete allow "$SETUP_PORT/tcp" >/dev/null 2>&1 || true
}
if [[ "$MODE" == gui ]]; then
  step "Browser setup"
  install -d -o "$APP_USER" -g "$APP_USER" -m 0700 "$SETUP_DIR"
  rm -f "$SETUP_DIR/answers.json" "$STATUS_FILE"
  TOKEN="$(openssl rand -hex 24)"
  TOKEN="$TOKEN" EXP="$(($(date +%s) * 1000 + 3600000))" node -e '
    const c = require("crypto");
    process.stdout.write(JSON.stringify({ sha256: c.createHash("sha256").update(process.env.TOKEN).digest("hex"), expiresAt: Number(process.env.EXP) }));' >"$SETUP_DIR/token.json"
  openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:prime256v1 -nodes -days 2 -subj "/CN=Behemoth setup" \
    -addext "subjectAltName=IP:${PUBLIC_IP:-127.0.0.1}" -keyout "$SETUP_DIR/key.pem" -out "$SETUP_DIR/cert.pem" 2>/dev/null
  chown "$APP_USER:$APP_USER" "$SETUP_DIR"/{token.json,key.pem,cert.pem}
  chmod 0400 "$SETUP_DIR"/{token.json,key.pem,cert.pem}
  FINGERPRINT="$(openssl x509 -in "$SETUP_DIR/cert.pem" -noout -fingerprint -sha256 | cut -d= -f2)"
  trap cleanup_setup EXIT
  command -v ufw >/dev/null 2>&1 && ufw status 2>/dev/null | grep -q "^Status: active" && ufw allow "$SETUP_PORT/tcp" comment 'Behemoth setup (temporary)' >/dev/null || true
  runuser -u "$APP_USER" -- env BEHEMOTH_SETUP_DIR="$SETUP_DIR" BEHEMOTH_SETUP_PORT="$SETUP_PORT" \
    BEHEMOTH_2FA_KEY="$(env_get BEHEMOTH_2FA_KEY)" BEHEMOTH_CLIENT_DIST="$BOOT/client/dist" \
    node "$BOOT/server/src/setup/setupServer.js" >>"$DATA/setup.log" 2>&1 &
  SETUP_PID=$!
  sleep 1
  kill -0 "$SETUP_PID" 2>/dev/null || die "The setup page didn't start — see $DATA/setup.log"
  shown_ip="${PUBLIC_IP:-SERVER-IP}"
  cat <<EOF

    ${C_B}Open this in your browser:${C_0}   https://${shown_ip}:${SETUP_PORT}
    ${C_B}Setup token:${C_0}                 ${TOKEN}   (works for 60 minutes)

    The browser warns about the certificate (it's a temporary one made just now).
    Check its SHA-256 fingerprint matches before you continue:
      ${C_D}${FINGERPRINT}${C_0}

    Waiting for the setup page… (Ctrl-C to cancel)
EOF
  unset TOKEN
  for _ in $(seq 1 3600); do
    [[ -s "$SETUP_DIR/answers.json" ]] && break
    kill -0 "$SETUP_PID" 2>/dev/null || die "The setup page stopped — see $DATA/setup.log"
    sleep 1
  done
  [[ -s "$SETUP_DIR/answers.json" ]] || die "No answers within an hour — run install.sh --gui again."
  # Read the answers — every value is checked AGAIN here (check_answers),
  # exactly as if it had been typed in the terminal.
  # shellcheck disable=SC2016 # JavaScript (and the shell text it prints) — not shell expansions
  eval "$(FILE="$SETUP_DIR/answers.json" node -e '
    const a = JSON.parse(require("fs").readFileSync(process.env.FILE, "utf8"));
    const out = { DB_MODE: a.database?.mode, DB_URI: a.database?.uri || "", TLS_MODE: a.address?.mode === "ip" ? "selfsigned" : "letsencrypt",
      SERVER_NAME: a.address?.mode === "ip" ? "_" : a.address?.domain, LE_EMAIL: a.address?.email || "", CF_TEAM: a.address?.cfTeam || "", CF_AUD: a.address?.cfAud || "" };
    // Each value as $(printf %s <base64> | base64 -d): nothing in it is ever run.
    for (const [k, v] of Object.entries(out)) console.log(`${k}="$(printf %s ${Buffer.from(String(v ?? "")).toString("base64") || "\"\""} | base64 -d)"`);')"
  check_answers
  ok "Answers received — installing"
fi

# =============================================================================
# 5. Database
# =============================================================================
step "Database"
# A re-run (after a failed deploy) reuses the database it already set up:
# the address saved in the .env still works → nothing to create.
saved_uri="$(env_get BEHEMOTH_MONGODB_URI || true)"
if [[ "$DB_MODE" == local && -n "$saved_uri" ]] && BEHEMOTH_CHECK_URI="$saved_uri" node "$BOOT/server/scripts/check-db.js" >/dev/null 2>&1; then
  DB_URI="$saved_uri"
  ok "Reusing the local database set up by an earlier run"
elif [[ "$DB_MODE" == local ]]; then
  install_mongo
  systemctl enable --quiet --now mongod
  for _ in $(seq 1 30); do mongosh --quiet --eval 'db.runCommand({ ping: 1 }).ok' >/dev/null 2>&1 && break; sleep 1; done
  if grep -qE '^[[:space:]]*authorization:[[:space:]]*enabled' /etc/mongod.conf; then
    die "This server's MongoDB already requires a password — use it as a remote database: BEHEMOTH_DB_URI='mongodb://user:pass@127.0.0.1/behemoth?authSource=…' ./install.sh --db remote"
  fi
  DB_PASS="$(openssl rand -hex 24)"
  js="$(mktemp --suffix=.js)"; chmod 0600 "$js"
  # The password goes in a 0600 temp file, not on mongosh's command line.
  cat >"$js" <<JS
db.getSiblingDB('behemoth').createUser({ user: 'behemoth', pwd: '$DB_PASS', roles: [{ role: 'readWrite', db: 'behemoth' }, { role: 'dbAdmin', db: 'behemoth' }, { role: 'clusterMonitor', db: 'admin' }] });
JS
  mongosh --quiet --file "$js" >/dev/null || { rm -f "$js"; die "Couldn't create the MongoDB user."; }
  rm -f "$js"
  # Password required from now on; still only reachable from this machine.
  if ! grep -qE '^security:' /etc/mongod.conf; then printf '\nsecurity:\n  authorization: enabled\n' >>/etc/mongod.conf; fi
  sed -i -E 's/^([[:space:]]*bindIp:).*/\1 127.0.0.1/' /etc/mongod.conf
  systemctl restart mongod
  DB_URI="mongodb://behemoth:${DB_PASS}@127.0.0.1:27017/behemoth?authSource=behemoth"
  unset DB_PASS
  ok "MongoDB $MONGO_SERIES on 127.0.0.1, password-protected (user behemoth)"
fi
insecure=false; [[ "$ALLOW_INSECURE_DB" == true ]] && insecure=true
for _ in $(seq 1 15); do
  BEHEMOTH_CHECK_URI="$DB_URI" BEHEMOTH_MONGODB_ALLOW_INSECURE="$insecure" node "$BOOT/server/scripts/check-db.js" >/dev/null 2>&1 && break
  sleep 1
done
BEHEMOTH_CHECK_URI="$DB_URI" BEHEMOTH_MONGODB_ALLOW_INSECURE="$insecure" node "$BOOT/server/scripts/check-db.js" || die "Behemoth can't use that database (see above)."
write_env "BEHEMOTH_MONGODB_URI=$DB_URI" "BEHEMOTH_MONGODB_ALLOW_INSECURE=$insecure" "BEHEMOTH_PUBLIC_IP=$PUBLIC_IP"
unset DB_URI

# =============================================================================
# 6. Deploy settings + deploy
# =============================================================================
step "Deploying Behemoth"
{
  echo "# Written by install.sh / deploy.sh — Behemoth's deploy settings."
  printf 'SOURCE_DIR=%q\nBRANCH=%q\nSERVER_NAME=%q\nTLS_MODE=%q\nLE_EMAIL=%q\nCF_TEAM=%q\nCF_AUD=%q\nSSH_ALLOW_FROM=%q\n' \
    "$SOURCE_DIR" "$BRANCH" "$SERVER_NAME" "$TLS_MODE" "$LE_EMAIL" "$CF_TEAM" "$CF_AUD" "$SSH_ALLOW_FROM"
} >"$CONF"
chmod 0644 "$CONF"
# deploy.sh's output goes to the terminal; the setup page shows the steps.
if ! bash "$SOURCE_DIR/deploy.sh" --no-pull; then
  rm -f "$CONF" # so install.sh can be run again after fixing the cause
  die "The deploy failed (see above). Fix the cause and run install.sh again."
fi

# =============================================================================
# 7. The first admin
# =============================================================================
step "First admin"
admin_cmd=(runuser -u "$APP_USER" -- env BEHEMOTH_ENV_FILE="$ENV_FILE" NODE_ENV=production node /opt/behemoth/current/server/scripts/create-admin.js)
if [[ "$MODE" == gui ]]; then
  set +e
  "${admin_cmd[@]}" --setup-file "$SETUP_DIR/answers.json"
  rc=$?
  set -e
  [[ $rc -eq 0 || $rc -eq 3 ]] || die "Couldn't create the admin account."
  shred -u "$SETUP_DIR/answers.json" 2>/dev/null || rm -f "$SETUP_DIR/answers.json"
else
  args=("$ADMIN_USER")
  [[ -n "$ADMIN_EMAIL" ]] && args+=(--email "$ADMIN_EMAIL")
  [[ -n "$ADMIN_NAME" ]] && args+=(--name "$ADMIN_NAME")
  "${admin_cmd[@]}" "${args[@]}" || die "Couldn't create the admin account."
fi

rm -rf "$BOOT"
URL="https://$([[ "$SERVER_NAME" == _ ]] && echo "$PUBLIC_IP" || echo "$SERVER_NAME")"
status_done "$URL"
trap - ERR
if [[ "$MODE" == gui ]]; then sleep 8; cleanup_setup; SETUP_PID=""; fi

cat <<EOF

${C_G}${C_B}Behemoth is installed.${C_0}  →  ${URL}

  Sign in as your admin$([[ "$MODE" == gui ]] && echo " (password + 2FA code)" || echo " with the temporary password above, then set up 2FA")
  Update later:      sudo ${SOURCE_DIR}/deploy.sh     (or the Deploy center)
  Roll back:         sudo /opt/behemoth/current/deploy.sh --rollback
  Logs:              journalctl -u behemoth -f
  Settings:          ${ENV_FILE}   (edit them in the Environment Manager)
EOF
