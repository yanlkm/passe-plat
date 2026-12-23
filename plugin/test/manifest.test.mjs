// The plugin as Claude Code runs it: the relay is started with the command, arguments and environment that the
// real .claude-plugin/plugin.json declares, the hooks are the ones the real hooks/hooks.json lists, and a whole
// remote turn must end with complete light evidence in the Stop the fake Worker receives.
//
// What Claude Code does is played as it was observed (2.1.355): it exports CLAUDE_PLUGIN_ROOT, CLAUDE_PLUGIN_DATA
// and CLAUDE_PROJECT_DIR to the relay and to the hooks, it replaces ${CLAUDE_PLUGIN_ROOT} and ${user_config.*}
// in the manifest, and it hands any other ${...} of the server's environment over as it is written, over its
// own export. Run: node --test "plugin/test/*.test.mjs"
import test, { before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { execFileSync, spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ISOLATE } from "./helpers/isolate.mjs";
import { NO_START_NOTE, loadRecord, paths, recordInjection, sharedDataDir, turnStart } from "../lib/evidence.mjs";

const root = fileURLToPath(new URL("..", import.meta.url)).replace(/[\\/]$/, "");
const manifest = JSON.parse(readFileSync(join(root, ".claude-plugin", "plugin.json"), "utf8"));
const hooksFile = JSON.parse(readFileSync(join(root, "hooks", "hooks.json"), "utf8"));
const TOKEN = "tok-manifest";
const scratch = mkdtempSync(join(tmpdir(), "passe-plat-manifest-"));
let counter = 0;
const dir = (name) => {
  const d = join(scratch, `${name}-${++counter}`);
  mkdirSync(d, { recursive: true });
  return d;
};

let fake, base;
const calls = [];
const queue = [];
before(async () => {
  fake = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (d) => (raw += d)).on("end", () => {
      let body = null;
      try { body = JSON.parse(raw); } catch {}
      calls.push({ path: req.url, body });
      if (req.headers.authorization !== `Bearer ${TOKEN}`) return res.writeHead(401).end();
      if (req.url === "/pull") {
        res.setHeader("content-type", "application/json");
        return res.end(JSON.stringify({ instructions: body?.hold ? [] : queue.splice(0), verdicts: [] }));
      }
      res.writeHead(204).end();
    });
  });
  await new Promise((r) => fake.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${fake.address().port}`;
});
const children = new Set();
after(() => {
  for (const child of children) child.kill();
  fake.close();
  rmSync(scratch, { recursive: true, force: true });
});

const until = async (fn, what) => {
  for (let i = 0; i < 200; i++) {
    const v = fn();
    if (v) return v;
    await new Promise((r) => setTimeout(r, 30));
  }
  assert.fail(`timeout: ${what}`);
};
const git = (cwd, ...args) =>
  execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@localhost", "-c", "commit.gpgsign=false", ...args], { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });

/** What Claude Code replaces in the manifest. Anything else between ${ and } stays as it is written. */
const resolve = (text, vars) => String(text).replace(/\$\{([^}]+)\}/g, (whole, name) => (name in vars ? vars[name] : whole));
const resolveAll = (value, vars) =>
  typeof value === "string" ? resolve(value, vars) : Array.isArray(value) ? value.map((v) => resolveAll(v, vars)) : value && typeof value === "object" ? Object.fromEntries(Object.entries(value).map(([k, v]) => [k, resolveAll(v, vars)])) : value;

/**
 * One session of Claude Code with the plugin, on a fresh repository.
 * `relayData` / `hookData`: the CLAUDE_PLUGIN_DATA Claude Code exports to each side (undefined: none).
 * `serverEnv`: entries added to the environment the manifest declares for the relay.
 */
async function session({ relayData, hookData, serverEnv = {}, relayRuns = true }) {
  const project = dir("repo");
  git(project, "init", "-q", "-b", "master");
  writeFileSync(join(project, "a.txt"), "one\ntwo\n");
  git(project, "add", "-A");
  git(project, "commit", "-q", "-m", "first");
  const home = dir("home");
  const sid = `sess-manifest-${++counter}`;
  const config = { "user_config.relay_url": base, "user_config.hook_token": TOKEN, CLAUDE_PLUGIN_ROOT: root };
  const exported = (data) => ({
    PATH: process.env.PATH, HOME: home, USERPROFILE: home, CLAUDE_PLUGIN_ROOT: root, CLAUDE_PROJECT_DIR: project,
    ...(data === undefined ? {} : { CLAUDE_PLUGIN_DATA: data }),
  });
  const hookEnv = { ...exported(hookData), CLAUDE_PLUGIN_OPTION_RELAY_URL: base, CLAUDE_PLUGIN_OPTION_HOOK_TOKEN: TOKEN };

  // The relay, from the manifest.
  const server = manifest.mcpServers.relay;
  let child, send, request;
  const out = [];
  if (relayRuns) {
    const env = { ...exported(relayData), RELAY_POLL_MS: "100", ...resolveAll({ ...server.env, ...serverEnv }, config) };
    child = spawn(server.command === "node" ? process.execPath : server.command, [...ISOLATE, ...resolveAll(server.args, config)], { env, stdio: ["pipe", "pipe", "pipe"] });
    children.add(child);
    child.on("exit", () => children.delete(child));
    createInterface({ input: child.stdout }).on("line", (l) => out.push(JSON.parse(l)));
    send = (m) => child.stdin.write(JSON.stringify({ jsonrpc: "2.0", ...m }) + "\n");
    let id = 0;
    request = async (method, params) => {
      const mine = ++id;
      send({ id: mine, method, params });
      return until(() => out.find((m) => m.id === mine), `response to ${method}`);
    };
    await request("initialize", { protocolVersion: "2025-11-25" });
    send({ method: "notifications/initialized" });
  }

  /** Every hook hooks.json lists for this event, in order: command hooks as processes, mcp_tool hooks on the relay. */
  const fire = async (event, toolName) => {
    const vars = { ...config, session_id: sid, permission_mode: "default" };
    for (const group of hooksFile.hooks[event.hook_event_name] ?? []) {
      if (group.matcher && !new RegExp(`^(?:${group.matcher})$`).test(toolName ?? event.matcher_value ?? "")) continue;
      for (const h of group.hooks) {
        if (h.type === "mcp_tool") {
          if (relayRuns) await request("tools/call", { name: h.tool, arguments: resolveAll(h.input, vars) });
          continue;
        }
        assert.equal(h.type, "command");
        const result = await new Promise((done) => {
          const c = spawn(h.command === "node" ? process.execPath : h.command, [...ISOLATE, ...resolveAll(h.args, vars)], { env: hookEnv, stdio: ["pipe", "pipe", "pipe"] });
          let text = "";
          c.stdout.on("data", (d) => (text += d));
          c.stderr.on("data", (d) => (text += d));
          c.on("exit", (code) => done({ code, text }));
          c.stdin.end(JSON.stringify(event));
        });
        assert.deepEqual(result, { code: 0, text: "" }, `${event.hook_event_name}: ${h.args.at(0)} is silent and exits 0`);
      }
    }
  };
  const prompt = (text) => fire({ session_id: sid, cwd: project, hook_event_name: "UserPromptSubmit", prompt: text });
  const channelPrompt = (n, text) => `<channel source="plugin:passe-plat:relay" instruction="${n}">\n${text}\n</channel>`;

  /** A whole remote turn: injection by the relay, the prompt, one change, one shell command, Stop. Returns the evidence received. */
  const remoteTurn = async (n) => {
    if (relayRuns) {
      queue.push({ id: n, text: "do this" });
      await until(() => out.find((m) => m.method === "notifications/claude/channel" && m.params.meta.instruction === String(n)), `instruction ${n} on the channel`);
    }
    await prompt(channelPrompt(n, "do this"));
    writeFileSync(join(project, "a.txt"), "one\ntwo\nthree\n");
    await fire({ session_id: sid, cwd: project, hook_event_name: "PostToolUse", tool_name: "Bash", tool_input: { command: "node --test" }, tool_response: { stdout: "" } }, "Bash");
    return endTurn();
  };
  /** The Stop hooks; returns the evidence the Worker received with that Stop (undefined: none). */
  const endTurn = async () => {
    const before = calls.length;
    await fire({ session_id: sid, cwd: project, hook_event_name: "Stop", stop_hook_active: false, last_assistant_message: "RAPPORT FINAL done", background_tasks: [] });
    const stop = calls.slice(before).filter((c) => c.path === "/hook" && c.body?.session_id === sid && c.body.hook_event_name === "Stop").at(-1);
    assert.ok(stop, "the Stop reached the Worker");
    return stop.body.evidence;
  };
  const stop = () => (child ? new Promise((r) => (child.on("exit", r), child.stdin.end())) : null);
  return { project, home, sid, prompt, remoteTurn, endTurn, stop, head: () => git(project, "rev-parse", "HEAD").trim() };
}

/** Complete light evidence of the turn `remoteTurn` plays: every fact, and nothing above light. */
function assertLight(evidence, n, head) {
  assert.ok(evidence, "the Stop carries evidence");
  const { turn_ms, ...rest } = evidence;
  assert.ok(Number.isInteger(turn_ms) && turn_ms >= 0);
  assert.deepEqual(rest, {
    v: 1, instructions: [n], requested: "light", requested_by: { [n]: "light" }, ceiling: "light", applied: "light",
    git: "ok", branch: "master", head_before: head, head_after: head, commits: 0, files_changed: 1, insertions: 1, deletions: 0,
    commands: 1, commands_failed: 0, checks_run: true,
  });
}

test("manifest: no value handed to the relay or to a hook can arrive unresolved", () => {
  // Claude Code replaces these in a server's command, arguments and environment; CLAUDE_PLUGIN_DATA in the
  // environment is not among them (it arrived as the literal text), and the relay gets its own export anyway.
  const known = /^\$\{(CLAUDE_PLUGIN_ROOT|user_config\.[a-z_]+)\}$/;
  for (const [name, server] of Object.entries(manifest.mcpServers)) {
    for (const [key, value] of Object.entries(server.env ?? {})) {
      for (const ref of String(value).match(/\$\{[^}]*\}/g) ?? []) assert.match(ref, known, `mcpServers.${name}.env.${key}`);
      assert.ok(!key.startsWith("CLAUDE_"), `mcpServers.${name}.env.${key}: Claude Code exports its own variables itself`);
    }
    for (const value of [server.command, ...(server.args ?? [])]) {
      for (const ref of String(value).match(/\$\{[^}]*\}/g) ?? []) assert.match(ref, known, `mcpServers.${name}: ${value}`);
    }
  }
  const hookRefs = /^\$\{(CLAUDE_PLUGIN_ROOT|session_id|permission_mode)\}$/;
  for (const groups of Object.values(hooksFile.hooks)) {
    for (const h of groups.flatMap((g) => g.hooks)) {
      for (const value of [h.command, ...(h.args ?? []), ...Object.values(h.input ?? {})]) {
        for (const ref of String(value ?? "").match(/\$\{[^}]*\}/g) ?? []) assert.match(ref, hookRefs, `hook ${h.args?.[0] ?? h.tool}: ${value}`);
      }
    }
  }
});

test("manifest: the relay and the hooks as declared, one remote turn, complete light evidence", async () => {
  const data = dir("data");
  const s = await session({ relayData: data, hookData: data });
  await s.prompt("a first prompt, typed"); // binds the session, as the first prompt of a session does
  assertLight(await s.remoteTurn(41), 41, s.head());
  assert.deepEqual(readdirSync(join(data, "evidence")), [], "the turn is closed: record and log deleted");
  await s.stop();
});

test("data folder: whatever each side is given, the relay and the hooks meet on the same record", async (t) => {
  const literal = "${CLAUDE_PLUGIN_DATA}";
  const cases = [
    // The defect of 2.2.1: the manifest handed the relay the literal text, the hooks got the real folder.
    ["relay unresolved (the 2.2.1 manifest line), hooks resolved", (d) => ({ relayData: d, hookData: d, serverEnv: { CLAUDE_PLUGIN_DATA: literal } })],
    ["relay resolved, hooks unresolved", (d) => ({ relayData: d, hookData: literal })],
    ["relay resolved, hooks without the variable", (d) => ({ relayData: d, hookData: undefined })],
    ["relay without the variable, hooks resolved", (d) => ({ relayData: undefined, hookData: d })],
    ["both unresolved", () => ({ relayData: literal, hookData: literal })],
    ["neither has the variable", () => ({ relayData: undefined, hookData: undefined })],
    ["each has a folder of its own", (d) => ({ relayData: d, hookData: dir("other-data") })],
  ];
  for (const [name, options] of cases) {
    await t.test(name, async () => {
      const s = await session(options(dir("data")));
      await s.prompt("a first prompt, typed");
      assertLight(await s.remoteTurn(52), 52, s.head());
      // a second turn of the same session meets again
      git(s.project, "add", "-A");
      git(s.project, "commit", "-q", "-m", "second");
      const again = await s.remoteTurn(53);
      assert.deepEqual([again.instructions, again.git, again.files_changed, again.commands], [[53], "ok", 0, 1]);
      assert.equal(existsSync(join(s.project, literal)), false, "no folder named after the placeholder");
      await s.stop();
    });
  }
});

test("no starting point for a remote turn: the Stop says so, with the reason, and still counts the commands", async () => {
  // The channel injected an instruction, and nothing was recorded for it anywhere the hooks can see.
  const s = await session({ hookData: dir("data"), relayRuns: false });
  const evidence = await s.remoteTurn(64);
  const { turn_ms, ...rest } = evidence;
  assert.ok(Number.isInteger(turn_ms));
  assert.deepEqual(rest, {
    v: 1, instructions: [64], requested: "light", requested_by: { 64: "light" }, ceiling: "light", applied: "light",
    git: "error", git_note: NO_START_NOTE, commands: 1, commands_failed: 0, checks_run: true,
  });
  assert.ok(NO_START_NOTE.length <= 200 && !/[\r\n]/.test(NO_START_NOTE), "fits the note a Worker in service shows");

  // A prompt the user typed, even one that quotes a tag, starts no such turn: its Stop carries no evidence.
  const typed = await session({ hookData: dir("data"), relayRuns: false });
  await typed.prompt('look at <channel source="plugin:passe-plat:relay" instruction="64"> in the log');
  assert.equal(await typed.endTurn(), undefined);
});

test("pointer: as fresh as the record it names, so the 24-hour sweep never parts a live record from the other side", async () => {
  const home = dir("home");
  const relayEnv = { PATH: process.env.PATH, HOME: home, USERPROFILE: home, CLAUDE_PLUGIN_DATA: dir("data") };
  const hookEnv = { PATH: process.env.PATH, HOME: home, USERPROFILE: home }; // no variable at all
  const project = dir("plain");
  await recordInjection("sess-long", { id: 7 }, project, { env: relayEnv });
  const pointer = join(sharedDataDir(hookEnv), "evidence", readdirSync(join(sharedDataDir(hookEnv), "evidence")).find((n) => n.endsWith(".at")));
  const old = new Date(Date.now() - 25 * 60 * 60 * 1000);
  utimesSync(pointer, old, old);
  // the record is written again (another instruction for the same session): the pointer is as fresh as it is
  await recordInjection("sess-long", { id: 8 }, project, { env: relayEnv });
  assert.ok(Date.now() - statSync(pointer).mtimeMs < 60_000);
  // another session's injection sweeps the folders: the live record stays reachable from the side without a variable
  await recordInjection("sess-other", { id: 9 }, project, { env: relayEnv });
  assert.equal(paths("sess-long", hookEnv).record, paths("sess-long", relayEnv).record);
  assert.deepEqual(loadRecord("sess-long", hookEnv).queued.map((q) => q.id), [7, 8]);
  assert.equal(await turnStart("sess-long", `<channel source="plugin:passe-plat:relay" instruction="7">\nx\n</channel>`, { env: hookEnv }), "started");
  // a pointer that names nothing usable is ignored
  writeFileSync(pointer, join(home, "gone"));
  assert.equal(paths("sess-long", hookEnv).record.startsWith(sharedDataDir(hookEnv)), true);
  writeFileSync(pointer, "not a path");
  assert.equal(paths("sess-long", hookEnv).record.startsWith(sharedDataDir(hookEnv)), true);
});
