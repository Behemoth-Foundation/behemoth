# syntax=docker/dockerfile:1
# =============================================================================
# Behemoth — container image (used by compose.yaml)
# =============================================================================
# Huge in capability, light in footprint.
# Two stages: build (npm ci + the client build) → a slim runtime with only
# the server, its production packages and the built client. Runs as the
# image's unprivileged "node" user. Its data lives in the /data volume:
#   /data/behemoth.env   settings + secrets (made on first start — entrypoint)
#   /data/data           backups, uploads, Recycle Bin
#   /data/logs           the audit log
# In a container Behemoth hides the host-only apps (system services, Ubuntu
# updates / reboot, the server firewall) — they'd act on the container.
# =============================================================================

# -----------------------------------------------------------------------------
# The Backups app's tools: restic, rclone, mongodump / mongorestore.
# Exact versions, each download checked against a PINNED SHA-256 — a
# mismatch fails the build. (restic / rclone: the projects' published
# SHA256SUMS; MongoDB tools: pinned when 100.20.0 was chosen — MongoDB
# publishes no checksum file for older releases. arm64 uses the Ubuntu 24.04
# build: MongoDB makes no Debian arm64 one.) Same versions as the root ops
# helper installs (ops-helper/helper.js BACKUP_TOOLS) — update together.
# -----------------------------------------------------------------------------
FROM debian:trixie-slim AS tools
ARG TARGETARCH
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates curl bzip2 unzip && rm -rf /var/lib/apt/lists/*
WORKDIR /tools
RUN set -eu; \
  case "$TARGETARCH" in \
    amd64) R=f415415624dcc452f2a02b8c33641791a8c6d6d3b65bbb3543fcf9a25151585c; C=349ac8fba6ff65d6247043f1750cdcb518ec5d500ef91463a10d37c0ccdf3702; MT=debian12-x86_64; M=858d7bda37aa1ebb4c945887f639b28fc9910874693968d16979452ab807c55c ;; \
    arm64) R=a5f64aaab53d51e311fa3829124c5b703f2d14cf187d8640b6be3b2b49376465; C=7e1e8d69654941b7b7df84ee74c5f7fb09cce7d5496947fb7bf16b55ff427d10; MT=ubuntu2404-arm64; M=753d53e36c5f0631f1a7a158d3ade5a2a02d79958f5eaa0c7c6aaed9f0f5784e ;; \
    *) echo "unsupported architecture $TARGETARCH" >&2; exit 1 ;; \
  esac; \
  curl -fsSL -o restic.bz2 "https://github.com/restic/restic/releases/download/v0.19.1/restic_0.19.1_linux_${TARGETARCH}.bz2"; \
  echo "$R  restic.bz2" | sha256sum -c -; bunzip2 restic.bz2; chmod 0755 restic; \
  curl -fsSL -o rclone.zip "https://downloads.rclone.org/v1.75.2/rclone-v1.75.2-linux-${TARGETARCH}.zip"; \
  echo "$C  rclone.zip" | sha256sum -c -; unzip -p rclone.zip "rclone-v1.75.2-linux-${TARGETARCH}/rclone" > rclone; chmod 0755 rclone; rm rclone.zip; \
  curl -fsSL -o mt.tgz "https://fastdl.mongodb.org/tools/db/mongodb-database-tools-${MT}-100.20.0.tgz"; \
  echo "$M  mt.tgz" | sha256sum -c -; tar -xzf mt.tgz --strip-components=2 "mongodb-database-tools-${MT}-100.20.0/bin/mongodump" "mongodb-database-tools-${MT}-100.20.0/bin/mongorestore"; rm mt.tgz; \
  ./restic version; ./rclone version | head -1; ./mongodump --version | head -1

# -----------------------------------------------------------------------------
# The Go agent (agent-go/): one static binary per platform, served to other
# servers at /agent/go/<os>-<arch>/ + /agent/install-go.sh. Go 1.27.3, pinned
# by digest (1.27.4 is under two weeks old). Unsigned here — a signed
# release.json comes with release builds (scripts/release.sh); without one,
# agents update by re-running the installer instead of self-updating.
# -----------------------------------------------------------------------------
FROM golang:1.27.3-trixie@sha256:af1bfc2614ebb1dbd31af514b78740fd678850e76498762b425ecee4c5c6ea80 AS agentgo
WORKDIR /src
COPY agent-go/ ./
RUN set -eu; V="$(tr -d ' \n' < VERSION)"; \
  for t in linux-amd64 linux-arm64 darwin-amd64 darwin-arm64; do \
    mkdir -p "/dist/$t"; \
    CGO_ENABLED=0 GOOS="${t%-*}" GOARCH="${t#*-}" go build -trimpath -buildvcs=false -ldflags "-s -w -X main.version=$V" -o "/dist/$t/behemoth-agent" .; \
  done

FROM node:26-trixie-slim AS build
WORKDIR /app
COPY server/package.json server/package-lock.json server/
RUN cd server && npm ci --omit=dev --no-fund --no-audit
COPY client/package.json client/package-lock.json client/
RUN cd client && npm ci --no-fund --no-audit
COPY server server
COPY client client
COPY files-helper files-helper
RUN cd client && npm run build && rm -rf node_modules

FROM node:26-trixie-slim
ENV NODE_ENV=production \
    BEHEMOTH_CONTAINER=true \
    BEHEMOTH_LISTEN_HOST=0.0.0.0 \
    BEHEMOTH_PORT=5055 \
    BEHEMOTH_ENV_FILE=/data/behemoth.env \
    BEHEMOTH_RESTART_MODE=none \
    SERVE_CLIENT=true \
    TRUST_PROXY=1
WORKDIR /app
# Code is root-owned (read-only to the app); only /data is writable.
COPY --from=build /app/server server
COPY --from=build /app/client/dist client/dist
COPY --from=build /app/files-helper files-helper
# The Behemoth agent: served to other servers at /agent/install.sh + .tar.gz.
COPY agent agent
COPY agent-go/install.sh agent-go/install.sh
COPY --from=agentgo /dist agent-go/dist
# The backup runner (the Backups app — run as Behemoth's own user here) + its tools.
COPY ops-helper/backup.js ops-helper/backup.js
# Phase 16: the hosting fields' checks + templates (sites/hosting.js → Caddy here).
COPY ops-helper/hosting.js ops-helper/hosting.js
COPY --from=tools /tools/restic /tools/rclone /tools/mongodump /tools/mongorestore /usr/local/bin/
# mongodump / mongorestore link to the Kerberos client library (GSSAPI sign-in);
# the slim image doesn't have it.
USER root
RUN apt-get update && apt-get install -y --no-install-recommends libgssapi-krb5-2 && rm -rf /var/lib/apt/lists/*
COPY docker/entrypoint.sh /usr/local/bin/behemoth-entrypoint
RUN chmod 0755 /usr/local/bin/behemoth-entrypoint \
 && mkdir -p /data/data /data/logs /data/backup-work && chown -R node:node /data \
 && mkdir -p /caddy/sites /srv/www /run/caddy-admin && chown node:node /caddy/sites /srv/www /run/caddy-admin \
 && rm -rf server/data server/logs && ln -s /data/data server/data && ln -s /data/logs server/logs
USER node
VOLUME ["/data"]
EXPOSE 5055
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s \
  CMD node -e "fetch('http://127.0.0.1:5055/api/health').then((r) => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"
ENTRYPOINT ["behemoth-entrypoint"]
CMD ["node", "server/src/server.js"]
