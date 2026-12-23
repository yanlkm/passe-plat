#!/bin/sh
# Runs every Worker suite against local instances (test-only values in test/*.vars):
#   :8787  GitHub mode, every end of turn stored   -> local, tasks, outcome, evidence, control, delivery, quota,
#                                                     budget, oauth, review, review-aged (.test.mjs)
#   :8788  owner-secret mode, defaults             -> owner.test.mjs
#   :8789  secrets too short, cron reachable       -> weak.test.mjs (refusals, and the daily purge)
# A suite added to test/ must also be added to one of the two `node --test` lines at the end of this file.
set -u
cd "$(dirname "$0")/.."
pids=""
stop() { for p in $pids; do kill -- "-$p" 2>/dev/null; done; }
trap stop EXIT INT TERM

start() { # port, state dir, vars file, extra wrangler flags
  npx wrangler d1 migrations apply DB --local --persist-to "$2" >/dev/null 2>&1 || { echo "migrations failed ($2)"; exit 1; }
  # shellcheck disable=SC2086
  setsid npx wrangler dev --local --port "$1" --persist-to "$2" --env-file "$3" ${4:-} >".wrangler/dev-$1.log" 2>&1 </dev/null &
  pids="$pids $!"
  i=0
  until curl -s -o /dev/null "http://localhost:$1/"; do
    i=$((i + 1)); [ "$i" -gt 120 ] && { echo "instance :$1 did not start"; tail -20 ".wrangler/dev-$1.log"; exit 1; }
    sleep 0.5
  done
}

mkdir -p .wrangler
# The suites read their target from the environment (RELAY_URL, HOOK_TOKEN, MCP_TOKEN, ...). Here they must hit
# the instances started below and nothing else, whatever the calling shell exports.
var() { sed -n "s/^$1=//p" test/github.vars; }
RELAY_URL=http://localhost:8787 HOOK_TOKEN=$(var HOOK_TOKEN) MCP_TOKEN=$(var MCP_TOKEN)
export RELAY_URL HOOK_TOKEN MCP_TOKEN
unset OWNER_URL WEAK_URL WEAK_LOG BACKDATE
start 8787 .wrangler/state test/github.vars
start 8788 .wrangler/state-owner test/owner.vars
# The third instance is the only one whose cron can be triggered by hand (/__scheduled).
start 8789 .wrangler/state-weak test/weak.vars --test-scheduled
# Two passes. The suites that age rows do it through `wrangler d1 execute`, a second process on the same SQLite
# file: they run one file at a time, or a request of another suite could meet a locked database.
# owner and weak also write through `wrangler d1 execute`, each on the database of its own instance, which no
# other suite uses.
node --test test/budget.test.mjs test/quota.test.mjs test/evidence.test.mjs test/oauth.test.mjs test/owner.test.mjs test/weak.test.mjs test/review.test.mjs || exit 1
BACKDATE=1 node --test --test-concurrency=1 test/local.test.mjs test/tasks.test.mjs test/outcome.test.mjs test/control.test.mjs test/delivery.test.mjs test/review-aged.test.mjs
