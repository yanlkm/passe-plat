// Relay and hook forwarder against a fake Worker. Run: node --test "plugin/test/*.test.mjs"
import test, { before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ISOLATE } from "./helpers/isolate.mjs";

const root = fileURLToPath(new URL("..", import.meta.url));
const TOKEN = "tok-test";
let fake, base;
const calls = []; // { path, auth, body }
const queue = { instructions: [], verdicts: [] };
let permissionStatus = 0; // HTTP status the fake Worker answers to /permission-request (0: 204, as a Worker that took it)
// The relay keeps a starting point per injected instruction in the plugin's data folder: never the real one here.
const dataDir = mkdtempSync(join(tmpdir(), "passe-plat-test-data-"));
// The shared data folder is under the home folder: the tests get a home of their own, and hand it to every child.
process.env.HOME = process.env.USERPROFILE = mkdtempSync(join(dataDir, "home-"));
const HOME = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE };

before(async () => {
  fake = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (d) => (raw += d)).on("end", () => {
      const auth = req.headers.authorization;
      let body = null;
      try { body = JSON.parse(raw); } catch {}
      calls.push({ path: req.url, auth, body, raw });
      if (auth !== `Bearer ${TOKEN}`) return res.writeHead(401).end();
      if (req.url === "/pull") {
        res.setHeader("content-type", "application/json");
        return res.end(JSON.stringify({ instructions: queue.instructions.splice(0), verdicts: queue.verdicts.splice(0) }));
      }
      if (req.url === "/permission-request" && permissionStatus) return res.writeHead(permissionStatus).end();
      res.writeHead(204).end();
    });
  });
  await new Promise((r) => fake.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${fake.address().port}`;
});
after(() => (fake.close(), rmSync(dataDir, { recursive: true, force: true })));

// What every pull carries besides the project and the session: the protocol level and the confirmations.
const NOTHING_TO_CONFIRM = { proto: 2, ack: { instructions: [], verdicts: [] } };

const until = async (fn, what) => {
  for (let i = 0; i < 100; i++) {
    const v = fn();
    if (v) return v;
    await new Promise((r) => setTimeout(r, 30));
  }
  assert.fail(`timeout: ${what}`);
};

function relay(env = {}) {
  const child = spawn("node", [...ISOLATE, `${root}server/relay.mjs`], {
    env: { PATH: process.env.PATH, ...HOME, RELAY_URL: base, RELAY_HOOK_TOKEN: TOKEN, RELAY_POLL_MS: "100", CLAUDE_PROJECT_DIR: "/home/u/Work/MonProjet", CLAUDE_PLUGIN_DATA: dataDir, ...env },
    stdio: ["pipe", "pipe", "pipe"],
  });
  const out = [];
  let stderr = "";
  createInterface({ input: child.stdout }).on("line", (l) => out.push(JSON.parse(l))); // every stdout line must be JSON-RPC
  child.stderr.on("data", (d) => (stderr += d));
  const send = (m) => child.stdin.write(JSON.stringify({ jsonrpc: "2.0", ...m }) + "\n");
  let id = 0;
  const request = async (method, params) => {
    const mine = ++id;
    send({ id: mine, method, params });
    return until(() => out.find((m) => m.id === mine), `response to ${method}`);
  };
  return { child, out, send, request, stderr: () => stderr, stop: () => new Promise((r) => (child.on("exit", r), child.stdin.end())) };
}

test("relay: handshake refuses the 2026-07-28 revision and declares both channel capabilities", async () => {
  const r = relay();
  const init = (await r.request("initialize", { protocolVersion: "2026-07-28", capabilities: {}, clientInfo: { name: "t", version: "0" } })).result;
  assert.equal(init.protocolVersion, "2025-11-25");
  assert.deepEqual(init.capabilities.experimental, { "claude/channel": {}, "claude/channel/permission": {} });
  assert.match(init.instructions, /RAPPORT FINAL/);
  const older = relay();
  assert.equal((await older.request("initialize", { protocolVersion: "2025-06-18" })).result.protocolVersion, "2025-06-18");
  assert.deepEqual((await r.request("tools/list")).result.tools.map((t) => t.name), ["bind_session"]);
  assert.equal((await r.request("nope/nope")).error.code, -32601);
  await r.stop();
  await older.stop();
});

test("relay: polls by project, then by session once bound; instruction becomes a channel event", async () => {
  calls.length = 0;
  const r = relay();
  await r.request("initialize", { protocolVersion: "2025-11-25" });
  r.send({ method: "notifications/initialized" });
  const first = await until(() => calls.find((c) => c.path === "/pull"), "first poll");
  assert.deepEqual(first.body, { project: "MonProjet", hold: true, ...NOTHING_TO_CONFIRM }, "mode unknown before the first prompt: hold");
  assert.equal(first.auth, `Bearer ${TOKEN}`);

  await r.request("tools/call", { name: "bind_session", arguments: { session_id: "${session_id}" } });
  const bound = await r.request("tools/call", { name: "bind_session", arguments: { session_id: "sess-1234-abcd", permission_mode: "default" } });
  assert.deepEqual(bound.result.content, [{ type: "text", text: "{}" }]);
  queue.instructions.push({ id: 7, text: "fais ceci" });
  const ev = await until(() => r.out.find((m) => m.method === "notifications/claude/channel"), "channel event");
  assert.deepEqual(ev.params, { content: "fais ceci", meta: { instruction: "7" } });
  // the pull right after the one that brought the instruction confirms it; the next one has nothing left to confirm
  const confirming = await until(() => calls.find((c) => c.body?.ack?.instructions?.length), "confirmation");
  assert.deepEqual(confirming.body, { project: "MonProjet", session_id: "sess-1234-abcd", proto: 2, ack: { instructions: [7], verdicts: [] } });
  await until(() => calls.indexOf(confirming) < calls.length - 1, "a pull after the confirmation");
  assert.deepEqual(calls.at(-1).body, { project: "MonProjet", session_id: "sess-1234-abcd", ...NOTHING_TO_CONFIRM });
  assert.ok(!calls.some((c) => c.body?.session_id?.includes("$")), "an unresolved placeholder is never used as a session id");
  await r.stop();
});

test("relay: permission request goes to the Worker; only a verdict for a relayed id comes back", async () => {
  calls.length = 0;
  const r = relay();
  await r.request("initialize", { protocolVersion: "2025-11-25" });
  r.send({ method: "notifications/initialized" });
  await r.request("tools/call", { name: "bind_session", arguments: { session_id: "sess-p", permission_mode: "acceptEdits" } });
  r.send({ method: "notifications/claude/channel/permission_request", params: { request_id: "abcde", tool_name: "Bash", description: "List files", input_preview: '{"command":"ls"}' } });
  const req = await until(() => calls.find((c) => c.path === "/permission-request"), "relayed request");
  assert.deepEqual(req.body, { project: "MonProjet", session_id: "sess-p", request_id: "abcde", tool_name: "Bash", description: "List files", input_preview: '{"command":"ls"}' });
  queue.verdicts.push({ request_id: "zzzzz", behavior: "allow" }, { request_id: "abcde", behavior: "deny" });
  const verdict = await until(() => r.out.find((m) => m.method === "notifications/claude/channel/permission"), "verdict");
  assert.deepEqual(verdict.params, { request_id: "abcde", behavior: "deny" });
  queue.verdicts.push({ request_id: "abcde", behavior: "allow" });
  await new Promise((res) => setTimeout(res, 400));
  assert.equal(r.out.filter((m) => m.method === "notifications/claude/channel/permission").length, 1, "an id is answered once, unknown ids never");
  await r.stop();
});

test("relay: a permission request whose answer is lost still gets its verdict passed on; a clear 4xx does not", async () => {
  calls.length = 0;
  const r = relay();
  await r.request("initialize", { protocolVersion: "2025-11-25" });
  r.send({ method: "notifications/initialized" });
  await r.request("tools/call", { name: "bind_session", arguments: { session_id: "sess-lost", permission_mode: "default" } });
  const verdicts = () => r.out.filter((m) => m.method === "notifications/claude/channel/permission").map((m) => m.params);
  const ask = async (request_id) => {
    const before = calls.length;
    r.send({ method: "notifications/claude/channel/permission_request", params: { request_id, tool_name: "Bash", description: "d", input_preview: "{}" } });
    await until(() => calls.slice(before).find((c) => c.path === "/permission-request" && c.body.request_id === request_id), `request ${request_id} posted`);
  };
  try {
    // The Worker recorded the request, but its answer was a 5xx (or never came): the verdict must still go through.
    permissionStatus = 500;
    await ask("lostA");
    await until(() => /permission lostA maybe not relayed, a verdict is still awaited: HTTP 500/.test(r.stderr()), "the doubt is logged");
    queue.verdicts.push({ request_id: "lostA", behavior: "allow" });
    await until(() => verdicts().length === 1, "verdict of a request whose answer was lost");
    assert.deepEqual(verdicts(), [{ request_id: "lostA", behavior: "allow" }]);
    // A clear refusal: the Worker recorded nothing, a verdict under that id is not this relay's to pass on.
    for (const status of [400, 401, 404]) {
      permissionStatus = status;
      await ask(`no${status}`);
      await until(() => new RegExp(`permission no${status} not relayed: HTTP ${status}`).test(r.stderr()), `refusal ${status} logged`);
      queue.verdicts.push({ request_id: `no${status}`, behavior: "allow" });
    }
    await until(() => calls.filter((c) => c.path === "/pull" && c.body?.ack?.verdicts?.includes("no404")).length, "the refused verdicts were received and confirmed");
    assert.deepEqual(verdicts(), [{ request_id: "lostA", behavior: "allow" }], "nothing passed on for a request the Worker refused");
    // A verdict is passed on once, here too.
    queue.verdicts.push({ request_id: "lostA", behavior: "deny" });
    await new Promise((res) => setTimeout(res, 400));
    assert.equal(verdicts().length, 1);
  } finally {
    permissionStatus = 0;
    await r.stop(); // also when an assertion failed: a relay left running would keep this file from ending
  }
});

test("version: the manifest and the relay announce the same one, 2.2.3", async () => {
  const manifest = JSON.parse(readFileSync(`${root}.claude-plugin/plugin.json`, "utf8"));
  const r = relay();
  const { serverInfo } = (await r.request("initialize", { protocolVersion: "2025-11-25" })).result;
  await r.stop();
  assert.deepEqual(serverInfo, { name: manifest.name, version: manifest.version });
  assert.equal(manifest.version, "2.2.3");
  // the marketplace entry, when it states a version, states the same
  const market = JSON.parse(readFileSync(`${root}../.claude-plugin/marketplace.json`, "utf8"));
  for (const entry of market.plugins.filter((p) => p.name === manifest.name)) if (entry.version !== undefined) assert.equal(entry.version, manifest.version);
});

test("relay: unconfigured or refused token -> stays up, logs on stderr only", async () => {
  calls.length = 0;
  const idle = relay({ RELAY_URL: "" });
  await idle.request("initialize", { protocolVersion: "2025-11-25" });
  idle.send({ method: "notifications/initialized" });
  const bad = relay({ RELAY_HOOK_TOKEN: "wrong" });
  await bad.request("initialize", { protocolVersion: "2025-11-25" });
  bad.send({ method: "notifications/initialized" });
  await until(() => /hook token refused/.test(bad.stderr()), "401 logged");
  assert.match(idle.stderr(), /not configured/);
  assert.equal((await idle.request("ping")).result !== undefined, true);
  assert.ok(!bad.stderr().includes("wrong") && !bad.stderr().includes(TOKEN), "no token in logs");
  await idle.stop();
  await bad.stop();
});

test("relay: never injects in bypassPermissions or in an unknown mode, even if the Worker hands an instruction over", async () => {
  calls.length = 0;
  const r = relay();
  await r.request("initialize", { protocolVersion: "2025-11-25" });
  r.send({ method: "notifications/initialized" });
  const events = () => r.out.filter((m) => m.method === "notifications/claude/channel");
  const settle = async (n = 3) => { const c = calls.length; await until(() => calls.length >= c + n, "polls"); };

  // the fake Worker ignores `hold` and hands instructions over anyway: the relay is the last barrier
  queue.instructions.push({ id: 1, text: "unknown mode" });
  await settle();
  for (const pm of ["${permission_mode}", "", "bypassPermissions"]) {
    await r.request("tools/call", { name: "bind_session", arguments: { session_id: "sess-b", permission_mode: pm } });
    queue.instructions.push({ id: 2, text: `mode ${pm}` });
    await settle();
    assert.equal(calls.at(-1).body.hold, true, `« ${pm} » must hold`);
  }
  assert.deepEqual(events(), []);
  assert.match(r.stderr(), /holding instructions: permission mode is bypassPermissions/);

  await r.request("tools/call", { name: "bind_session", arguments: { session_id: "sess-b", permission_mode: "default" } });
  queue.instructions.push({ id: 3, text: "safe again" });
  await until(() => events().length, "delivery once back in a safe mode");
  assert.deepEqual(events().map((e) => e.params.content), ["safe again"]);
  assert.equal(calls.at(-1).body.hold, undefined);

  await r.request("tools/call", { name: "bind_session", arguments: { session_id: "sess-b", permission_mode: "bypassPermissions" } });
  queue.instructions.push({ id: 4, text: "bypass again" });
  await settle();
  assert.equal(events().length, 1);
  await r.stop();
});

const forward = (route, input, env) =>
  new Promise((resolve) => {
    const c = spawn("node", [...ISOLATE, `${root}hooks/forward.mjs`, route], { env: { PATH: process.env.PATH, ...HOME, CLAUDE_PLUGIN_DATA: dataDir, ...env }, stdio: ["pipe", "pipe", "pipe"] });
    let out = "";
    c.stdout.on("data", (d) => (out += d));
    c.stderr.on("data", (d) => (out += d));
    c.on("exit", (code) => resolve({ code, out }));
    c.stdin.end(input);
  });

test("forwarder: posts the event with sent_at as its one extra field, with the plugin's token; silent and exit 0 on any failure", async () => {
  calls.length = 0;
  const env = { CLAUDE_PLUGIN_OPTION_RELAY_URL: base, CLAUDE_PLUGIN_OPTION_HOOK_TOKEN: TOKEN };
  const event = JSON.stringify({ session_id: "s1", cwd: "/x/p", hook_event_name: "Stop", last_assistant_message: "RAPPORT FINAL é", background_tasks: [{ status: "running" }] });
  /** The call carries `sent_at`, a time between `from` and now, appended last; the rest is `expected`, byte for byte. */
  const stamped = (call, expected, from) => {
    const { sent_at } = call.body;
    assert.ok(Number.isInteger(sent_at) && sent_at >= from && sent_at <= Date.now(), `sent_at ${sent_at} is this machine's clock, in milliseconds`);
    assert.equal(call.raw, JSON.stringify({ ...expected, sent_at }), "nothing else changed, and the field comes last");
  };
  let t0 = Date.now();
  const ok = await forward("hook/idle", event, { ...env, CLAUDE_PLUGIN_OPTION_RELAY_URL: `${base}/` });
  assert.deepEqual(ok, { code: 0, out: "" });
  assert.equal(calls[0].path, "/hook/idle");
  stamped(calls[0], JSON.parse(event), t0);
  t0 = Date.now();
  const withDir = await forward("hook", event, { ...env, CLAUDE_PROJECT_DIR: "/home/u/Racine" });
  assert.deepEqual(withDir, { code: 0, out: "" });
  stamped(calls[1], { ...JSON.parse(event), project_dir: "/home/u/Racine" }, t0); // the project folder travels with the event
  const garbage = await forward("hook", "pas du json", { ...env, CLAUDE_PROJECT_DIR: "/x" });
  assert.deepEqual(garbage, { code: 0, out: "" });
  assert.equal(calls[2].raw, "pas du json");
  for (const bad of [{}, { ...env, CLAUDE_PLUGIN_OPTION_HOOK_TOKEN: "wrong" }, { CLAUDE_PLUGIN_OPTION_RELAY_URL: "http://127.0.0.1:9", CLAUDE_PLUGIN_OPTION_HOOK_TOKEN: TOKEN }]) {
    assert.deepEqual(await forward("hook", event, bad), { code: 0, out: "" });
  }
  const dbg = await forward("hook", event, { PASSE_PLAT_DEBUG: "1", ...env, CLAUDE_PLUGIN_OPTION_HOOK_TOKEN: "wrong" });
  assert.match(dbg.out, /HTTP 401/);
  assert.ok(!dbg.out.includes("wrong"));
});

