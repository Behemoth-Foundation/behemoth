#!/usr/bin/env bash
# =============================================================================
# scripts/release.sh — Publish a SIGNED Behemoth release (run on your computer)
# =============================================================================
# Huge in capability, light in footprint.
#
# Servers update themselves only from releases signed with YOUR key — the ops
# helper on each server checks the signature against the public key that was
# installed with Behemoth (deploy/release-key.pub → /etc/behemoth/release-key.pub).
#
# Once:
#   scripts/release.sh init-key
#       makes the key pair with minisign (brew install minisign):
#         ~/.minisign/behemoth.key   the SECRET key — password-protected; keep it
#                                    (and a backup) safe, never commit it
#         deploy/release-key.pub     the PUBLIC key — commit + push it BEFORE
#                                    installing servers (they trust the key
#                                    their first deploy finds)
#
# Each release:
#   scripts/release.sh 1.2.0                  (or 1.3.0-rc.1 with --prerelease)
#   scripts/release.sh 1.2.0 --dry-run        everything except commit / tag /
#                                             push / publish — to try it out
#   1. checks: on main, nothing uncommitted, up to date with origin, newer
#      than the last tag, ./behemoth.sh check passes (scrub, build, audit…)
#   2. bumps the version (server + client package.json + lockfiles), commits
#      "Release v1.2.0", tags v1.2.0
#   3. builds dist/behemoth-v1.2.0.tar.gz (git archive of the tag) PLUS the
#      agents' releases, and signs it: trusted comment "behemoth v1.2.0"
#      (the server insists on exactly that). Added to the tarball:
#        agent-go/dist/<os>-<arch>/behemoth-agent   the Go agent, built from
#                                                   the tag (Linux + macOS)
#        …/release.json + agent/release.json        the AGENT releases, signed
#                                                   with the agent release key
#                                                   (agents self-update only
#                                                   from these — Agents app)
#      The agent release key is separate from minisign's: an Ed25519 key made
#      once with `node scripts/sign-agent.js keygen ~/.behemoth` (its public
#      half goes into agent/lib/release.js, agent-go/update.go and
#      agent-go/install.sh). Without it the release still ships the Go builds,
#      unsigned — agents then update by re-running their installer.
#   4. checks the signature with minisign AND with the servers' own checker
#   5. pushes main + the tag, publishes the GitHub release (gh) with both
#      files and notes made from the commit subjects since the last release
#
# Needs: git, gh (signed in), minisign, node, go (the Go agent). The key's password is asked by
# minisign itself (never stored, never on a command line).
# Bash 3.2 compatible (macOS).
# =============================================================================
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
KEY_DIR="${BEHEMOTH_KEY_DIR:-$HOME/.minisign}"
SECRET_KEY="$KEY_DIR/behemoth.key"
PUBLIC_KEY="$ROOT/deploy/release-key.pub"
DIST="$ROOT/dist"
AGENT_KEY="${BEHEMOTH_AGENT_KEY:-$HOME/.behemoth/behemoth-release.key}"

if [ -t 1 ]; then G=$'\033[32m'; Y=$'\033[33m'; R=$'\033[31m'; B=$'\033[1m'; N=$'\033[0m'; else G=; Y=; R=; B=; N=; fi
ok() { printf '%s✔%s  %s\n' "$G" "$N" "$*"; }
info() { printf '   %s\n' "$*"; }
warn() { printf '%s⚠%s  %s\n' "$Y" "$N" "$*"; }
die() { printf '%s✖  %s%s\n' "$R" "$*" "$N" >&2; exit 1; }

need() { command -v "$1" >/dev/null 2>&1 || die "$1 isn't installed ($2)."; }

# -----------------------------------------------------------------------------
# init-key
# -----------------------------------------------------------------------------
if [ "${1:-}" = "init-key" ]; then
  need minisign "brew install minisign"
  [ -e "$SECRET_KEY" ] && die "$SECRET_KEY already exists — releases are signed with it. (Delete it only if you really mean to change keys; servers would then need: sudo ./deploy.sh --trust-release-key.)"
  mkdir -p "$KEY_DIR"
  chmod 700 "$KEY_DIR"
  printf '%sMaking Behemoth'"'"'s release signing key.%s minisign asks for a password — use a strong one\nand keep it (and %s) safe: without them you can'"'"'t publish updates.\n\n' "$B" "$N" "$SECRET_KEY"
  minisign -G -p "$PUBLIC_KEY" -s "$SECRET_KEY" -c "Behemoth release signing key"
  chmod 600 "$SECRET_KEY"
  ok "Secret key: $SECRET_KEY (back it up somewhere safe — offline)"
  ok "Public key: deploy/release-key.pub — commit and push it:"
  info "git add deploy/release-key.pub && git commit -m 'Release signing key' && git push"
  exit 0
