#!/usr/bin/env node
// Forwards one hook event (JSON on stdin) to the passe-plat Worker.
// Usage: node forward.mjs <hook | hook/idle | hook/permission>
// Never fails the hook: it stays silent and exits 0 whatever happens, so a relay
// outage cannot disturb the session. PASSE_PLAT_DEBUG=1 prints the reason on stderr.
//
// Where it sends: the address of the plugin option (CLAUDE_PLUGIN_OPTION_RELAY_URL), checked against the
// user's own settings file (see ../lib/endpoint.mjs): when that file gives `relay_url`, nothing is sent
// anywhere else, whatever the environment says. https only, http for this machine only. The token is the
// plugin option CLAUDE_PLUGIN_OPTION_HOOK_TOKEN and nothing else.
//
// What it sends: only the fields of the event the Worker reads (FORWARDED below), the prompt cut to its
// first 500 characters with its channel tags kept, and three fields of its own:
//  - `project_dir`: CLAUDE_PROJECT_DIR;
//  - `sent_at`: this machine's clock in milliseconds when the hook had read its input. Events of one session
//    may reach the Worker out of order; this is what lets it put them back in order;
//  - `evidence`, on the Stop that closes a turn started by a remote instruction (see ../lib/evidence.mjs).
// StopFailure / Interrupt / SessionEnd forget such a turn. The start of the turn is marked by turn-start.mjs,
// a synchronous hook: this forwarder leaves the record alone on UserPromptSubmit.
//
// A Stop that does not get through is sent again, with the same body and so the same `sent_at` (the Worker
// drops a Stop it already has by session and `sent_at`). Time budget, under the 10 seconds hooks.json gives
// the Stop hook:
//   start of node            about 0.1 s
//   evidence collection      3.0 s at most (only for a turn started by a remote instruction)
//   attempt 1                3.0 s at most
//   wait                     0.25 s
//   attempt 2                3.0 s at most, and never past the deadline
//   wait + attempt 3         only in what is left before the deadline (so only after fast failures)
//   deadline                 8.5 s after the process started: no attempt starts or lasts beyond it
// which leaves 1.5 s before Claude Code would stop the hook. A network error, a timeout or a 5xx is sent
// again; a clear 4xx is not. The evidence stays on the disk until a 2xx or until the hook gives up.
// The other events are sent once, as before (3 s; SessionEnd 1.2 s: SessionEnd hooks share 1.5 s).
// Nothing is imported outside the try below: a module that cannot be loaded must not fail the hook either.
const route = process.argv[2] ?? "hook";
const token = process.env.CLAUDE_PLUGIN_OPTION_HOOK_TOKEN ?? "";
const debug = (m) => process.env.PASSE_PLAT_DEBUG && process.stderr.write(`[passe-plat] ${m}\n`);

const DEADLINE_MS = 8_500; // since the process started (performance.now() counts from there)
const ATTEMPT_MS = 3_000;
const WAIT_MS = 250;
const MAX_ATTEMPTS = 3;
const LEAST_ATTEMPT_MS = 400; // no attempt is started with less than this before the deadline
const PROMPT_CUT = 500;

/** The fields of a hook event the Worker reads. Nothing else of the event leaves (no transcript_path). */
const FORWARDED = new Set([
  "session_id", "hook_event_name", "cwd", "permission_mode", "prompt", "last_assistant_message", "background_tasks",
  "session_crons", "error", "notification_type",
]);