test("forwarder: sent_at on every route and every event the hooks forward; a body that is not an object is left alone", async () => {
  const env = { CLAUDE_PLUGIN_OPTION_RELAY_URL: base, CLAUDE_PLUGIN_OPTION_HOOK_TOKEN: TOKEN };
  const { hooks } = JSON.parse(readFileSync(`${root}hooks/hooks.json`, "utf8"));
  // every (event, route) pair the hooks file sends through forward.mjs
  const forwarded = Object.entries(hooks).flatMap(([name, groups]) =>
    groups.flatMap((g) => g.hooks).filter((h) => h.args?.[0]?.endsWith("/forward.mjs")).map((h) => [name, h.args[1]]));
  assert.deepEqual([...new Set(forwarded.map(([, route]) => route))].sort(), ["hook", "hook/idle", "hook/permission"]);
  for (const [name, route] of forwarded) {
    for (const dir of [undefined, "/home/u/Racine"]) {
      calls.length = 0;
      const event = { session_id: `sess-stamp-${name}`, hook_event_name: name, cwd: "/x/p", prompt: "é <b>\\" };
      const t0 = Date.now();
      assert.deepEqual(await forward(route, JSON.stringify(event), { ...env, ...(dir ? { CLAUDE_PROJECT_DIR: dir } : {}) }), { code: 0, out: "" });
      assert.equal(calls.length, 1, `${name} -> ${route}: one request`);
      assert.equal(calls[0].path, `/${route}`);
      const { sent_at, ...rest } = calls[0].body;
      assert.ok(Number.isInteger(sent_at) && sent_at >= t0 && sent_at <= Date.now(), `${name} -> ${route}: sent_at ${sent_at}`);
      assert.deepEqual(rest, { ...event, ...(dir ? { project_dir: dir } : {}) });
      assert.equal(calls[0].raw, JSON.stringify({ ...event, ...(dir ? { project_dir: dir } : {}), sent_at }));
    }
  }
  // an event that already has a field of that name: the hook's own clock wins, nothing else moves
  calls.length = 0;
  await forward("hook", JSON.stringify({ session_id: "s", hook_event_name: "Stop", sent_at: 5 }), env);
  assert.ok(calls[0].body.sent_at > 5);
  // JSON that is not an object cannot carry a field: forwarded as it came
  for (const raw of ["[1,2]", "42", '"text"', "null"]) {
    calls.length = 0;
    assert.deepEqual(await forward("hook", raw, env), { code: 0, out: "" });
    assert.equal(calls[0].raw, raw);
  }
});

