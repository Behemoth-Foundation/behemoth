#!/usr/bin/env bash
# =============================================================================
# behemoth.sh — Behemoth's local development menu (macOS / Linux)
# =============================================================================
# Huge in capability, light in footprint.
#
# Usage (from anywhere):
#     ./behemoth.sh                 the menu
#     ./behemoth.sh start           = menu 1 (full app)      ./behemoth.sh api    = 2
#     ./behemoth.sh admin <name>    = menu 3 (create admin)  ./behemoth.sh reset  = 4
#     ./behemoth.sh docker          = menu 5 (Docker stack)  ./behemoth.sh check  = 6
#     ./behemoth.sh stop            = menu 7 (stop all)
#
# Menu:
#   1) Run the full app          its own MongoDB + the API (nodemon, port 5055)
#                                + the GUI (Vite, port 5174), opens the browser
#   2) Run the API only          its own MongoDB + the API (API work, tests)
#   3) Create an admin account   prints a temporary password; at the first
#                                sign-in: scan the 2FA QR code, choose a password
#   4) Reset the dev database    deletes EVERYTHING in the dev database
#                                (accounts, sites, SOC data…) — asks first
#   5) Run with Docker           the real container stack (compose.yaml:
#                                MongoDB + Behemoth + Caddy → https://localhost);
#                                menu 8 / 9's switches apply to it too
#                                (.dev/compose.dev.yaml, generated)
#   6) Check before committing   scrub check + server syntax + client build +
#                                npm audit + shellcheck
#   7) Stop everything           GUI, API, the dev MongoDB, the Docker stack
#   8) 2FA at sign-in on / off   DEV_SKIP_SECURITY_PROMPTS (local only — the
#                                server refuses it in production)
#   9) Sign-in page on / off     DEV_SKIP_LOGIN (local only: you're signed in
#                                as the first admin straight away; refused
#                                in production)
#   0) Exit
#
# The DEV DATABASE is Behemoth's own, separate from anything else on this Mac:
#   - Homebrew / system `mongod` installed → a private mongod on
#     127.0.0.1:27018 with its data in .dev/mongo (git-ignored);
#   - else Docker → a container "behemoth-dev-mongo" on 127.0.0.1:27018
#     (data in a Docker volume).
# It never uses port 27017, so another project's MongoDB is never touched.
#
# The first run makes server/.env from server/.env.example with dev values
# and FRESH secrets (an existing server/.env is kept — only checked).
#
# While the app runs, press Ctrl+C to stop it and return to the menu. Each
# process' output is prefixed: [api] / [web].
#
# Written for the macOS default Bash 3.2 (no associative arrays, no ${x,,}).
# Secrets are never printed.
# =============================================================================

set -o pipefail

# --- Paths --------------------------------------------------------------------
ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SERVER_DIR="$ROOT_DIR/server"
CLIENT_DIR="$ROOT_DIR/client"
ENV_FILE="$SERVER_DIR/.env"
DEV_DIR="$ROOT_DIR/.dev"
MONGO_DATA="$DEV_DIR/mongo"
MONGO_LOG="$DEV_DIR/mongod.log"
MONGO_PIDFILE="$DEV_DIR/mongod.pid"

# --- Constants ----------------------------------------------------------------
MONGO_PORT=27018                       # NOT 27017 — stays clear of other projects
MONGO_IMAGE="mongo:9.0.4"              # Docker fallback (same as compose.yaml)
MONGO_CONTAINER="behemoth-dev-mongo"
DEV_DB_URI="mongodb://127.0.0.1:${MONGO_PORT}/behemoth_dev"
API_PORT_DEFAULT=5055                  # BEHEMOTH_PORT
WEB_PORT=5174                          # client/vite.config.js (strictPort)

API_PID=""
WEB_PID=""
STOP_REQUESTED=0

# --- Colours (off when output isn't a terminal) ----------------------------------
if [ -t 1 ]; then
  C_RESET=$'\033[0m'; C_BOLD=$'\033[1m'; C_DIM=$'\033[2m'
  C_RED=$'\033[31m'; C_GREEN=$'\033[32m'; C_YELLOW=$'\033[33m'
  C_BLUE=$'\033[34m'; C_MAGENTA=$'\033[35m'; C_CYAN=$'\033[36m'
else
  C_RESET=""; C_BOLD=""; C_DIM=""; C_RED=""; C_GREEN=""; C_YELLOW=""
  C_BLUE=""; C_MAGENTA=""; C_CYAN=""
fi

info()    { printf '%s\n' "${C_BLUE}ℹ${C_RESET}  $*"; }
ok()      { printf '%s\n' "${C_GREEN}✔${C_RESET}  $*"; }
warn()    { printf '%s\n' "${C_YELLOW}⚠${C_RESET}  $*"; }
err()     { printf '%s\n' "${C_RED}✖${C_RESET}  $*" >&2; }
heading() { printf '\n%s\n' "${C_BOLD}${C_CYAN}== $* ==${C_RESET}"; }

