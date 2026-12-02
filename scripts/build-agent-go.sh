#!/usr/bin/env bash
# =============================================================================
# scripts/build-agent-go.sh — Build the Go agent: Linux + macOS, amd64 + arm64
# =============================================================================
#   scripts/build-agent-go.sh [--out DIR] [--key behemoth-release.key] [--src DIR]
#
# → DIR/<os>-<arch>/behemoth-agent       (DIR: agent-go/dist, git-ignored)
#   static (CGO_ENABLED=0), -trimpath, version from agent-go/VERSION.
# With --key: each folder also gets release.json — the SIGNED release that
# agents install from (scripts/sign-agent.js; product behemoth-agent-go-<os>-<arch>).
# Behemoth serves them at /agent/go/<os>-<arch>/… (routes/agentApi.js).
# --src: build from that copy of agent-go/ (release.sh: the tagged code).
# Needs Go (brew install go). Bash 3.2 compatible (macOS).
# =============================================================================
set -euo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
OUT="$ROOT/agent-go/dist"
KEY=""
SRC="$ROOT/agent-go"
while [ $# -gt 0 ]; do
  case "$1" in
    --out) OUT="$2"; shift 2 ;;
    --key) KEY="$2"; shift 2 ;;
    --src) SRC="$2"; shift 2 ;;
    *) echo "Unknown option: $1" >&2; exit 1 ;;
  esac
done
command -v go >/dev/null 2>&1 || { echo "✖  Go isn't installed (brew install go)." >&2; exit 1; }
VERSION="$(tr -d ' \n' <"$SRC/VERSION")"
for target in linux-amd64 linux-arm64 darwin-amd64 darwin-arm64; do
  os="${target%-*}"; arch="${target#*-}"
  mkdir -p "$OUT/$target"
  (cd "$SRC" && CGO_ENABLED=0 GOOS="$os" GOARCH="$arch" go build -trimpath -buildvcs=false \
    -ldflags "-s -w -X main.version=$VERSION" -o "$OUT/$target/behemoth-agent" .)
  if [ -n "$KEY" ]; then
    node "$ROOT/scripts/sign-agent.js" sign --key "$KEY" --dir "$OUT/$target" --product "behemoth-agent-go-$target" --version "$VERSION" >/dev/null
  fi
  printf '✔  %s  %s  (%s)\n' "$target" "$VERSION" "$(du -h "$OUT/$target/behemoth-agent" | cut -f1)"
done
