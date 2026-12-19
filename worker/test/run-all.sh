#!/bin/sh
# Runs every Worker suite against two local instances (test-only values in test/*.vars):
#   :8787  GitHub mode, every end of turn stored   -> local.test.mjs, oauth.test.mjs
#   :8788  owner-secret mode, defaults             -> owner.test.mjs
set -u
cd "$(dirname "$0")/.."
pids=""
stop() { for p in $pids; do kill -- "-$p" 2>/dev/null; done; }
trap stop EXIT INT TERM

start() { # port, state dir, vars file
  npx wrangler d1 migrations apply DB --local --persist-to "$2" >/dev/null 2>&1 || { echo "migrations failed ($2)"; exit 1; }
  setsid npx wrangler dev --local --port "$1" --persist-to "$2" --env-file "$3" >".wrangler/dev-$1.log" 2>&1 </dev/null &
  pids="$pids $!"
  i=0
  until curl -s -o /dev/null "http://localhost:$1/"; do
    i=$((i + 1)); [ "$i" -gt 120 ] && { echo "instance :$1 did not start"; tail -20 ".wrangler/dev-$1.log"; exit 1; }
    sleep 0.5
  done
}

mkdir -p .wrangler
start 8787 .wrangler/state test/github.vars
start 8788 .wrangler/state-owner test/owner.vars
BACKDATE=1 node --test test/local.test.mjs test/oauth.test.mjs test/owner.test.mjs