# Only pause in the interactive menu (not for "./behemoth.sh check" etc.).
INTERACTIVE=1
pause() { [ "$INTERACTIVE" -eq 1 ] && { printf '\n'; read -r -p "Press Enter to return to the menu..." _; }; return 0; }

# =============================================================================
# Helpers
# =============================================================================

# One value from server/.env ("KEY=value  # comment" → value, quotes removed).
env_value() {
  local line value
  [ -f "$ENV_FILE" ] || return 0
  line="$(grep -E "^[[:space:]]*$1=" "$ENV_FILE" 2>/dev/null | tail -n1)"
  value="${line#*=}"
  value="${value%%[[:space:]]#*}"
  value="$(printf '%s' "$value" | sed -e 's/^[[:space:]]*//' -e 's/[[:space:]]*$//')"
  value="${value#\"}"; value="${value%\"}"; value="${value#\'}"; value="${value%\'}"
  printf '%s' "$value"
}

# Set settings in server/.env: set_env KEY=VALUE … (values go to
# server/scripts/write-env.js as JSON on stdin — never on a command line).
set_env() {
  local kv keys=""
  for kv in "$@"; do
    export "BHM_SET_${kv%%=*}=${kv#*=}"
    keys="$keys ${kv%%=*}"
  done
  KEYS="$keys" node -e 'const o = {}; for (const k of process.env.KEYS.trim().split(" ")) o[k] = process.env["BHM_SET_" + k]; process.stdout.write(JSON.stringify(o));' |
    node "$SERVER_DIR/scripts/write-env.js" "$ENV_FILE" >/dev/null || return 1
  for kv in "$@"; do unset "BHM_SET_${kv%%=*}"; done
}

# Node.js present and new enough (server/package.json "engines")?
check_node() {
  if ! command -v node >/dev/null 2>&1; then
    err "Node.js isn't installed — https://nodejs.org (or: brew install node)."
    return 1
  fi
  local want have
  want="$(node -e 'process.stdout.write((require(process.argv[1]).engines?.node || "").replace(/[^0-9.]/g, ""))' "$SERVER_DIR/package.json")"
  have="$(node -p 'process.versions.node')"
  if [ -n "$want" ] && ! node -e 'const [a, b] = process.argv.slice(1).map((v) => v.split(".").map(Number)); for (let i = 0; i < 3; i++) { if ((a[i] || 0) > (b[i] || 0)) process.exit(0); if ((a[i] || 0) < (b[i] || 0)) process.exit(1); } process.exit(0);' "$have" "$want"; then
    err "Node.js $have is too old — Behemoth needs $want or newer."
    return 1
  fi
  ok "Node.js $have"
}

# npm packages installed (and in step with the lockfile)?
ensure_deps() {
  local dir="$1" name="$2"
  if [ ! -d "$dir/node_modules" ] || [ "$dir/package-lock.json" -nt "$dir/node_modules/.package-lock.json" ]; then
    info "Installing $name packages (npm ci)…"
    (cd "$dir" && npm ci --no-fund --no-audit --loglevel=error) || { err "npm ci failed in $name/"; return 1; }
    ok "$name packages installed"
  fi
}

# server/.env exists (made with dev values + fresh secrets the first time).
ensure_env() {
  if [ -f "$ENV_FILE" ]; then
    # Kept as it is — just point out settings that don't fit this menu.
    local uri port
    uri="$(env_value BEHEMOTH_MONGODB_URI)"
    port="$(env_value BEHEMOTH_PORT)"
    if [ "$uri" != "$DEV_DB_URI" ]; then
      warn "server/.env uses another database (BEHEMOTH_MONGODB_URI) — not the dev one this menu starts."
      warn "To use the dev database: menu 4 (reset) offers to point it back, or set BEHEMOTH_MONGODB_URI=$DEV_DB_URI"
    fi
    [ -n "$port" ] && [ "$port" != "$API_PORT_DEFAULT" ] && warn "BEHEMOTH_PORT is $port — the GUI's dev proxy expects $API_PORT_DEFAULT (set BEHEMOTH_API_URL for Vite, or change it back)."
    return 0
  fi
  info "Making server/.env (dev settings, fresh secrets)…"
  set_env "NODE_ENV=development" "BEHEMOTH_PORT=$API_PORT_DEFAULT" "BEHEMOTH_ORIGIN=http://localhost:$WEB_PORT" \
    "SERVE_CLIENT=false" "BEHEMOTH_MONGODB_URI=$DEV_DB_URI" "BEHEMOTH_RESTART_MODE=watch" "VULN_SCAN_EVERY_HOURS=0" \
    "BEHEMOTH_SESSION_SECRET=$(openssl rand -hex 64)" "BEHEMOTH_2FA_KEY=$(openssl rand -hex 32)" || { err "Couldn't write server/.env"; return 1; }
  chmod 600 "$ENV_FILE"
  ok "server/.env made (0600) — edit it any time, or in Behemoth's Environment Manager"
}