/** Evidence is a bonus: whatever goes wrong there, the event is still forwarded. */
const quiet = async (fn) => {
  try {
    return await fn();
  } catch (err) {
    debug(`evidence: ${err?.message ?? err}`);
    return null;
  }
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let kept = null; // the evidence of the turn this Stop closes, and what deletes it from the disk
try {
  const { relayBase } = await import("../lib/endpoint.mjs");
  const { base, reason, overridden } = relayBase(process.env.CLAUDE_PLUGIN_OPTION_RELAY_URL);
  if (!base) throw new Error(reason);
  if (!token) throw new Error("hook_token is not configured");
  if (overridden) debug("the environment names another address than the user's settings file: the one of the file is used");
  let body = "";
  for await (const chunk of process.stdin) body += chunk;
  const sentAt = Date.now(); // the input is read: this is when the event happened, as far as this machine knows
  let event = null;
  try {
    event = JSON.parse(body);
  } catch {} // not JSON: sent as is, the Worker answers 400
  // cwd follows the session's `cd`; the project folder does not. The Worker files the session under it.
  const dir = process.env.CLAUDE_PROJECT_DIR;
  // Only an object can carry fields: anything else is forwarded as it came.
  const isObject = event !== null && typeof event === "object" && !Array.isArray(event);
  let slim = null;
  if (isObject) {
    slim = {};
    for (const [key, value] of Object.entries(event)) if (FORWARDED.has(key)) slim[key] = value;
    if (typeof slim.prompt === "string" && slim.prompt.length > PROMPT_CUT) {
      // Cut before it leaves; the channel tags stay whole. If the library cannot be loaded: the plain cut.
      const cut = await quiet(async () => (await import("../lib/evidence.mjs")).trimPrompt(slim.prompt));
      slim.prompt = typeof cut === "string" ? cut : slim.prompt.slice(0, PROMPT_CUT);
    }
    body = JSON.stringify({ ...slim, ...(dir ? { project_dir: dir } : {}), sent_at: sentAt });
  }

  const name = isObject ? event.hook_event_name : undefined;
  const isStop = route === "hook" && name === "Stop";
  let withEvidence = null;
  if (route === "hook" && isObject && typeof event.session_id === "string") {
    if (isStop) {
      kept = await quiet(async () => (await import("../lib/evidence.mjs")).collectKept(event));
      if (kept?.evidence) withEvidence = JSON.stringify({ ...slim, ...(dir ? { project_dir: dir } : {}), evidence: kept.evidence, sent_at: sentAt });
    } else if (name === "StopFailure" || name === "Interrupt" || name === "SessionEnd") {
      await quiet(async () => (await import("../lib/evidence.mjs")).dropRecord(event.session_id));
    }
  }

  /** One request. Resolves to the HTTP status, or to 0 when no answer came (network error, timeout). */
  const post = async (payload, ms) => {
    try {
      const res = await fetch(`${base}/${route}`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
        body: payload,
        signal: AbortSignal.timeout(ms),
      });
      return res.status;
    } catch (err) {
      debug(`${route}: ${err?.name === "TimeoutError" ? `no answer in ${ms} ms` : (err?.cause?.code ?? err?.message ?? err)}`);
      return 0;
    }
  };
  const ok = (status) => status >= 200 && status < 300;

  if (!isStop) {
    // Short on purpose: these hooks run in the foreground (SessionEnd hooks share 1.5 s). One attempt.
    const status = await post(body, name === "SessionEnd" ? 1200 : ATTEMPT_MS);
    if (!ok(status)) throw new Error(status ? `HTTP ${status}` : "not delivered");
  } else {
    let payload = withEvidence ?? body;
    for (let attempt = 1; ; attempt++) {
      const left = DEADLINE_MS - performance.now();
      if (attempt > 1 && left < LEAST_ATTEMPT_MS) throw new Error(`given up after ${attempt - 1} attempts: out of time`);
      const status = await post(payload, Math.max(LEAST_ATTEMPT_MS, Math.min(ATTEMPT_MS, left)));
      if (ok(status)) break;
      const carried = payload === withEvidence;
      if (carried && (status === 400 || status === 413 || status === 422)) {
        // The Worker refused the larger body: the event itself (a final report, maybe) must not be lost with it.
        debug(`${route}: HTTP ${status} with evidence, sending the event without it`);
        payload = body;
        continue;
      }
      if (status >= 400 && status < 500) throw new Error(`HTTP ${status}`); // a clear refusal: not sent again
      if (attempt >= MAX_ATTEMPTS) throw new Error(`given up after ${attempt} attempts: ${status ? `HTTP ${status}` : "no answer"}`);
      // A Worker that keeps failing on the body with evidence gets the event alone at the last attempt.
      if (carried && status >= 500 && attempt === MAX_ATTEMPTS - 1) payload = body;
      debug(`${route}: ${status ? `HTTP ${status}` : "no answer"}, sending the Stop again (same sent_at)`);
      if (DEADLINE_MS - performance.now() < WAIT_MS + LEAST_ATTEMPT_MS) throw new Error(`given up after ${attempt} attempts: out of time`);
      await sleep(WAIT_MS);
    }
  }
} catch (err) {
  debug(`${route}: ${err?.message ?? err}`);
}
// The Worker answered 2xx, or this hook has given up: only now does the evidence leave the disk.
try {
  kept?.done();
} catch {}
process.exit(0);
