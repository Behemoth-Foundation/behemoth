#!/usr/bin/env bash
# =============================================================================
# server/test/run.sh — Run the server tests against a THROWAWAY MongoDB
# =============================================================================
# Starts its own mongod on 127.0.0.1:27099 (a temporary folder, deleted
# afterwards), runs `node --test test/`, stops it. With TEST_MONGODB_URI
# set (e.g. mongodb://127.0.0.1:27018 — any database you don't mind tests
# creating bhm_test_* databases in), that one is used instead.
# Exit 0 = all passed; 2 = no MongoDB to test against (skipped, not failed).
# =============================================================================
set -euo pipefail

# Hard limits, so a stuck test can never hold the check open (a 19-hour hang
# on 2026-12-01: a test left a server or socket open, so its file never
# exited and `node --test` waited for it forever):
#   --test-timeout     a test that has no limit of its own stops after 20 min;
#   --test-force-exit  a test file exits once its tests are done, even with
#                      handles still open;
#   alarm 2700         the whole run stops after 45 minutes, whatever happens.
run_tests() { perl -e 'alarm 2700; exec @ARGV' node --test --test-force-exit --test-timeout=1200000 test/; }
cd "$(dirname "$0")/.."

# The tests' audit events (refused sign-ins, changes…) go to a throwaway
# file — not the development audit log, where the SOC would read them as
# real attacks on this machine.
AUDIT_TMP="$(mktemp "${TMPDIR:-/tmp}/behemoth-test-audit.XXXXXX")"
export BEHEMOTH_AUDIT_FILE="$AUDIT_TMP"

if [ -n "${TEST_MONGODB_URI:-}" ]; then
  rc=0
  run_tests || rc=$?
  rm -f "$AUDIT_TMP"
  exit "$rc"
fi
if ! command -v mongod >/dev/null 2>&1; then
  echo "mongod isn't installed — server tests skipped (or set TEST_MONGODB_URI)." >&2
  rm -f "$AUDIT_TMP"
  exit 2
fi
DBDIR="$(mktemp -d "${TMPDIR:-/tmp}/behemoth-test-db.XXXXXX")"
mongod --dbpath "$DBDIR" --port 27099 --bind_ip 127.0.0.1 --logpath "$DBDIR/mongod.log" >/dev/null 2>&1 &
MPID=$!
cleanup() { kill "$MPID" 2>/dev/null || true; wait "$MPID" 2>/dev/null || true; rm -rf "$DBDIR" "$AUDIT_TMP"; }
trap cleanup EXIT
for _ in $(seq 1 40); do
  if (exec 3<>/dev/tcp/127.0.0.1/27099) 2>/dev/null; then break; fi
  sleep 0.25
done
TEST_MONGODB_URI="mongodb://127.0.0.1:27099" run_tests
