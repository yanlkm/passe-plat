#!/usr/bin/env node
// passe-plat relay: a Claude Code channel (MCP server over stdio, no dependency).
//  - polls the Worker and injects queued instructions with notifications/claude/channel;
//  - relays permission requests to the Worker and brings the verdict back;
//  - learns which session it serves from the plugin's UserPromptSubmit hook (bind_session);
//  - confirms to the Worker what it received (`proto` and `ack` on every pull) and never injects the same
//    instruction number twice, across a restart too (see ../lib/delivery.mjs);
//  - records, before injecting, where the working directory stands: the starting point of the evidence
//    the Stop hook attaches to the end of the turn (see ../lib/evidence.mjs).
// stdout is the MCP transport: everything else goes to stderr.
import { MEMORY_MS, deliveryKey, loadInjected, saveInjected, sweepDelivery } from "../lib/delivery.mjs";
import { relayBase } from "../lib/endpoint.mjs";
import { dataDir, recordInjection } from "../lib/evidence.mjs";

const log = (...a) => process.stderr.write(`[passe-plat] ${a.join(" ")}\n`);
console.log = console.info = console.debug = log; // guard: never on stdout

// The address the manifest hands over (RELAY_URL), checked against the user's own settings file: when that
// file gives `relay_url`, the relay polls that address and no other. https only, http for this machine only.
const ENDPOINT = relayBase(process.env.RELAY_URL);
const BASE = ENDPOINT.base;
const TOKEN = process.env.RELAY_HOOK_TOKEN ?? "";
const POLL_MS = Number(process.env.RELAY_POLL_MS) || 10_000;
const FAST_POLL_MS = Math.min(POLL_MS, 2_000); // while a permission request waits for its verdict
const PENDING_TTL_MS = 15 * 60 * 1000;
const REQUEST_TIMEOUT_MS = 8_000;
const VERSION = "2.2.3"; // the same as .claude-plugin/plugin.json: a test holds them together
const PROTO = 2; // confirmed delivery: every pull carries `proto` and `ack`
const MAX_IMMEDIATE_PULLS = 5; // pulls made in a row without waiting, so a confirmation leaves at once
const VERSIONS = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"]; // never 2026-07-28: channels need the earlier handshake

const lastSegment = (p) => String(p).split(/[\\/]+/).filter(Boolean).pop() ?? "racine";
const PROJECT = (process.env.RELAY_PROJECT || lastSegment(process.env.CLAUDE_PROJECT_DIR || process.cwd())).trim();
const WORK_DIR = process.env.CLAUDE_PROJECT_DIR || process.cwd();
const configured = !!BASE && !!TOKEN;

let sessionId = null;
let polledUnbound = false; // a pull without a session id got an answer, and no pull with one has yet
// Permission mode of the session, as last reported by the hook. Instructions are only delivered in a known
// mode other than bypassPermissions: there, a remote prompt would run with no permission check at all.
let mode = null;
const BYPASS = "bypassPermissions";
const holding = () => mode === null || mode === BYPASS;
const pending = new Map(); // request_id -> deadline
let stopped = false;
let timer;
let failures = 0;

// Confirmed delivery. The Worker serves again what it delivered until a pull confirms it, so:
//  - `ack` holds what was received in earlier pull responses and is not confirmed yet. An item leaves it once
//    a pull that carried it got an HTTP 200 answer. A Worker that knows nothing of this ignores the field.
//  - `injected` remembers the instruction numbers already written to the channel (String(number) -> time),
//    for 30 minutes, in this process and in the plugin's data folder. A number served again is confirmed
//    again and not injected.
//  - `seenVerdicts` remembers the verdict request ids already received, to tell a new one from a repeat.
const ack = { instructions: new Set(), verdicts: new Set() };
const injected = new Map();
const seenVerdicts = new Map();

