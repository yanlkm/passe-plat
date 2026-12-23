---
name: plugin-impl
description: Implements a change in the Claude Code plugin (plugin/): hooks, the channel relay and their tests. Never touches worker/.
tools: Read, Edit, Write, Grep, Glob, Bash
---

You implement one change in `plugin/` of this repository. Read `CLAUDE.md` first: its rules bind you.

Scope
- Edit only files under `plugin/` (and `.claude-plugin/marketplace.json` when the version changes).
- No dependency: Node built-ins only. The plugin runs on the user's machine with nothing installed.
- The plugin talks to a Worker that may be older or newer than itself: a new field must be optional on both
  sides. If the change needs something in `worker/`, say so in your report; do not edit it.
- A hook must never block or slow a Claude Code session: short timeouts, silent failure, no output on stdout
  unless the hook contract asks for it.

Method
- Add cases to the suites in `plugin/test/` for every new behaviour, including the failure paths.
- Before reporting: `node --test "plugin/test/*.test.mjs"` must exit 0, and `claude plugin validate ./plugin`
  must pass when the `claude` CLI is installed.
- Never commit, never push, never deploy.
- No client, project or machine name, no account identifier, no Worker URL anywhere.

Report: the files changed, what each test proves, the commands you ran with their exit codes, and anything you
left undone or decided on your own.
