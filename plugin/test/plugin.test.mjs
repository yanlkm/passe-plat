// Relay and hook forwarder against a fake Worker. Run: node --test plugin/test/
import test, { before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { readFileSync } from "node:fs";

const root = fileURLToPath(new URL("..", import.meta.url));
const TOKEN = "tok-test";
let fake, base;
const calls = []; // { path, auth, body }
const queue = { instructions: [], verdicts: [] };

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
      res.writeHead(204).end();
    });
  });
  await new Promise((r) => fake.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${fake.address().port}`;
});
after(() => fake.close());

const until = async (fn, what) => {
  for (let i = 0; i < 100; i++) {
    const v = fn();
    if (v) return v;
    await new Promise((r) => setTimeout(r, 30));
  }
  assert.fail(`timeout: ${what}`);
};

function relay(env = {}) {
  const child = spawn("node", [`${root}server/relay.mjs`], {
    env: { PATH: process.env.PATH, RELAY_URL: base, RELAY_HOOK_TOKEN: TOKEN, RELAY_POLL_MS: "100", CLAUDE_PROJECT_DIR: "/home/u/Work/MonProjet", ...env },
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
  assert.deepEqual(first.body, { project: "MonProjet", hold: true }, "mode unknown before the first prompt: hold");
  assert.equal(first.auth, `Bearer ${TOKEN}`);

  await r.request("tools/call", { name: "bind_session", arguments: { session_id: "${session_id}" } });
  const bound = await r.request("tools/call", { name: "bind_session", arguments: { session_id: "sess-1234-abcd", permission_mode: "default" } });
  assert.deepEqual(bound.result.content, [{ type: "text", text: "{}" }]);
  queue.instructions.push({ id: 7, text: "fais ceci" });
  const ev = await until(() => r.out.find((m) => m.method === "notifications/claude/channel"), "channel event");
  assert.deepEqual(ev.params, { content: "fais ceci", meta: { instruction: "7" } });
  assert.deepEqual(calls.at(-1).body, { project: "MonProjet", session_id: "sess-1234-abcd" });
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
    const c = spawn("node", [`${root}hooks/forward.mjs`, route], { env: { PATH: process.env.PATH, ...env }, stdio: ["pipe", "pipe", "pipe"] });
    let out = "";
    c.stdout.on("data", (d) => (out += d));
    c.stderr.on("data", (d) => (out += d));
    c.on("exit", (code) => resolve({ code, out }));
    c.stdin.end(input);
  });

test("forwarder: posts the event verbatim with the plugin's token; silent and exit 0 on any failure", async () => {
  calls.length = 0;
  const event = JSON.stringify({ session_id: "s1", cwd: "/x/p", hook_event_name: "Stop", last_assistant_message: "RAPPORT FINAL é", background_tasks: [{ status: "running" }] });
  const ok = await forward("hook/idle", event, { CLAUDE_PLUGIN_OPTION_RELAY_URL: `${base}/`, CLAUDE_PLUGIN_OPTION_HOOK_TOKEN: TOKEN });
  assert.deepEqual(ok, { code: 0, out: "" });
  assert.equal(calls[0].path, "/hook/idle");
  assert.equal(calls[0].raw, event);
  const withDir = await forward("hook", event, { CLAUDE_PLUGIN_OPTION_RELAY_URL: base, CLAUDE_PLUGIN_OPTION_HOOK_TOKEN: TOKEN, CLAUDE_PROJECT_DIR: "/home/u/Racine" });
  assert.deepEqual(withDir, { code: 0, out: "" });
  assert.deepEqual(calls[1].body, { ...JSON.parse(event), project_dir: "/home/u/Racine" }, "the project folder travels with the event");
  const garbage = await forward("hook", "pas du json", { CLAUDE_PLUGIN_OPTION_RELAY_URL: base, CLAUDE_PLUGIN_OPTION_HOOK_TOKEN: TOKEN, CLAUDE_PROJECT_DIR: "/x" });
  assert.deepEqual(garbage, { code: 0, out: "" });
  assert.equal(calls[2].raw, "pas du json");
  for (const env of [{}, { CLAUDE_PLUGIN_OPTION_RELAY_URL: base, CLAUDE_PLUGIN_OPTION_HOOK_TOKEN: "wrong" }, { CLAUDE_PLUGIN_OPTION_RELAY_URL: "http://127.0.0.1:9", CLAUDE_PLUGIN_OPTION_HOOK_TOKEN: TOKEN }]) {
    assert.deepEqual(await forward("hook", event, env), { code: 0, out: "" });
  }
  const dbg = await forward("hook", event, { PASSE_PLAT_DEBUG: "1", CLAUDE_PLUGIN_OPTION_RELAY_URL: base, CLAUDE_PLUGIN_OPTION_HOOK_TOKEN: "wrong" });
  assert.match(dbg.out, /HTTP 401/);
  assert.ok(!dbg.out.includes("wrong"));
});

test("manifest: hooks file is wrapped, every hook points at a file that exists, server names agree", () => {
  const manifest = JSON.parse(readFileSync(`${root}.claude-plugin/plugin.json`, "utf8"));
  const { hooks } = JSON.parse(readFileSync(`${root}hooks/hooks.json`, "utf8"));
  assert.deepEqual(Object.keys(hooks).sort(), ["Interrupt", "Notification", "SessionEnd", "Stop", "StopFailure", "UserPromptSubmit"]);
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