port_pids() { lsof -nP -iTCP:"$1" -sTCP:LISTEN -t 2>/dev/null; }

# =============================================================================
# The dev MongoDB (own mongod on 27018, or a Docker container)
# =============================================================================
mongo_is_up() {
  if command -v mongosh >/dev/null 2>&1; then
    mongosh "mongodb://127.0.0.1:${MONGO_PORT}/?serverSelectionTimeoutMS=1500" --quiet --norc --eval 'db.runCommand({ ping: 1 }).ok' >/dev/null 2>&1
  else
    # No mongosh (Docker route): is something answering on the port?
    nc -z 127.0.0.1 "$MONGO_PORT" >/dev/null 2>&1
  fi
}

start_mongo() {
  if mongo_is_up; then
    ok "Dev MongoDB is already running (127.0.0.1:$MONGO_PORT)"
    return 0
  fi
  if [ -n "$(port_pids "$MONGO_PORT")" ]; then
    err "Port $MONGO_PORT is used by something that isn't answering as MongoDB."
    return 1
  fi
  mkdir -p "$DEV_DIR"
  if command -v mongod >/dev/null 2>&1; then
    mkdir -p "$MONGO_DATA"
    info "Starting the dev MongoDB ($(mongod --version 2>/dev/null | head -n1 | sed 's/^db version //')) on 127.0.0.1:$MONGO_PORT…"
    # In the background, its own data folder + log; bound to this machine only.
    nohup mongod --dbpath "$MONGO_DATA" --port "$MONGO_PORT" --bind_ip 127.0.0.1 --logpath "$MONGO_LOG" --logappend >/dev/null 2>&1 &
    echo $! >"$MONGO_PIDFILE"
  elif command -v docker >/dev/null 2>&1 && docker info >/dev/null 2>&1; then
    info "Starting the dev MongoDB in Docker ($MONGO_IMAGE) on 127.0.0.1:$MONGO_PORT…"
    if docker ps -a --format '{{.Names}}' | grep -x "$MONGO_CONTAINER" >/dev/null; then
      docker start "$MONGO_CONTAINER" >/dev/null || return 1
    else
      docker run -d --name "$MONGO_CONTAINER" -p "127.0.0.1:${MONGO_PORT}:27017" -v behemoth-dev-mongo:/data/db "$MONGO_IMAGE" >/dev/null || return 1
    fi
  else
    err "No MongoDB: install it (brew tap mongodb/brew && brew install mongodb-community) or start Docker Desktop."
    return 1
  fi
  local i=0
  while [ $i -lt 30 ]; do
    if mongo_is_up; then
      ok "Dev MongoDB is up (127.0.0.1:$MONGO_PORT)"
      return 0
    fi
    sleep 1
    i=$((i + 1))
  done
  err "The dev MongoDB didn't start within 30 s — see $MONGO_LOG"
  return 1
}

stop_mongo() {
  local stopped=0
  if [ -f "$MONGO_PIDFILE" ] && kill -0 "$(cat "$MONGO_PIDFILE")" 2>/dev/null; then
    # Clean shutdown (flushes data) rather than a plain kill.
    if command -v mongosh >/dev/null 2>&1; then
      mongosh "mongodb://127.0.0.1:${MONGO_PORT}/admin" --quiet --norc --eval 'db.shutdownServer()' >/dev/null 2>&1
    else
      kill -TERM "$(cat "$MONGO_PIDFILE")" 2>/dev/null
    fi
    stopped=1
  fi
  rm -f "$MONGO_PIDFILE"
  if command -v docker >/dev/null 2>&1 && docker ps --format '{{.Names}}' 2>/dev/null | grep -x "$MONGO_CONTAINER" >/dev/null; then
    docker stop "$MONGO_CONTAINER" >/dev/null && stopped=1
  fi
  if [ $stopped -eq 1 ]; then ok "Dev MongoDB stopped"; else info "The dev MongoDB wasn't running"; fi
}

# =============================================================================
# Process management (same approach as other project menus)
# =============================================================================

# SIGTERM a process and all its descendants (npm → nodemon → node).
kill_tree() {
  local pid="$1" child
  [ -n "$pid" ] || return 0
  for child in $(pgrep -P "$pid" 2>/dev/null); do
    kill_tree "$child"
  done
  kill -TERM "$pid" 2>/dev/null
}

