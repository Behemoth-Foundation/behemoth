#!/bin/sh
# =============================================================================
# docker/entrypoint.sh — First start: make Behemoth's secrets (container)
# =============================================================================
# /data/behemoth.env (the /data volume) is created ONCE from
# server/.env.example with a fresh session secret and 2FA key — kept across
# restarts and image updates. Everything else comes from compose.yaml's
# environment (which wins over the file). Then it runs the given command
# (the server, or e.g. `node server/scripts/create-admin.js admin`).
# =============================================================================
set -eu
ENV_FILE="${BEHEMOTH_ENV_FILE:-/data/behemoth.env}"
if [ ! -s "$ENV_FILE" ]; then
  node -e '
    const c = require("crypto");
    process.stdout.write(JSON.stringify({
      NODE_ENV: "production",
      BEHEMOTH_SESSION_SECRET: c.randomBytes(64).toString("hex"),
      BEHEMOTH_2FA_KEY: c.randomBytes(32).toString("hex"),
    }));' | node /app/server/scripts/write-env.js "$ENV_FILE" >/dev/null
  echo "behemoth: made $ENV_FILE (new secrets — keep the /data volume safe and backed up)"
fi
exec "$@"