test("manifest: hooks file is wrapped, every hook points at a file that exists, server names agree", () => {
  const manifest = JSON.parse(readFileSync(`${root}.claude-plugin/plugin.json`, "utf8"));
  const { hooks } = JSON.parse(readFileSync(`${root}hooks/hooks.json`, "utf8"));
  assert.deepEqual(Object.keys(hooks).sort(), ["Interrupt", "Notification", "PostToolUse", "PostToolUseFailure", "SessionEnd", "Stop", "StopFailure", "UserPromptSubmit"]);
  const all = Object.values(hooks).flat().flatMap((g) => g.hooks);
  for (const h of all.filter((h) => h.type === "command")) {
    assert.equal(h.command, "node");
    readFileSync(h.args[0].replace("${CLAUDE_PLUGIN_ROOT}/", root));
  }
  const bind = all.filter((h) => h.type === "mcp_tool");
  assert.equal(bind.length, 1);
  assert.equal(bind[0].server, `plugin:${manifest.name}:${Object.keys(manifest.mcpServers)[0]}`);
  assert.equal(manifest.channels[0].server, Object.keys(manifest.mcpServers)[0]);
  readFileSync(manifest.mcpServers.relay.args[0].replace("${CLAUDE_PLUGIN_ROOT}/", root));
  assert.equal(manifest.userConfig.hook_token.sensitive, true);
});