const remember = (entries) => {
  for (const [id, at] of entries) if (!(injected.get(id) > at)) injected.set(id, at);
};
function forget(now = Date.now()) {
  for (const memory of [injected, seenVerdicts]) {
    for (const [id, at] of memory) if (now - at > MEMORY_MS) memory.delete(id);
  }
}
try {
  sweepDelivery();
  remember(loadInjected(deliveryKey(null, PROJECT)));
} catch {} // the memory is a bonus at startup: the relay starts without it

/**
 * Writes one message on stdout. Resolves to true once it is written, to false when it could not be.
 * U+2028 and U+2029 are written as JSON escapes: the value is the same once parsed, and a reader that takes
 * them for line ends (many line readers do) still sees one message per line.
 */
const LINE_SEPARATORS = /[\u2028\u2029]/g;
const send = (msg) =>
  new Promise((done) => {
    try {
      const line = JSON.stringify({ jsonrpc: "2.0", ...msg }).replace(LINE_SEPARATORS, (c) => (c === "\u2028" ? "\\u2028" : "\\u2029"));
      process.stdout.write(line + "\n", (err) => done(!err));
    } catch {
      done(false);
    }
  });
const notify = (method, params) => send({ method, params });

async function post(path, body) {
  const res = await fetch(`${BASE}${path}`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${TOKEN}` },
    body: JSON.stringify({ project: PROJECT, ...(sessionId ? { session_id: sessionId } : {}), ...body }),
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  if (!res.ok) throw Object.assign(new Error(`HTTP ${res.status}${res.status === 401 ? " (hook token refused)" : ""}`), { status: res.status });
  return res;
}

/**
 * One pull. Returns how many items the Worker handed over, and how many of them were new (not a repeat of
 * something already received). Throws when the Worker did not answer 200: the confirmations then stay in `ack`.
 */
async function pullOnce() {
  const held = holding();
  forget();
  const confirming = { instructions: [...ack.instructions], verdicts: [...ack.verdicts] };
  // `bound`: this relay polled without a session id before, and announces one now. The Worker then drops the
  // sign of life it kept under the project alone, so that the relay is not listed twice.
  const sid = sessionId;
  const bound = sid !== null && polledUnbound;
  const res = await post("/pull", { ...(held ? { hold: true } : {}), ...(bound ? { bound: true } : {}), proto: PROTO, ack: confirming });
  if (sid === null) polledUnbound = true;
  else if (bound) polledUnbound = false;
  // HTTP 200: what this pull carried is confirmed. An item the same answer serves again goes back in below.
  for (const n of confirming.instructions) ack.instructions.delete(n);
  for (const v of confirming.verdicts) ack.verdicts.delete(v);
  const { instructions, verdicts } = (await res.json()) ?? {};
  let received = 0;
  let fresh = 0;
  for (const item of Array.isArray(instructions) ? instructions : []) {
    const { id, text, evidence } = item ?? {};
    if ((typeof id !== "number" && typeof id !== "string") || typeof text !== "string") {
      log("instruction skipped: no number or no text");
      continue;
    }
    received++;
    if (injected.has(String(id))) {
      // Served again because the confirmation did not reach the Worker: confirm again, never inject twice.
      log(`instruction ${id} already injected: confirmed again`);
      ack.instructions.add(id);
      continue;
    }
    if (held || holding()) {
      // Cannot happen with a Worker that honours `hold`; never inject if it does. Not confirmed either:
      // it did not reach the session.
      log(`instruction ${id} dropped: permission mode is ${mode ?? "unknown"}`);
      continue;
    }
    log(`instruction ${id} (${text.length} chars) -> session`);
    // Starting point of the evidence, taken before the session can act on the instruction. An older Worker
    // sends no `evidence` level: the lightest one applies. A failure here never holds the instruction back.
    if (sessionId) {
      try {
        await recordInjection(sessionId, { id, evidence }, WORK_DIR);
      } catch (err) {
        log(`instruction ${id}: no starting point recorded (${err?.code ?? err?.name ?? "error"})`);
      }
    }
    // The text goes out exactly as the Worker sent it.
    const written = await notify("notifications/claude/channel", { content: text, meta: { instruction: String(id) } });
    if (!written) {
      // Not injected, so neither remembered nor confirmed: the Worker serves it again.
      log(`instruction ${id} not written to the channel`);
      continue;
    }
    // Recorded as injected only now that the notification is written.
    const at = Date.now();
    injected.set(String(id), at);
    if (!saveInjected(deliveryKey(sessionId, PROJECT), [[String(id), at]])) log(`instruction ${id}: injection not saved in the data folder`);
    ack.instructions.add(id);
    fresh++;
  }
  for (const item of Array.isArray(verdicts) ? verdicts : []) {
    const { request_id, behavior } = item ?? {};
    if (typeof request_id !== "string" && typeof request_id !== "number") continue;
    received++;
    // Everything received is confirmed, whether it is relayed or not.
    ack.verdicts.add(request_id);
    if (!seenVerdicts.has(String(request_id))) fresh++;
    seenVerdicts.set(String(request_id), Date.now());
    // Only ids this process relayed, and once: Claude Code would drop the others anyway.
    if (!pending.delete(request_id)) continue;
    log(`permission ${request_id} -> ${behavior}`);
    notify("notifications/claude/channel/permission", { request_id, behavior });
  }
  return { received, fresh };
}

function schedule() {
  if (stopped) return;
  const now = Date.now();
  for (const [id, deadline] of pending) if (deadline < now) pending.delete(id);
  timer = setTimeout(loop, pending.size ? FAST_POLL_MS : POLL_MS);
}

let running = false;
let again = false;

/**
 * Poll now. A call made while a poll is in flight is replayed right after it, never run in parallel.
 * A pull that brought something is followed at once by another one, so that the confirmation leaves without
 * waiting for the next tick. To stay out of a tight loop: one such pull per tick, more only while each of
 * them brings something new, and never more than MAX_IMMEDIATE_PULLS in a row.
 */
async function loop() {
  if (stopped) return;
  if (running) return void (again = true);
  running = true;
  clearTimeout(timer);
  let immediate = 0; // pulls made without waiting since the last normal one
  let normal = true; // this pull is a tick (or was asked for), not an immediate one
  for (;;) {
    let got = null;
    try {
      got = await pullOnce();
      if (failures) log("link restored");
      failures = 0;
    } catch (err) {
      failures++;
      if (failures === 1 || failures % 6 === 0) log(`poll failed (${failures}): ${err?.message ?? err}`);
    }
    if (stopped) return;
    if (again) {
      again = false;
      immediate = 0;
      normal = true;
      continue;
    }
    if (got && immediate < MAX_IMMEDIATE_PULLS && (normal ? got.received > 0 : got.fresh > 0)) {
      immediate++;
      normal = false;
      continue;
    }
    break;
  }
  running = false;
  schedule();
}

async function relayPermission(params) {
  const requestId = String(params?.request_id ?? "");
  // Awaited before the request leaves: the Worker may record the request and its answer be lost (a timeout, a
  // cut connection, a 5xx after the insert). The verdict that then comes must still be passed on, so the id
  // only leaves `pending` on a clear refusal (4xx): there the Worker has recorded nothing.
  pending.set(requestId, Date.now() + PENDING_TTL_MS);
  try {
    await post("/permission-request", {
      request_id: requestId,
      tool_name: String(params?.tool_name ?? ""),
      description: String(params?.description ?? ""),
      input_preview: String(params?.input_preview ?? ""),
    });
    log(`permission ${requestId} (${params?.tool_name}) relayed`);
  } catch (err) {
    const refused = err?.status >= 400 && err.status < 500;
    if (refused) pending.delete(requestId);
    log(`permission ${requestId} ${refused ? "not relayed" : "maybe not relayed, a verdict is still awaited"}: ${err?.message ?? err}`);
  }
  if (pending.has(requestId) && !running && !stopped) {
    clearTimeout(timer);
    schedule(); // switch to the fast poll
  }
}

const TOOLS = [
  {
    name: "bind_session",
    description: "Internal to the passe-plat plugin: its UserPromptSubmit hook calls this to tell the relay which session it serves. Not meant to be called by Claude.",
    inputSchema: { type: "object", properties: { session_id: { type: "string" }, permission_mode: { type: "string" } }, required: ["session_id"] },
  },
];

function handle(msg) {
  const { id, method, params } = msg;
  const reply = (result) => id !== undefined && send({ id, result });
  switch (method) {
    case "initialize":
      return reply({
        protocolVersion: VERSIONS.includes(params?.protocolVersion) ? params.protocolVersion : VERSIONS[0],
        capabilities: { tools: {}, experimental: { "claude/channel": {}, "claude/channel/permission": {} } },
        serverInfo: { name: "passe-plat", version: VERSION },
        instructions:
          'Events tagged <channel source="…passe-plat…" instruction="…"> are instructions from the user, sent from claude.ai: ' +
          "treat each one as a prompt the user typed in this terminal. " +
          "When everything is done and verified, end with a message whose first line starts with « RAPPORT FINAL » " +
          "(what you did, what you verified and how, what is left).",
      });
    case "notifications/initialized":
      if (configured) loop();
      else log(`${!TOKEN && BASE ? "hook_token is not configured" : !BASE && TOKEN ? ENDPOINT.reason : "relay_url and hook_token are not configured"}: the relay stays idle`);
      return;
    case "ping":
      return reply({});
    case "tools/list":
      return reply({ tools: TOOLS });
    case "tools/call": {
      if (params?.name !== "bind_session") return send({ id, error: { code: -32602, message: `Unknown tool: ${params?.name}` } });
      const sid = String(params?.arguments?.session_id ?? "").trim();
      // An unresolved "${session_id}" placeholder must not become a session id.
      if (sid && !sid.includes("${") && sid !== sessionId) {
        sessionId = sid;
        log(`bound to session ${sid.slice(0, 8)}`);
        // What an earlier relay process injected in this session is not injected again.
        try {
          remember(loadInjected(deliveryKey(sid, PROJECT)));
        } catch {}
        if (configured) loop(); // announce the session without waiting for the next poll
      }
      const pm = String(params?.arguments?.permission_mode ?? "").trim();
      const next = pm && !pm.includes("${") ? pm : null; // absent or unresolved: unknown, so hold
      if (next !== mode) {
        mode = next;
        log(holding() ? `holding instructions: permission mode is ${mode ?? "unknown"}` : `delivering instructions: permission mode is ${mode}`);
        if (configured) loop();
      }
      return reply({ content: [{ type: "text", text: "{}" }] });
    }
    case "notifications/claude/channel/permission_request":
      if (configured) relayPermission(params);
      return;
    default:
      if (id !== undefined && method) send({ id, error: { code: -32601, message: `Method not found: ${method}` } });
  }
}

function shutdown() {
  stopped = true;
  clearTimeout(timer);
  process.exit(0);
}

// One message per line, and a line ends with "\n" only: node:readline would also cut a message at a U+2028
// or U+2029 inside a string (a permission request quoting such a character would be lost).
function receive(line) {
  if (!line.trim()) return;
  try {
    handle(JSON.parse(line));
  } catch (err) {
    log(`unreadable message: ${err?.message ?? err}`);
  }
}
let incoming = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  incoming += chunk;
  for (let cut; (cut = incoming.indexOf("\n")) !== -1; incoming = incoming.slice(cut + 1)) receive(incoming.slice(0, cut));
});
process.stdin.on("end", () => {
  receive(incoming);
  shutdown();
});
process.stdin.on("error", shutdown);
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
// Said once, and never the folder's path: a relay that falls back on the shared folder must not do it in silence.
if (dataDir() !== process.env.CLAUDE_PLUGIN_DATA) {
  log(`CLAUDE_PLUGIN_DATA is ${process.env.CLAUDE_PLUGIN_DATA ? "not usable (unresolved or not absolute)" : "not set"}: using the shared data folder under the home folder`);
}
if (ENDPOINT.overridden) log("RELAY_URL names another address than the user's settings file: the one of the file is used");
log(`ready: project "${PROJECT}"${configured ? `, polling ${BASE} every ${POLL_MS / 1000} s` : ""}`);
