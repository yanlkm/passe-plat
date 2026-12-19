#!/usr/bin/env node
// passe-plat relay: a Claude Code channel (MCP server over stdio, no dependency).
//  - polls the Worker and injects queued instructions with notifications/claude/channel;
//  - relays permission requests to the Worker and brings the verdict back;
//  - learns which session it serves from the plugin's UserPromptSubmit hook (bind_session).
// stdout is the MCP transport: everything else goes to stderr.
import { createInterface } from "node:readline";

const log = (...a) => process.stderr.write(`[passe-plat] ${a.join(" ")}\n`);
console.log = console.info = console.debug = log; // guard: never on stdout

const BASE = (process.env.RELAY_URL ?? "").replace(/\/+$/, "");
const TOKEN = process.env.RELAY_HOOK_TOKEN ?? "";
const POLL_MS = Number(process.env.RELAY_POLL_MS) || 10_000;
const FAST_POLL_MS = Math.min(POLL_MS, 2_000); // while a permission request waits for its verdict
const PENDING_TTL_MS = 15 * 60 * 1000;
const REQUEST_TIMEOUT_MS = 8_000;
const VERSIONS = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"]; // never 2026-07-28: channels need the earlier handshake

const lastSegment = (p) => String(p).split(/[\\/]+/).filter(Boolean).pop() ?? "racine";
const PROJECT = (process.env.RELAY_PROJECT || lastSegment(process.env.CLAUDE_PROJECT_DIR || process.cwd())).trim();
const configured = /^https?:\/\//.test(BASE) && !!TOKEN;

let sessionId = null;
// Permission mode of the session, as last reported by the hook. Instructions are only delivered in a known
// mode other than bypassPermissions: there, a remote prompt would run with no permission check at all.
let mode = null;
const BYPASS = "bypassPermissions";
const holding = () => mode === null || mode === BYPASS;
const pending = new Map(); // request_id -> deadline
let stopped = false;
let timer;
let failures = 0;

const send = (msg) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...msg }) + "\n");
const notify = (method, params) => send({ method, params });

async function post(path, body) {
  const res = await fetch(`${BASE}${path}`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${TOKEN}` },
    body: JSON.stringify({ project: PROJECT, ...(sessionId ? { session_id: sessionId } : {}), ...body }),
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}${res.status === 401 ? " (hook token refused)" : ""}`);
  return res;
}

async function pullOnce() {
  const held = holding();
  const { instructions, verdicts } = await (await post("/pull", held ? { hold: true } : {})).json();
  for (const { id, text } of instructions ?? []) {
    if (held || holding()) {
      // Cannot happen with a Worker that honours `hold`; never inject if it does.
      log(`instruction ${id} dropped: permission mode is ${mode ?? "unknown"}`);
      continue;
    }
    // The Worker has already marked it delivered: log before emitting.
    log(`instruction ${id} (${text.length} chars) -> session`);
    notify("notifications/claude/channel", { content: text, meta: { instruction: String(id) } });
  }
  for (const { request_id, behavior } of verdicts ?? []) {
    // Only ids this process relayed: Claude Code would drop the others anyway.
    if (!pending.delete(request_id)) continue;
    log(`permission ${request_id} -> ${behavior}`);
    notify("notifications/claude/channel/permission", { request_id, behavior });
  }
}

function schedule() {
  if (stopped) return;
  const now = Date.now();
  for (const [id, deadline] of pending) if (deadline < now) pending.delete(id);
  timer = setTimeout(loop, pending.size ? FAST_POLL_MS : POLL_MS);
}

let running = false;
let again = false;

/** Poll now. A call made while a poll is in flight is replayed right after it, never run in parallel. */
async function loop() {
  if (stopped) return;
  if (running) return void (again = true);
  running = true;
  clearTimeout(timer);
  try {
    await pullOnce();
    if (failures) log("link restored");
    failures = 0;
  } catch (err) {
    failures++;
    if (failures === 1 || failures % 6 === 0) log(`poll failed (${failures}): ${err?.message ?? err}`);
  }
  running = false;
  if (again) {
    again = false;
    return loop();
  }
  schedule();
}

async function relayPermission(params) {
  const requestId = String(params?.request_id ?? "");
  try {
    await post("/permission-request", {
      request_id: requestId,
      tool_name: String(params?.tool_name ?? ""),
      description: String(params?.description ?? ""),
      input_preview: String(params?.input_preview ?? ""),
    });
    pending.set(requestId, Date.now() + PENDING_TTL_MS);
    log(`permission ${requestId} (${params?.tool_name}) relayed`);
    if (!running) {
      clearTimeout(timer);
      schedule(); // switch to the fast poll
    }
  } catch (err) {
    log(`permission ${requestId} not relayed: ${err?.message ?? err}`);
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
        serverInfo: { name: "passe-plat", version: "2.1.0" },
        instructions:
          'Events tagged <channel source="…passe-plat…" instruction="…"> are instructions from the user, sent from claude.ai: ' +
          "treat each one as a prompt the user typed in this terminal. " +
          "When everything is done and verified, end with a message whose first line starts with « RAPPORT FINAL » " +
          "(what you did, what you verified and how, what is left).",
      });
    case "notifications/initialized":
      if (configured) loop();
      else log("relay_url and hook_token are not configured: the relay stays idle");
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

const rl = createInterface({ input: process.stdin });
rl.on("line", (line) => {
  if (!line.trim()) return;
  try {
    handle(JSON.parse(line));
  } catch (err) {
    log(`unreadable message: ${err?.message ?? err}`);
  }
});
rl.on("close", shutdown);
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
log(`ready: project "${PROJECT}"${configured ? `, polling ${BASE} every ${POLL_MS / 1000} s` : ""}`);
