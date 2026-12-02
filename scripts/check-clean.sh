#!/usr/bin/env bash
# =============================================================================
# scripts/check-clean.sh — Refuse to ship anything that names a private
#                          project, person, address or domain
# =============================================================================
# Behemoth is a generic product (and may become open source). This scans
# every file git would ship (tracked + new, minus .gitignore'd ones) for the
# terms in a LOCAL deny-list and fails if any appears.
#
# The deny-list is NOT in the repo on purpose (listing the private names
# here would leak them): one extended regex per line, case-insensitive,
# blank lines and "# comments" ignored. Default location:
#     scripts/.denylist            (git-ignored)
# or set DENYLIST=/path/to/file.
#
#   scripts/check-clean.sh          exit 0 = clean, 1 = hits (listed), 2 = no list
#
# ALLOWED: scripts/check-clean.allow (in the repo — PUBLIC addresses only,
# e.g. the project's YouTube channel) lists exact strings, one extended regex
# per line, that may contain a deny-listed term. They are blanked out before
# matching; the same term anywhere else is still caught.
#
# Run it before every commit and every release.
# =============================================================================
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
LIST="${DENYLIST:-$ROOT/scripts/.denylist}"

if [[ ! -s "$LIST" ]]; then
  echo "check-clean: no deny-list at $LIST (one regex per line) — nothing to check against." >&2
  exit 2
fi

# The patterns, minus comments / blank lines, joined into one alternation.
PATTERN="$(grep -v -E '^[[:space:]]*(#|$)' "$LIST" | paste -sd '|' -)"
[[ -n "$PATTERN" ]] || { echo "check-clean: the deny-list is empty." >&2; exit 2; }
# A pattern grep can't read would make every search below "find nothing" —
# a silent pass. Refuse loudly instead (grep exits 2 on a bad pattern).
rc=0
printf '' | grep -i -E -e "$PATTERN" >/dev/null 2>&1 || rc=$?
if [[ $rc -eq 2 ]]; then
  echo "check-clean: the deny-list has a pattern grep can't read — fix $LIST" >&2
  exit 2
fi

# The allowed strings, joined the same way ("" = none).
ALLOW_FILE="$ROOT/scripts/check-clean.allow"
ALLOW=""
[[ -s "$ALLOW_FILE" ]] && ALLOW="$(grep -v -E '^[[:space:]]*(#|$)' "$ALLOW_FILE" | paste -sd '|' -)"
export ALLOW

cd "$ROOT"
# Files git would ship: tracked + untracked-but-not-ignored. Outside a git
# repo (first run), fall back to every file except dependencies / builds.
if git rev-parse --is-inside-work-tree >/dev/null 2>&1; then
  FILES="$(git ls-files --cached --others --exclude-standard)"
else
  FILES="$(find . -type f -not -path './.git/*' -not -path '*/node_modules/*' -not -path '*/dist/*' -not -path './scripts/.denylist' | sed 's#^\./##')"
fi

# Lockfiles are skipped: they only hold package names / registry URLs.
HITS="$(printf '%s\n' "$FILES" | grep -v -E '(^|/)package-lock\.json$' | while IFS= read -r f; do
  [[ -f "$f" ]] || continue
  [[ "$f" == scripts/check-clean.allow ]] && continue # the allowed strings themselves
  # -I: skip binary files. Show file:line:match. Allowed strings are blanked
  # first (perl: case-insensitive on macOS and Linux; lines stay numbered).
  if [[ -n "$ALLOW" ]] && grep -I -q '' "$f" 2>/dev/null; then
    perl -pe 's/$ENV{ALLOW}//gi' "$f" | grep -n -i -E -o ".{0,30}($PATTERN).{0,30}" 2>/dev/null | sed "s#^#$f:#" || true
  else
    grep -I -n -i -E -o ".{0,30}($PATTERN).{0,30}" "$f" 2>/dev/null | sed "s#^#$f:#" || true
  fi
done)"

# File NAMES count too (e.g. a template named after the old project).
NAME_HITS="$(printf '%s\n' "$FILES" | grep -i -E "$PATTERN" || true)"

if [[ -n "$HITS" || -n "$NAME_HITS" ]]; then
  echo "check-clean: FOUND private terms — remove them before committing:" >&2
  [[ -n "$NAME_HITS" ]] && printf '  file name: %s\n' $NAME_HITS >&2
  [[ -n "$HITS" ]] && printf '%s\n' "$HITS" | sed 's/^/  /' >&2
  exit 1
fi
echo "check-clean: OK — no private terms in $(printf '%s\n' "$FILES" | wc -l | tr -d ' ') files."
