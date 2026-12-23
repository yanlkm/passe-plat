#!/usr/bin/env node
// Synchronous UserPromptSubmit hook: marks the start of a turn started by a remote instruction and takes its
// starting point before the model can act (see ../lib/evidence.mjs). It exits at once when no remote
// instruction is recorded for the session. A prompt the user typed ends the evidence of a turn left open.
//
// One prompt is BLOCKED here, and it is the only thing this plugin ever blocks: a remote instruction (a prompt
// that starts with a passe-plat channel tag) submitted to a session in bypassPermissions. The relay and the
// Worker already refuse such a session, but they only learn the mode at a prompt: a session switched to
// bypassPermissions while idle still gets the instruction, and this hook is the last place that can stop it
// before the model acts. The block is the documented UserPromptSubmit decision: one JSON object on stdout,
// {"decision":"block","reason":…}, exit 0.
//
// In every other case: sends nothing, prints nothing on stdout, never fails the hook. Any error in here means
// "not blocked": exit 0 whatever happens.
let block = null;
try {
  let raw = "";
  for await (const chunk of process.stdin) raw += chunk;
  const event = JSON.parse(raw);
  if (event && typeof event.session_id === "string") {
    const { BYPASS_BLOCK_REASON, dropQueued, instructionTags, remotePromptInBypass, turnStart } = await import("../lib/evidence.mjs");
    if (remotePromptInBypass(event)) {
      block = JSON.stringify({ decision: "block", reason: BYPASS_BLOCK_REASON });
      // The turn will not run: what the relay recorded for every instruction of this prompt is forgotten, not
      // only for the leading one. A failure here changes nothing to the block.
      try {
        dropQueued(event.session_id, instructionTags(event.prompt));
      } catch {}
    } else await turnStart(event.session_id, event.prompt);
  }
} catch (err) {
  if (process.env.PASSE_PLAT_DEBUG) process.stderr.write(`[passe-plat] turn start: ${err?.message ?? err}\n`);
}
if (block) process.stdout.write(`${block}\n`, () => process.exit(0));
else process.exit(0);