any_alive() {
  local p
  for p in "$@"; do
    [ -n "$p" ] && kill -0 "$p" 2>/dev/null && return 0
  done
  return 1
}

stop_processes() {
  if any_alive "$API_PID" "$WEB_PID"; then
    info "Stopping the app…"
    kill_tree "$WEB_PID"
    kill_tree "$API_PID"
    local i=0
    while any_alive "$API_PID" "$WEB_PID" && [ $i -lt 24 ]; do
      sleep 0.5
      i=$((i + 1))
    done
    if any_alive "$API_PID" "$WEB_PID"; then
      warn "Forcing what's left to stop"
      for p in $API_PID $WEB_PID; do
        pkill -KILL -P "$p" 2>/dev/null
        kill -KILL "$p" 2>/dev/null
      done
    fi
    ok "App stopped"
  fi
  wait 2>/dev/null
  API_PID=""
  WEB_PID=""
}

# "[api] …" / "[web] …" in colour.
prefix_output() {
  local tag="$1" colour="$2" line
  trap '' INT # keep reading until the app has shut down cleanly
  while IFS= read -r line; do
    printf '%s %s\n' "${colour}[${tag}]${C_RESET}" "$line"
  done
}

wait_for_api() {
  local port="$1" i=0
  while [ $i -lt 60 ]; do
    if curl -fsS --max-time 1 "http://127.0.0.1:${port}/api/health" 2>/dev/null | grep '"ok"' >/dev/null; then
      ok "API is healthy"
      return 0
    fi
    kill -0 "$API_PID" 2>/dev/null || return 1
    sleep 0.5
    i=$((i + 1))
  done
  return 1
}

wait_for_web() {
  local i=0
  while [ $i -lt 60 ]; do
    curl -fsS --max-time 1 -o /dev/null "http://localhost:${WEB_PORT}/" 2>/dev/null && { ok "GUI is up"; return 0; }
    kill -0 "$WEB_PID" 2>/dev/null || return 1
    sleep 0.5
    i=$((i + 1))
  done
  return 1
}

# Are there any accounts yet? (prints the count; "?" if it can't tell)
account_count() {
  (cd "$SERVER_DIR" && node -e '
    const { MongoClient } = require("mongodb");
    (async () => { const c = new MongoClient(process.argv[1], { serverSelectionTimeoutMS: 3000 }); try { await c.connect(); process.stdout.write(String(await c.db().collection("consoleUsers").countDocuments())); } catch { process.stdout.write("?"); } finally { await c.close().catch(() => {}); } })();' "$(env_value BEHEMOTH_MONGODB_URI)" 2>/dev/null)
}

# =============================================================================
# Menu actions
# =============================================================================

# Start the app. $1 = full (API + GUI) | api
run_stack() {
  local what="${1:-full}" port
  heading "Starting Behemoth — $([ "$what" = full ] && echo "full app (API + GUI)" || echo "API only")"
  check_node || return 1
  ensure_deps "$SERVER_DIR" server || return 1
  ensure_env || return 1
  [ "$what" = full ] && { ensure_deps "$CLIENT_DIR" client || return 1; }

  port="$(env_value BEHEMOTH_PORT)"; port="${port:-$API_PORT_DEFAULT}"
  if [ -n "$(port_pids "$port")" ]; then
    err "Port $port is already in use (PID $(port_pids "$port" | tr '\n' ' ')) — menu 7 stops a Behemoth left running."
    return 1
  fi
  if [ "$what" = full ] && [ -n "$(port_pids "$WEB_PORT")" ]; then
    err "Port $WEB_PORT (GUI) is already in use (PID $(port_pids "$WEB_PORT" | tr '\n' ' '))."
    return 1
  fi

  if [ "$(env_value BEHEMOTH_MONGODB_URI)" = "$DEV_DB_URI" ]; then
    start_mongo || return 1
  else
    info "Using the database set in server/.env (not starting the dev MongoDB)"
  fi

  local accounts
  accounts="$(account_count)"
  [ "$accounts" = "0" ] && warn "No accounts yet — create one with menu 3 (works while the app runs)."
  [ "$(env_value DEV_SKIP_SECURITY_PROMPTS)" = "true" ] && warn "2FA at sign-in is OFF (menu 8 turns it back on)."

  STOP_REQUESTED=0
  trap 'STOP_REQUESTED=1' INT TERM

  info "Starting the API (nodemon) on port $port…"
  (cd "$SERVER_DIR" && exec npm run dev 2>&1) > >(prefix_output api "$C_MAGENTA") &
  API_PID=$!
  if [ "$what" = full ]; then
    info "Starting the GUI (Vite) on port $WEB_PORT…"
    (cd "$CLIENT_DIR" && BEHEMOTH_API_URL="http://127.0.0.1:$port" exec npm run dev 2>&1) > >(prefix_output web "$C_GREEN") &
    WEB_PID=$!
  fi

  if wait_for_api "$port"; then
    if [ -n "$WEB_PID" ] && ! wait_for_web; then
      err "The GUI didn't start — see the [web] lines above."
      STOP_REQUESTED=1
    fi
  else
    err "The API didn't become healthy — see the [api] lines above."
    STOP_REQUESTED=1
  fi

  if [ "$STOP_REQUESTED" -eq 0 ]; then
    printf '\n'
    ok "${C_BOLD}API:${C_RESET} http://127.0.0.1:${port}/api/health"
    if [ -n "$WEB_PID" ]; then
      ok "${C_BOLD}Behemoth:${C_RESET} http://localhost:${WEB_PORT}"
      if [ "${OPEN_BROWSER:-1}" != "0" ] && command -v open >/dev/null 2>&1; then open "http://localhost:${WEB_PORT}" >/dev/null 2>&1 || true; fi
    fi
    printf '\n%s\n\n' "${C_DIM}Press Ctrl+C to stop and return to the menu.${C_RESET}"
  fi

  while [ "$STOP_REQUESTED" -eq 0 ] && kill -0 "$API_PID" 2>/dev/null; do sleep 1; done
  printf '\n'
  [ "$STOP_REQUESTED" -eq 0 ] && warn "The API stopped on its own."
  stop_processes
  trap - INT TERM

  if [ "$(env_value BEHEMOTH_MONGODB_URI)" = "$DEV_DB_URI" ] && [ "$INTERACTIVE" -eq 1 ]; then
    local answer
    read -r -p "Stop the dev MongoDB as well? [Y/n] " answer
    case "$answer" in n | N | no | NO) info "Dev MongoDB left running." ;; *) stop_mongo ;; esac
  fi
  return 0
}