fi

# -----------------------------------------------------------------------------
# A release
# -----------------------------------------------------------------------------
VERSION="${1:-}"; shift || true
PRERELEASE=0; DRY=0
for a in "$@"; do
  case "$a" in
    --prerelease) PRERELEASE=1 ;;
    --dry-run) DRY=1 ;;
    *) die "Unknown option: $a" ;;
  esac
done
[ -n "$VERSION" ] || die "Usage: scripts/release.sh <version> [--prerelease] [--dry-run]   |   scripts/release.sh init-key"
VERSION="${VERSION#v}"
printf '%s' "$VERSION" | grep -E '^[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z.]+)?$' >/dev/null || die "A version looks like 1.2.0 (or 1.3.0-rc.1)."
case "$VERSION" in *-*) [ $PRERELEASE -eq 1 ] || die "$VERSION looks like a pre-release — add --prerelease." ;; esac
TAG="v$VERSION"
FILE="behemoth-$TAG.tar.gz"

cd "$ROOT"
need git "xcode-select --install"
need node "brew install node"
need minisign "brew install minisign"
need go "brew install go"
[ $DRY -eq 1 ] || need gh "brew install gh, then gh auth login"
[ -s "$PUBLIC_KEY" ] || die "No deploy/release-key.pub — run: scripts/release.sh init-key"
[ -s "$SECRET_KEY" ] || die "No secret key at $SECRET_KEY (BEHEMOTH_KEY_DIR to use another folder)."
git ls-files --error-unmatch deploy/release-key.pub >/dev/null 2>&1 || die "deploy/release-key.pub isn't committed — servers need it. Commit + push it first."

# 1. Checks
printf '%s== Release %s ==%s\n' "$B" "$TAG" "$N"
[ "$(git rev-parse --abbrev-ref HEAD)" = "main" ] || die "Release from the main branch."
[ -z "$(git status --porcelain)" ] || die "There are uncommitted changes — commit or stash them first."
git fetch --quiet origin main --tags
[ "$(git rev-parse HEAD)" = "$(git rev-parse origin/main)" ] || die "main isn't the same as origin/main — push / pull first."
git rev-parse -q --verify "refs/tags/$TAG" >/dev/null && die "Tag $TAG already exists."
LAST_TAG="$(git describe --tags --abbrev=0 --match 'v[0-9]*' 2>/dev/null || true)"
if [ -n "$LAST_TAG" ]; then
  node -e '
    const [a, b] = process.argv.slice(1).map((v) => v.replace(/^v/, "").split(/[.-]/).map((x) => (/^\d+$/.test(x) ? Number(x) : x)));
    for (let i = 0; i < 3; i++) { if (a[i] > b[i]) process.exit(0); if (a[i] < b[i]) process.exit(1); }
    process.exit(a.length < b.length ? 0 : 1);' "$VERSION" "$LAST_TAG" || die "$VERSION isn't newer than the last release ($LAST_TAG)."
fi
ok "On main, clean, up to date${LAST_TAG:+ — last release $LAST_TAG}"
info "Running ./behemoth.sh check (scrub, syntax, build, audit, shellcheck)…"
./behemoth.sh check >/dev/null 2>&1 || die "./behemoth.sh check failed — run it to see why."
ok "Checks passed"

# 2. Version bump + commit + tag (dry run: on a throw-away copy of the files)
if [ $DRY -eq 0 ]; then
  (cd server && npm version "$VERSION" --no-git-tag-version --allow-same-version >/dev/null)
  (cd client && npm version "$VERSION" --no-git-tag-version --allow-same-version >/dev/null)
  git add server/package.json server/package-lock.json client/package.json client/package-lock.json
  git commit --quiet -m "Release $TAG"
  git tag -a "$TAG" -m "Behemoth $TAG"
  ok "Committed + tagged $TAG"
  REF="$TAG"
