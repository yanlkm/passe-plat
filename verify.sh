#!/bin/sh
# The single verification command. Stops at the first failure with a non-zero exit code.
#   ./verify.sh
# Steps: Worker typecheck, Worker tests (three local workerd instances, offline), plugin tests,
# and `claude plugin validate ./plugin` when the claude CLI is installed.
set -eu
cd "$(dirname "$0")"

step() { printf '\n== %s ==\n' "$1"; }

[ -d worker/node_modules ] || { step "worker: npm ci"; (cd worker && npm ci); }

step "worker: typecheck"
(cd worker && npm run --silent typecheck)

step "worker: tests"
(cd worker && npm test)

step "plugin: tests"
node --test "plugin/test/*.test.mjs"

if command -v claude >/dev/null 2>&1; then
  step "plugin: claude plugin validate"
  claude plugin validate ./plugin
else
  step "plugin: claude plugin validate (skipped: claude CLI not found)"
fi

printf '\nverify: OK\n'