# Create an admin account (temporary password → 2FA + own password at sign-in).
create_admin() {
  heading "Create an admin account"
  check_node || return 1
  ensure_deps "$SERVER_DIR" server || return 1
  ensure_env || return 1
  if [ "$(env_value BEHEMOTH_MONGODB_URI)" = "$DEV_DB_URI" ]; then start_mongo || return 1; fi
  local name="$1" email=""
  if [ -z "$name" ]; then
    read -r -p "Username (3–50 characters, a–z 0–9 . _ -): " name
    read -r -p "Email (optional): " email
  fi
  [ -n "$name" ] || { err "No username given."; return 1; }
  if [ -n "$email" ]; then
    (cd "$SERVER_DIR" && node scripts/create-admin.js "$name" --email "$email") 2>&1 | grep -v ' INFO '
  else
    (cd "$SERVER_DIR" && node scripts/create-admin.js "$name") 2>&1 | grep -v ' INFO '
  fi
  [ "${PIPESTATUS[0]}" -eq 0 ] && info "Sign in at http://localhost:$WEB_PORT (menu 1) — it asks you to set up 2FA, then your own password."
}

# Wipe the dev database (asks first).
reset_db() {
  heading "Reset the dev database"
  ensure_env || return 1
  local uri
  uri="$(env_value BEHEMOTH_MONGODB_URI)"
  if [ "$uri" != "$DEV_DB_URI" ]; then
    warn "server/.env points at another database — this menu only ever wipes the DEV one ($DEV_DB_URI)."
    local a
    read -r -p "Point server/.env at the dev database first? [y/N] " a
    case "$a" in
      y | Y | yes | YES) set_env "BEHEMOTH_MONGODB_URI=$DEV_DB_URI" && ok "server/.env now uses the dev database" ;;
      *) info "Nothing changed."; return 0 ;;
    esac
  fi
  if [ -n "$API_PID" ] || [ -n "$(port_pids "$(env_value BEHEMOTH_PORT)")" ]; then
    warn "Behemoth is running — stop it first (Ctrl+C, or menu 7)."
    return 1
  fi
  local answer
  read -r -p "Delete EVERYTHING in the dev database (accounts, sites, security data)? Type RESET: " answer
  [ "$answer" = "RESET" ] || { info "Nothing deleted."; return 0; }
  start_mongo || return 1
  (cd "$SERVER_DIR" && node -e '
    const { MongoClient } = require("mongodb");
    (async () => { const c = await MongoClient.connect(process.argv[1]); await c.db().dropDatabase(); await c.close(); })().catch((e) => { console.error(e.message); process.exit(1); });' "$DEV_DB_URI") &&
    ok "Dev database wiped — create an admin again with menu 3."
  # Behemoth's local data (env backups, uploads, trash) — not the audit log.
  rm -rf "$SERVER_DIR/data/env-backups" "$SERVER_DIR/data/backgrounds" "$SERVER_DIR/data/trash" 2>/dev/null
}