else
  warn "Dry run: no version bump, commit or tag — building from HEAD as if it were $TAG"
  REF="HEAD"
fi


# 3. Tarball (the tag + the agents' releases) + signature
mkdir -p "$DIST"
rm -f "$DIST/$FILE" "$DIST/$FILE.minisig"
STAGE="$(mktemp -d "${TMPDIR:-/tmp}/behemoth-release.XXXXXX")"
trap 'rm -rf "$STAGE"' EXIT
git archive --format=tar --prefix="behemoth-$TAG/" -o "$STAGE/release.tar" "$REF"
# The agents, from the TAGGED code (never the working tree).
mkdir -p "$STAGE/src"
git archive --format=tar "$REF" agent agent-go | tar -x -C "$STAGE/src"
mkdir -p "$STAGE/add/behemoth-$TAG/agent-go" "$STAGE/add/behemoth-$TAG/agent"
if [ -s "$AGENT_KEY" ]; then
  "$ROOT/scripts/build-agent-go.sh" --src "$STAGE/src/agent-go" --out "$STAGE/add/behemoth-$TAG/agent-go/dist" --key "$AGENT_KEY" >/dev/null
  node "$ROOT/scripts/sign-agent.js" sign --key "$AGENT_KEY" --dir "$STAGE/src/agent" >/dev/null
  cp "$STAGE/src/agent/release.json" "$STAGE/add/behemoth-$TAG/agent/release.json"
  ok "Agents built + signed (Go $(tr -d ' \n' <"$STAGE/src/agent-go/VERSION"), Node $(node -p "require('$STAGE/src/agent/package.json').version"))"
else
  "$ROOT/scripts/build-agent-go.sh" --src "$STAGE/src/agent-go" --out "$STAGE/add/behemoth-$TAG/agent-go/dist" >/dev/null
  warn "No agent release key ($AGENT_KEY) — Go agent builds included UNSIGNED: agents can't self-update from this release."
fi
# COPYFILE_DISABLE: no macOS ._ files in the tarball.
(cd "$STAGE/add" && COPYFILE_DISABLE=1 tar -rf "$STAGE/release.tar" "behemoth-$TAG")
gzip -n -9 -c "$STAGE/release.tar" >"$DIST/$FILE"
ok "Built dist/$FILE ($(du -h "$DIST/$FILE" | cut -f1))"
info "Signing — minisign asks for your key's password:"
minisign -S -s "$SECRET_KEY" -m "$DIST/$FILE" -t "behemoth $TAG" -c "Behemoth $TAG release"

# 4. Verify (minisign itself + the servers' own checker)
minisign -V -p "$PUBLIC_KEY" -m "$DIST/$FILE" >/dev/null || die "minisign can't verify the signature it just made?!"
node -e '
  const fs = require("fs"); const m = require(process.argv[1]);
  const r = m.verify({ publicKey: fs.readFileSync(process.argv[2], "utf8"), signature: fs.readFileSync(process.argv[3] + ".minisig", "utf8"), data: fs.readFileSync(process.argv[3]) });
  if (r.trustedComment !== "behemoth " + process.argv[4]) { console.error("trusted comment is " + r.trustedComment); process.exit(1); }' \
  "$ROOT/ops-helper/minisign.js" "$PUBLIC_KEY" "$DIST/$FILE" "$TAG" || die "The servers' checker rejects this signature."
ok "Signature verified (minisign + the servers' checker)"

if [ $DRY -eq 1 ]; then
  ok "Dry run done — dist/$FILE + .minisig are ready to look at. Nothing was published."
  exit 0
fi

# 5. Push + publish
NOTES="$(git log --pretty='- %s' "${LAST_TAG:+$LAST_TAG..}$TAG^" 2>/dev/null | grep -v '^- Release v' || true)"
[ -n "$NOTES" ] || NOTES="- First release"
git push --quiet origin main "$TAG"
ok "Pushed main + $TAG"
EXTRA=()
[ $PRERELEASE -eq 1 ] && EXTRA+=(--prerelease)
gh release create "$TAG" "$DIST/$FILE" "$DIST/$FILE.minisig" --title "Behemoth $TAG" --notes "$NOTES" ${EXTRA[@]+"${EXTRA[@]}"} >/dev/null
ok "Published: $(gh release view "$TAG" --json url -q .url)"
info "Servers see it in Deploy → Behemoth → Updates (within 10 minutes, or press Check now)."
