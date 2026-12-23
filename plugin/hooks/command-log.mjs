#!/usr/bin/env node
// Logs one shell command (PostToolUse / PostToolUseFailure of the Bash tool, JSON on stdin) to a local file
// of the plugin's data folder, only while a remote instruction is recorded for the session. Otherwise it
// writes nothing. Nothing is sent from here. Never fails the hook: silent, exit 0 whatever happens.
//
// This hook is synchronous on purpose (no `async` in hooks.json): Claude Code waits for it before the model
// goes on, so the line of the last command of a turn, often the test run, is written before the Stop hook
// reads the log. It must stay fast: it does nothing but check that a record exists
// and append one line.
try {
  let raw = "";
  for await (const chunk of process.stdin) raw += chunk;
  const event = JSON.parse(raw);
  if (event?.tool_name === "Bash" && typeof event.session_id === "string") {
    const { logCommand } = await import("../lib/evidence.mjs");
    logCommand(event);
  }
} catch (err) {
  if (process.env.PASSE_PLAT_DEBUG) process.stderr.write(`[passe-plat] command log: ${err?.message ?? err}\n`);
}
process.exit(0);