# After menu 8 / 9: a running Docker stack only picks the change up on menu 5.
docker_hint() {
  if command -v docker >/dev/null 2>&1 && docker info >/dev/null 2>&1 && [ -n "$(cd "$ROOT_DIR" && docker compose ps -q 2>/dev/null)" ]; then
    info "The Docker stack is running — Run with Docker again (menu 5) to apply this to it."
  fi
}

# The real container stack (compose.yaml + the dev switches, see below).
run_docker() {
  heading "Run with Docker (compose.yaml)"
  if ! command -v docker >/dev/null 2>&1 || ! docker info >/dev/null 2>&1; then
    err "Docker isn't running — start Docker Desktop first."
    return 1
  fi
  if [ ! -f "$ROOT_DIR/.env" ]; then
    info "Making .env for Docker (a fresh MongoDB password, domain localhost)…"
    printf 'MONGO_PASSWORD=%s\nBEHEMOTH_DOMAIN=localhost\n' "$(openssl rand -hex 24)" >"$ROOT_DIR/.env"
    chmod 600 "$ROOT_DIR/.env"
  fi
  # The dev switches (menu 8 / 9, kept in server/.env) apply to the container
  # too: a generated override, .dev/compose.dev.yaml (git-ignored), used only
  # while one of them is on. Behemoth refuses both when NODE_ENV=production,
  # so the override also sets NODE_ENV=development.
  local skip2fa skiplogin override="$DEV_DIR/compose.dev.yaml"
  local files=(-f "$ROOT_DIR/compose.yaml")
  skip2fa="$(env_value DEV_SKIP_SECURITY_PROMPTS)"
  skiplogin="$(env_value DEV_SKIP_LOGIN)"
  if [ "$skip2fa" = "true" ] || [ "$skiplogin" = "true" ]; then
    mkdir -p "$DEV_DIR"
    cat >"$override" <<YAML
# GENERATED by behemoth.sh (menu 5) from the menu 8 / 9 switches — LOCAL TESTING ONLY.
services:
  behemoth:
    environment:
      NODE_ENV: development
      DEV_SKIP_SECURITY_PROMPTS: "$([ "$skip2fa" = "true" ] || [ "$skiplogin" = "true" ] && echo true || echo false)"
      DEV_SKIP_LOGIN: "$([ "$skiplogin" = "true" ] && echo true || echo false)"
YAML
    files+=(-f "$override")
    [ "$skiplogin" = "true" ] && warn "Sign-in page OFF in the container too (menu 9) — you're the first admin straight away."
    [ "$skip2fa" = "true" ] && [ "$skiplogin" != "true" ] && warn "2FA OFF in the container too (menu 8)."
  else
    rm -f "$override"
  fi
  (cd "$ROOT_DIR" && docker compose "${files[@]}" up -d --build) || return 1
  local i=0 state=""
  while [ $i -lt 60 ]; do
    state="$(docker inspect -f '{{.State.Health.Status}}' behemoth-behemoth-1 2>/dev/null)"
    [ "$state" = healthy ] && break
    sleep 2
    i=$((i + 1))
  done
  [ "$state" = healthy ] || { err "Behemoth didn't become healthy — docker compose logs behemoth"; return 1; }
  ok "Running: ${C_BOLD}https://localhost${C_RESET} (the browser warns once about Caddy's local certificate)"
  local a=n
  # No sign-in page → no account needed (an admin "dev" is made on first visit).
  [ "$skiplogin" = "true" ] || read -r -p "Create an admin account in it now? [Y/n] " a
  case "$a" in
    n | N | no | NO) ;;
    *)
      local name
      read -r -p "Username: " name
      [ -n "$name" ] && (cd "$ROOT_DIR" && docker compose exec -T behemoth node server/scripts/create-admin.js "$name" 2>&1 | grep -v ' INFO ')
      ;;
  esac
  info "Stop it with menu 7 (or: docker compose down — add -v to delete its data)."
  if command -v open >/dev/null 2>&1; then open "https://localhost" >/dev/null 2>&1 || true; fi
}

# Everything worth running before a commit.
run_checks() {
  heading "Check before committing"
  local failed=0 f
  bash "$ROOT_DIR/scripts/check-clean.sh" || failed=1
  info "Server syntax…"
  local bad=0
  for f in $(cd "$ROOT_DIR" && find server/src server/scripts files-helper ops-helper docker-helper agent packages scripts -name '*.js' -not -path '*/node_modules/*'); do
    node --check "$ROOT_DIR/$f" 2>/dev/null || { err "syntax error: $f"; bad=1; }
  done
  if [ $bad -eq 0 ]; then ok "Server, agent + package code parses"; else failed=1; fi
  info "Go agent (agent-go: gofmt, vet for Linux + macOS, parity tests vs the JavaScript side)…"
  if command -v go >/dev/null 2>&1; then
    local gofmt_out
    gofmt_out="$(cd "$ROOT_DIR/agent-go" && gofmt -l .)"
    if [ -n "$gofmt_out" ]; then err "Not gofmt'd: $gofmt_out (cd agent-go && gofmt -w .)"; failed=1
    elif (cd "$ROOT_DIR/agent-go" && GOOS=linux go vet ./... && GOOS=darwin go vet ./... && go test -count=1 ./...) >/dev/null 2>&1; then ok "Go agent: formatted, vetted, parity tests pass"
    else err "Go agent checks failed (cd agent-go && go vet ./... && go test ./...)"; failed=1; fi
  else
    warn "Go isn't installed — Go agent checks skipped (brew install go)"
  fi
  info "App package tests (packages/agent-node)…"
  if (cd "$ROOT_DIR/packages/agent-node" && node --test test/ >/dev/null 2>&1); then ok "@behemoth/agent-node tests pass"; else err "Package tests failed (cd packages/agent-node && npm test)"; failed=1; fi
  # Custom-app tools (Phase 19): bhm new / keygen / pack — packages must pass the server's own checks.
  if (cd "$ROOT_DIR/packages/bhm-tools" && node --test test/ >/dev/null 2>&1); then ok "@behemoth/bhm-tools tests pass"; else err "Package tests failed (cd packages/bhm-tools && npm test)"; failed=1; fi
  # The signed agent release (agent self-updates) must match the agent folder
  # — a warning only: it's re-signed when a release is cut.
  if [ -f "$ROOT_DIR/agent/release.json" ] && ! node "$ROOT_DIR/scripts/sign-agent.js" verify >/dev/null 2>&1; then
    warn "agent/release.json no longer matches agent/ — sign it again before a release (node scripts/sign-agent.js sign --key …)"
  fi
  info "Server tests (server/test — a throwaway MongoDB on :27099)…"
  local srv_rc=0
  (cd "$ROOT_DIR/server" && test/run.sh >/dev/null 2>&1) || srv_rc=$?
  if [ "$srv_rc" -eq 0 ]; then ok "Server tests pass"
  elif [ "$srv_rc" -eq 2 ]; then warn "Server tests skipped — mongod isn't installed (brew install mongodb-community, or set TEST_MONGODB_URI)"
  else err "Server tests failed (cd server && npm test)"; failed=1; fi
  info "Client build…"
  ensure_deps "$CLIENT_DIR" client || failed=1
  if (cd "$CLIENT_DIR" && npm run build --silent >/dev/null 2>&1); then ok "Client builds"; else err "Client build failed (cd client && npm run build)"; failed=1; fi
  info "npm audit (server, production packages)…"
  if (cd "$SERVER_DIR" && npm audit --omit=dev --audit-level=high >/dev/null 2>&1); then ok "No high / critical advisories"; else err "npm audit found problems (cd server && npm audit)"; failed=1; fi
  if command -v shellcheck >/dev/null 2>&1; then
    if shellcheck -S warning "$ROOT_DIR/install.sh" "$ROOT_DIR/deploy.sh" "$ROOT_DIR/behemoth.sh" "$ROOT_DIR/scripts/check-clean.sh" "$ROOT_DIR/scripts/release.sh" "$ROOT_DIR/agent/install.sh" "$ROOT_DIR/agent-go/install.sh" "$ROOT_DIR/scripts/build-agent-go.sh"; then ok "Shell scripts pass shellcheck"; else failed=1; fi
  else
    warn "shellcheck isn't installed (brew install shellcheck) — skipped"
  fi
  if [ $failed -eq 0 ]; then ok "${C_BOLD}All checks passed${C_RESET}"; else err "Some checks failed (see above)"; fi
  return $failed
}

# Everything this menu can start.
stop_all() {
  heading "Stop everything"
  stop_processes
  local p port
  port="$(env_value BEHEMOTH_PORT)"; port="${port:-$API_PORT_DEFAULT}"
  for p in "$port" "$WEB_PORT"; do
    if [ -n "$(port_pids "$p")" ]; then
      # Only processes started from THIS folder (never someone else's server).
      for pid in $(port_pids "$p"); do
        # Its working folder (no "| grep -q": with pipefail an early grep exit
        # makes lsof fail and the test lie).
        local cwd cmd
        cwd="$(lsof -a -p "$pid" -d cwd -Fn 2>/dev/null | sed -n 's/^n//p')"
        cmd="$(ps -o command= -p "$pid" 2>/dev/null)"
        if [[ "$cmd" == *node* && "$cwd" == "$ROOT_DIR"* ]]; then
          kill_tree "$pid"
          ok "Stopped the process on port $p (PID $pid)"
        else
          warn "Port $p is used by something outside Behemoth (PID $pid) — left alone."
        fi
      done
    fi
  done
  stop_mongo
  if command -v docker >/dev/null 2>&1 && docker info >/dev/null 2>&1 && [ -n "$(cd "$ROOT_DIR" && docker compose ps -q 2>/dev/null)" ]; then
    (cd "$ROOT_DIR" && docker compose stop >/dev/null 2>&1) && ok "Docker stack stopped (data kept)"
  fi
}

# Turn the 2FA prompts at sign-in on / off (development only).
toggle_2fa() {
  heading "2FA at sign-in (development)"
  ensure_env || return 1
  if [ "$(env_value DEV_SKIP_SECURITY_PROMPTS)" = "true" ]; then
    set_env "DEV_SKIP_SECURITY_PROMPTS=false" && ok "2FA is ON again (sign-in and risky actions ask for a code)."
    docker_hint
  else
    set_env "DEV_SKIP_SECURITY_PROMPTS=true" && warn "2FA is OFF for local testing — no codes at sign-in or for risky actions. (Refused in production.)"
    docker_hint
  fi
  info "A running API restarts by itself (nodemon) and picks it up."
}

# Skip the sign-in page entirely (development only).
toggle_login() {
  heading "Sign-in page (development)"
  ensure_env || return 1
  if [ "$(env_value DEV_SKIP_LOGIN)" = "true" ]; then
    set_env "DEV_SKIP_LOGIN=false" && ok "The sign-in page is back."
    docker_hint
  else
    set_env "DEV_SKIP_LOGIN=true" && warn "No sign-in for local testing — you're the first admin straight away (DEV_LOGIN_AS picks someone else). Also skips 2FA prompts. (Refused in production.)"
    docker_hint
  fi
  info "A running API restarts by itself (nodemon) and picks it up."
}

# =============================================================================
# Menu
# =============================================================================
show_menu() {
  local twofa login db
  twofa="$([ "$(env_value DEV_SKIP_SECURITY_PROMPTS)" = "true" ] && echo "${C_YELLOW}off${C_RESET}" || echo "on")"
  login="$([ "$(env_value DEV_SKIP_LOGIN)" = "true" ] && echo "${C_YELLOW}skipped${C_RESET}" || echo "on")"
  db="$(mongo_is_up && echo "${C_GREEN}running${C_RESET}" || echo "stopped")"
  printf '\n%s\n' "${C_BOLD}${C_CYAN}Behemoth${C_RESET} ${C_DIM}— huge in capability, light in footprint${C_RESET}"
  printf '%s\n' "${C_DIM}dev MongoDB: ${C_RESET}$db${C_DIM} · 2FA at sign-in: ${C_RESET}$twofa${C_DIM} · sign-in page: ${C_RESET}$login"
  cat <<EOF

  1) Run the full app (API + GUI)
  2) Run the API only
  3) Create an admin account
  4) Reset the dev database
  5) Run with Docker (https://localhost)
  6) Check before committing
  7) Stop everything
  8) Turn 2FA at sign-in on / off
  9) Turn the sign-in page on / off
  0) Exit

EOF
}

main_menu() {
  local choice
  while true; do
    show_menu
    read -r -p "Choose [0-9]: " choice || exit 0
    case "$choice" in
      1) run_stack full; pause ;;
      2) run_stack api; pause ;;
      3) create_admin; pause ;;
      4) reset_db; pause ;;
      5) run_docker; pause ;;
      6) run_checks; pause ;;
      7) stop_all; pause ;;
      8) toggle_2fa; pause ;;
      9) toggle_login; pause ;;
      0 | q | Q | "") exit 0 ;;
      *) warn "Choose 0–9." ;;
    esac
  done
}

# Direct commands (no menu): ./behemoth.sh start | api | admin <name> | …
case "${1:-}" in
  "") main_menu ;;
  start) INTERACTIVE=0; run_stack full ;;
  api) INTERACTIVE=0; run_stack api ;;
  admin) INTERACTIVE=0; create_admin "${2:-}" ;;
  reset) reset_db ;;
  docker) run_docker ;;
  check) INTERACTIVE=0; run_checks ;;
  stop) INTERACTIVE=0; stop_all ;;
  2fa) INTERACTIVE=0; toggle_2fa ;;
  login) INTERACTIVE=0; toggle_login ;;
  -h | --help) sed -n '2,45p' "$0" ;;
  *) err "Unknown command: $1 (try ./behemoth.sh --help)"; exit 1 ;;
esac
