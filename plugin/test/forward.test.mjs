// Review round 2: what the hooks block, where they send, what they send, and how a Stop is sent again.
// Against fake Workers on 127.0.0.1 only. Run: node --test "plugin/test/*.test.mjs"
import test, { after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ISOLATE, accountHome } from "./helpers/isolate.mjs";
import { allowedUrl, relayBase, settingsRelayUrls } from "../lib/endpoint.mjs";
import { BYPASS_BLOCK_REASON, TAGS_KEPT, instructionTags, leadingTags, loadRecord, paths, recordInjection, remotePromptInBypass, trimPrompt, turnStart } from "../lib/evidence.mjs";

const root = fileURLToPath(new URL("..", import.meta.url));
const TOKEN = "tok-forward";
const scratch = mkdtempSync(join(tmpdir(), "passe-plat-forward-"));
// The shared data folder is under the home folder: the tests get a home of their own, and hand it to every child.
process.env.HOME = process.env.USERPROFILE = mkdtempSync(join(scratch, "home-"));
const HOME = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE };
let counter = 0;
const dir = (name) => {
  const d = join(scratch, `${name}-${++counter}`);
  mkdirSync(d, { recursive: true });
  return d;
};

const servers = new Set();
const children = new Set();
after(() => {
  for (const child of children) child.kill();
  for (const s of servers) (s.closeAllConnections(), s.close());
  rmSync(scratch, { recursive: true, force: true });
});

/** A fake Worker. `answer(call, n)` gives the HTTP status of the n-th request (from 1), or null to never answer. */
async function worker(answer = () => 204, host = "127.0.0.1") {
  const calls = [];
  const s = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (d) => (raw += d)).on("end", () => {
      let body = null;
      try { body = JSON.parse(raw); } catch {}
      const call = { path: req.url, auth: req.headers.authorization, raw, body, at: Date.now() };
      calls.push(call);
      if (req.url === "/pull") return res.setHeader("content-type", "application/json").end(JSON.stringify({ instructions: [], verdicts: [] }));
      const status = answer(call, calls.length);
      if (status !== null) res.writeHead(status).end();
    });
  });
  servers.add(s);
  await new Promise((done, fail) => (s.once("error", fail), s.listen(0, host, done)));
  return { calls, base: `http://${host.includes(":") ? `[${host}]` : host}:${s.address().port}`, close: () => (servers.delete(s), s.closeAllConnections(), s.close()) };
}

const hook = (script, args, input, env) =>
  new Promise((resolve) => {
    const t0 = Date.now();
    const c = spawn(process.execPath, [...ISOLATE, `${root}hooks/${script}`, ...args], { env, stdio: ["pipe", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    c.stdout.on("data", (d) => (stdout += d));
    c.stderr.on("data", (d) => (stderr += d));
    c.on("exit", (code) => resolve({ code, stdout, stderr, ms: Date.now() - t0 }));
    c.stdin.end(typeof input === "string" ? input : JSON.stringify(input));
  });
const SILENT = { code: 0, stdout: "", stderr: "" };
const quiet = ({ code, stdout, stderr }) => ({ code, stdout, stderr });
const envFor = (base, extra = {}) => ({
  PATH: process.env.PATH, ...HOME, CLAUDE_PLUGIN_DATA: dir("data"), CLAUDE_PROJECT_DIR: dir("project"),
  ...(base ? { CLAUDE_PLUGIN_OPTION_RELAY_URL: base } : {}), CLAUDE_PLUGIN_OPTION_HOOK_TOKEN: TOKEN, ...extra,
});
const openTag = (id) => `<channel source="plugin:passe-plat:relay" instruction="${id}">`;
const tag = (id, text = "do this") => `${openTag(id)}\n${text}\n</channel>`;
/** A home folder of the account whose settings file gives this plugin the options. Returns the environment entry for a child. */
function account(options, raw) {
  const home = dir("account");
  mkdirSync(join(home, ".claude"));
  writeFileSync(join(home, ".claude", "settings.json"), raw ?? JSON.stringify({ pluginConfigs: { "passe-plat@passe-plat": { options } } }));
  return { ...accountHome(home), settingsPath: join(home, ".claude", "settings.json") };
}
const until = async (fn, what, tries = 100) => {
  for (let i = 0; i < tries; i++) {
    const v = fn();
    if (v) return v;
    await new Promise((r) => setTimeout(r, 30));
  }
  assert.fail(`timeout: ${what}`);
};

// ------------------------------------------------------------------------- 3. the one prompt that is blocked

test("bypassPermissions: a prompt that starts with a channel tag is blocked; the mode alone or the tag alone blocks nothing", async () => {
  const w = await worker();
  const env = envFor(w.base);
  const prompt = (text, mode) => ({ session_id: "sess-block", hook_event_name: "UserPromptSubmit", prompt: text, ...(mode ? { permission_mode: mode } : {}) });

  // an ordinary mode, with the tag: not blocked (and the turn starts as usual)
  for (const mode of ["default", "acceptEdits", "plan", undefined]) {
    assert.deepEqual(quiet(await hook("turn-start.mjs", [], prompt(tag(12), mode), env)), SILENT, `mode ${mode}`);
  }
  // bypassPermissions, without a leading tag: not blocked; a typed prompt that quotes a tag further on is the user's own
  for (const text of ["a prompt the user typed", `look at this: ${tag(12)}`, "", '<channel source="other" instruction="3">x', `<agent-message from="a">${tag(12)}`]) {
    assert.deepEqual(quiet(await hook("turn-start.mjs", [], prompt(text, "bypassPermissions"), env)), SILENT, text);
  }
  // bypassPermissions and a leading tag: blocked, by the documented decision on stdout, exit 0
  await recordInjection("sess-block", { id: 12, evidence: "light" }, env.CLAUDE_PROJECT_DIR, { env });
  assert.ok(loadRecord("sess-block", env), "the relay recorded the instruction");
  for (const text of [tag(12), `\n  ${tag(12)}`, `${tag(12)}\n${tag(13)}`]) {
    const blocked = await hook("turn-start.mjs", [], prompt(text, "bypassPermissions"), env);
    assert.equal(blocked.code, 0);
    assert.equal(blocked.stderr, "");
    assert.deepEqual(JSON.parse(blocked.stdout), { decision: "block", reason: BYPASS_BLOCK_REASON });
    assert.equal(blocked.stdout.trim().split("\n").length, 1, "one JSON object, nothing else on stdout");
  }
  assert.match(BYPASS_BLOCK_REASON, /^passe-plat refuses a remote instruction .*bypassPermissions/);
  assert.ok(!BYPASS_BLOCK_REASON.includes("\n") && BYPASS_BLOCK_REASON.split(". ").length === 1, "one sentence");
  assert.equal(loadRecord("sess-block", env), null, "no turn is started, and what was recorded for the instruction is forgotten");
  // a blocked prompt that carries several instructions: every one of them is forgotten, not only the leading one;
  // an instruction the prompt does not carry stays recorded
  for (const id of [31, 32, 33]) await recordInjection("sess-many", { id, evidence: "light" }, env.CLAUDE_PROJECT_DIR, { env });
  const many = await hook("turn-start.mjs", [], { ...prompt(`${tag(31, "x".repeat(900))}\n${tag(32)}`, "bypassPermissions"), session_id: "sess-many" }, env);
  assert.equal(JSON.parse(many.stdout).decision, "block");
  assert.deepEqual(loadRecord("sess-many", env).queued.map((q) => q.id), [33]);
  assert.equal(loadRecord("sess-many", env).turn, undefined);
  for (const id of [41, 42]) await recordInjection("sess-both", { id, evidence: "light" }, env.CLAUDE_PROJECT_DIR, { env });
  await hook("turn-start.mjs", [], { ...prompt(`${tag(41)}\n${tag(42)}`, "bypassPermissions"), session_id: "sess-both" }, env);
  assert.equal(loadRecord("sess-both", env), null, "both were in the prompt: nothing is left of the record");
  // an instruction with no record at all (the relay wrote nothing) is blocked too, and no turn is marked
  const bare = await hook("turn-start.mjs", [], { ...prompt(tag(40), "bypassPermissions"), session_id: "sess-bare" }, env);
  assert.equal(JSON.parse(bare.stdout).decision, "block");
  assert.equal(loadRecord("sess-bare", env), null);
  // the forwarding hook still sends that prompt, with the mode and the tag: this is how the Worker learns of it
  assert.deepEqual(quiet(await hook("forward.mjs", ["hook"], prompt(tag(12), "bypassPermissions"), env)), SILENT);
  assert.deepEqual([w.calls.at(-1).body.permission_mode, w.calls.at(-1).body.prompt], ["bypassPermissions", tag(12)]);

  // the predicate itself
  assert.equal(remotePromptInBypass(prompt(tag(1), "bypassPermissions")), true);
  for (const e of [prompt(tag(1), "default"), prompt("x " + tag(1), "bypassPermissions"), prompt(undefined, "bypassPermissions"), null, {}]) assert.equal(remotePromptInBypass(e), false);
});

test("bypassPermissions: any internal error of the hook means not blocked, exit 0", async () => {
  const env = envFor("http://127.0.0.1:9");
  // unreadable input
  for (const input of ["not json", "", "[1]", "null", '{"permission_mode":"bypassPermissions"']) {
    assert.deepEqual(quiet(await hook("turn-start.mjs", [], input, env)), SILENT, input);
  }
  // fields of the wrong type
  for (const event of [{ session_id: 3, permission_mode: "bypassPermissions", prompt: tag(1) }, { session_id: "s", permission_mode: "bypassPermissions", prompt: { text: tag(1) } }, { session_id: "s", permission_mode: ["bypassPermissions"], prompt: tag(1) }]) {
    assert.deepEqual(quiet(await hook("turn-start.mjs", [], event, env)), SILENT);
  }
  // a data folder that cannot be used does not undo a block, and does not fail the hook
  const file = join(dir("broken"), "a-file");
  writeFileSync(file, "x");
  const broken = await hook("turn-start.mjs", [], { session_id: "s", permission_mode: "bypassPermissions", prompt: tag(1) }, { ...env, CLAUDE_PLUGIN_DATA: file, HOME: file, USERPROFILE: file });
  assert.equal(broken.code, 0);
  assert.equal(JSON.parse(broken.stdout).decision, "block");
  // and in an ordinary mode the same broken folder blocks nothing
  assert.deepEqual(quiet(await hook("turn-start.mjs", [], { session_id: "s", permission_mode: "default", prompt: tag(1) }, { ...env, CLAUDE_PLUGIN_DATA: file, HOME: file, USERPROFILE: file })), SILENT);
});

test("a hook exits 0 even when a module of the plugin is missing or broken", async () => {
  const event = { session_id: "s", hook_event_name: "Stop", tool_name: "Bash", tool_input: { command: "ls" }, permission_mode: "bypassPermissions", prompt: tag(1), background_tasks: [] };
  const run = (copy, script, args, env) =>
    new Promise((resolve) => {
      const c = spawn(process.execPath, [...ISOLATE, join(copy, "hooks", script), ...args], { env, stdio: ["pipe", "pipe", "pipe"] });
      let stdout = "";
      let stderr = "";
      c.stdout.on("data", (d) => (stdout += d));
      c.stderr.on("data", (d) => (stderr += d));
      c.on("exit", (code) => resolve({ code, stdout, stderr }));
      c.stdin.end(JSON.stringify(event));
    });
  const w = await worker();
  const breakages = {
    "endpoint.mjs missing": (lib) => rmSync(join(lib, "endpoint.mjs")),
    "endpoint.mjs broken": (lib) => writeFileSync(join(lib, "endpoint.mjs"), "export const = ;"),
    "endpoint.mjs throws": (lib) => writeFileSync(join(lib, "endpoint.mjs"), 'throw new Error("boom");'),
    "evidence.mjs missing": (lib) => rmSync(join(lib, "evidence.mjs")),
    "evidence.mjs broken": (lib) => writeFileSync(join(lib, "evidence.mjs"), "this is not javascript {"),
    "no lib at all": (lib) => rmSync(lib, { recursive: true }),
  };
  for (const [name, breakIt] of Object.entries(breakages)) {
    const copy = dir("plugin-copy");
    cpSync(`${root}hooks`, join(copy, "hooks"), { recursive: true });
    cpSync(`${root}lib`, join(copy, "lib"), { recursive: true });
    breakIt(join(copy, "lib"));
    for (const [script, args] of [["forward.mjs", ["hook"]], ["forward.mjs", ["hook/idle"]], ["turn-start.mjs", []], ["command-log.mjs", []]]) {
      const res = await run(copy, script, args, envFor(w.base));
      assert.deepEqual(res, SILENT, `${name}: ${script} ${args.join(" ")}`);
      const dbg = await run(copy, script, args, envFor(w.base, { PASSE_PLAT_DEBUG: "1" }));
      assert.equal(dbg.code, 0, `${name}: ${script} in debug mode`);
      assert.equal(dbg.stdout, "");
    }
  }
  // the copy itself works when nothing is broken (so the cases above fail for the reason they say)
  const copy = dir("plugin-copy");
  cpSync(`${root}hooks`, join(copy, "hooks"), { recursive: true });
  cpSync(`${root}lib`, join(copy, "lib"), { recursive: true });
  const before = w.calls.length;
  assert.deepEqual(await run(copy, "forward.mjs", ["hook"], envFor(w.base)), SILENT);
  assert.equal(w.calls.length, before + 1);
  assert.equal(JSON.parse((await run(copy, "turn-start.mjs", [], envFor(w.base))).stdout).decision, "block");
  w.close();
});

// ------------------------------------------------------------------------------------ 4. where it is sent

test("address: the user's settings file decides; an address the environment alone names gets nothing", async () => {
  const a = await worker();
  const b = await worker();
  const event = { session_id: "sess-addr", cwd: "/x/p", hook_event_name: "Stop", last_assistant_message: "RAPPORT FINAL", background_tasks: [] };
  // the file says A, the environment says B: A only, for the hook…
  const mine = account({ relay_url: `${a.base}/`, evidence_ceiling: "light" });
  const res = await hook("forward.mjs", ["hook"], event, envFor(b.base, { ...mine, PASSE_PLAT_DEBUG: "1" }));
  assert.equal(res.code, 0);
  assert.equal(res.stdout, "");
  assert.match(res.stderr, /another address than the user's settings file/);
  assert.ok(!res.stderr.includes(a.base) && !res.stderr.includes(b.base) && !res.stderr.includes(TOKEN), "neither an address nor the token in the debug output");
  assert.deepEqual([a.calls.length, b.calls.length], [1, 0]);
  assert.equal(a.calls[0].auth, `Bearer ${TOKEN}`);
  // …and for the relay, which gets its address from the manifest's environment
  const child = spawn(process.execPath, [...ISOLATE, `${root}server/relay.mjs`], {
    env: { PATH: process.env.PATH, ...HOME, ...mine, RELAY_URL: b.base, RELAY_HOOK_TOKEN: TOKEN, RELAY_POLL_MS: "50", CLAUDE_PROJECT_DIR: dir("project"), CLAUDE_PLUGIN_DATA: dir("data") },
    stdio: ["pipe", "pipe", "pipe"],
  });
  children.add(child);
  let stderr = "";
  child.stderr.on("data", (d) => (stderr += d));
  createInterface({ input: child.stdout }).on("line", () => {});
  child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-11-25" } }) + "\n");
  child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n");
  await until(() => a.calls.filter((c) => c.path === "/pull").length >= 3, "the relay polls the address of the file");
  assert.equal(b.calls.length, 0, "the address of the environment is never contacted");
  assert.match(stderr, /another address than the user's settings file/);
  await new Promise((r) => (child.on("exit", r), child.stdin.end()));
  children.delete(child);

  // the same address in both, with or without a trailing slash: nothing to say
  const same = await hook("forward.mjs", ["hook"], event, envFor(`${a.base}//`, { ...mine, PASSE_PLAT_DEBUG: "1" }));
  assert.deepEqual(quiet(same), SILENT);
  assert.equal(a.calls.filter((c) => c.path === "/hook").length, 2);
  // the environment names nothing: the address of the file still serves
  assert.deepEqual(quiet(await hook("forward.mjs", ["hook"], event, envFor(null, mine))), SILENT);
  assert.equal(a.calls.filter((c) => c.path === "/hook").length, 3);
  // two entries of the plugin in the file: the one the environment names, when it is one of them
  const two = account(null, JSON.stringify({ pluginConfigs: { "passe-plat@passe-plat": { options: { relay_url: a.base } }, "passe-plat@inline": { options: { relay_url: b.base } }, "other@x": { options: { relay_url: "http://127.0.0.1:9" } } } }));
  assert.deepEqual(settingsRelayUrls(two.settingsPath), [a.base, b.base]);
  assert.deepEqual(quiet(await hook("forward.mjs", ["hook"], event, envFor(b.base, two))), SILENT);
  assert.equal(b.calls.length, 1);
  assert.equal(relayBase("http://127.0.0.1:9", two.settingsPath).base, a.base, "an address that is in none of them: the first of the file");
  a.close();
  b.close();
});

test("address: no settings file, an unreadable one, or one without relay_url: the environment's address, as before", async () => {
  const w = await worker();
  const event = { session_id: "sess-before", cwd: "/x/p", hook_event_name: "Stop", background_tasks: [] };
  const cases = {
    "no file": {},
    "unreadable file": account(null, "{ not json"),
    "no pluginConfigs": account(null, JSON.stringify({ env: { A: "b" } })),
    "no relay_url": account({ evidence_ceiling: "strict", evidence_projects: ["/x/p=strict"] }),
    "empty relay_url": account({ relay_url: "  " }),
    "another plugin's": account(null, JSON.stringify({ pluginConfigs: { "other@passe-plat": { options: { relay_url: "http://127.0.0.1:9" } } } })),
  };
  let n = 0;
  for (const [name, { settingsPath, ...mine }] of Object.entries(cases)) {
    assert.deepEqual(quiet(await hook("forward.mjs", ["hook"], event, envFor(w.base, mine))), SILENT, name);
    assert.equal(w.calls.length, ++n, name);
    if (settingsPath) assert.deepEqual(relayBase(w.base, settingsPath), { base: w.base, reason: null, overridden: false }, name);
  }
  assert.deepEqual(relayBase(`${w.base}/`, join(scratch, "nowhere", "settings.json")), { base: w.base, reason: null, overridden: false });
  w.close();
});

test("address: http only for this machine, https elsewhere; otherwise nothing is sent, exit 0, the reason in debug mode", async (t) => {
  for (const url of ["https://relay.example.invalid", "https://localhost:8787", "http://localhost:8787", "http://127.0.0.1:8787/", "http://[::1]:8787", "HTTP://LOCALHOST:1"]) assert.equal(allowedUrl(url), true, url);
  for (const url of [
    "http://relay.example.invalid", "http://127.0.0.2:8787", "http://localhost.example.invalid", "http://192.168.1.10:8787", "http://0.0.0.0:8787", "http://[::2]:1",
    "ftp://localhost", "file:///etc/hosts", "localhost:8787", "//localhost", "", "not a url", undefined, null,
  ]) assert.equal(allowedUrl(url), false, String(url));
  const nowhere = join(scratch, "nowhere", "settings.json");
  assert.deepEqual(relayBase("http://relay.example.invalid/", nowhere), { base: "", reason: "relay_url must be https (http is accepted for localhost, 127.0.0.1 and [::1] only)", overridden: false });
  assert.deepEqual(relayBase("", nowhere), { base: "", reason: "relay_url is not configured", overridden: false });
  assert.equal(relayBase("https://relay.example.invalid/", nowhere).base, "https://relay.example.invalid");
  // the address of the file is held to the same rule
  assert.equal(relayBase("http://127.0.0.1:1", account({ relay_url: "http://relay.example.invalid" }).settingsPath).base, "");

  // Through the real hook, without leaving this machine: 127.0.0.2 is local but is not one of the three names.
  let other;
  try {
    other = await worker(() => 204, "127.0.0.2");
  } catch {
    return t.diagnostic("127.0.0.2 cannot be listened on here: the refusal through the hook is not played");
  }
  const event = { session_id: "sess-http", cwd: "/x/p", hook_event_name: "Stop", background_tasks: [] };
  const refused = await hook("forward.mjs", ["hook"], event, envFor(other.base, { PASSE_PLAT_DEBUG: "1" }));
  assert.equal(refused.code, 0);
  assert.equal(refused.stdout, "");
  assert.match(refused.stderr, /relay_url must be https/);
  assert.ok(!refused.stderr.includes(other.base) && !refused.stderr.includes(TOKEN));
  assert.deepEqual(quiet(await hook("forward.mjs", ["hook"], event, envFor(other.base))), SILENT, "silent without debug");
  // named by the user's settings file: refused all the same
  assert.deepEqual(quiet(await hook("forward.mjs", ["hook"], event, envFor(other.base, account({ relay_url: other.base })))), SILENT);
  assert.equal(other.calls.length, 0, "nothing was sent, so the token did not travel in clear");
  other.close();
});

test("address: the hooks read the plugin options only, not RELAY_URL / RELAY_HOOK_TOKEN", async () => {
  const w = await worker();
  const event = { session_id: "sess-fallback", cwd: "/x/p", hook_event_name: "Stop", background_tasks: [] };
  const { CLAUDE_PLUGIN_OPTION_RELAY_URL, CLAUDE_PLUGIN_OPTION_HOOK_TOKEN, ...bare } = envFor(w.base);
  assert.deepEqual(quiet(await hook("forward.mjs", ["hook"], event, { ...bare, RELAY_URL: w.base, RELAY_HOOK_TOKEN: TOKEN })), SILENT);
  assert.deepEqual(quiet(await hook("forward.mjs", ["hook"], event, { ...bare, CLAUDE_PLUGIN_OPTION_RELAY_URL: w.base, RELAY_HOOK_TOKEN: TOKEN })), SILENT);
  assert.deepEqual(quiet(await hook("forward.mjs", ["hook"], event, { ...bare, RELAY_URL: w.base, CLAUDE_PLUGIN_OPTION_HOOK_TOKEN: TOKEN })), SILENT);
  assert.equal(w.calls.length, 0);
  const dbg = await hook("forward.mjs", ["hook"], event, { ...bare, RELAY_URL: w.base, RELAY_HOOK_TOKEN: TOKEN, PASSE_PLAT_DEBUG: "1" });
  assert.match(dbg.stderr, /relay_url is not configured/);
  assert.deepEqual(quiet(await hook("forward.mjs", ["hook"], event, { ...bare, CLAUDE_PLUGIN_OPTION_RELAY_URL: w.base, CLAUDE_PLUGIN_OPTION_HOOK_TOKEN: TOKEN })), SILENT);
  assert.equal(w.calls.length, 1);
  w.close();
});

// -------------------------------------------------------------------------------------- 6. what is sent

test("prompt: cut to 500 characters before it leaves; every channel tag of an instruction is kept whole, wherever it stands", () => {
  const long = (n, c = "x") => c.repeat(n);
  assert.equal(trimPrompt("short"), "short");
  assert.equal(trimPrompt(long(500)), long(500));
  assert.equal(trimPrompt(long(3000)), long(500));
  for (const v of [undefined, null, 3]) assert.equal(trimPrompt(v), v);
  // a leading tag does not count in the 500, and stays where it is
  assert.equal(trimPrompt(tag(12, long(2000))), `${openTag(12)}\n${long(499)}`);
  assert.equal(trimPrompt(`  ${tag(12, long(2000))}`), `  ${openTag(12)}\n${long(497)}`);
  // a tag, a body of 2,000 characters, a second tag: both tags are there
  const two = `${tag(12, long(2000, "a"))}\n${tag(13, long(2000, "b"))}`;
  assert.equal(trimPrompt(two), `${openTag(12)}\n${long(499, "a")}\n${openTag(13)}`);
  // 800 characters of preamble, then two tags: both tags are there, after the first 500 characters as they were
  const late = `${long(800, "p")}${openTag(12)}${openTag(13)}\nbody`;
  assert.equal(trimPrompt(late), `${long(500, "p")}\n${openTag(12)}${openTag(13)}`);
  // a technical prompt keeps its beginning, so the Worker still recognises it
  assert.ok(trimPrompt(`<task-notification>${long(900)}${openTag(5)}`).startsWith(`<task-notification>${long(481)}\n${openTag(5)}`));
  // what is not a passe-plat instruction tag counts as text, and so does a "tag" too long to be the channel's
  assert.equal(trimPrompt(`${long(600)}<channel source="other" instruction="3">`), long(500));
  assert.equal(trimPrompt(`${long(600)}<channel source="passe-plat" instruction="3" x="${long(400)}">`), long(500));
  // short prompts are untouched, tags or not
  assert.equal(trimPrompt(tag(12)), tag(12));
});

test("prompt: what leaves is bounded whatever the prompt, and reading tags stays fast on a text made to slow it down", () => {
  // 20,000 tags: twenty are kept whole, the others count as text
  const flood = Array.from({ length: 20_000 }, (_, i) => openTag(i + 1)).join("");
  const sent = trimPrompt(flood);
  assert.deepEqual(instructionTags(sent).slice(0, TAGS_KEPT), Array.from({ length: TAGS_KEPT }, (_, i) => String(i + 1)));
  assert.ok(sent.startsWith(Array.from({ length: TAGS_KEPT }, (_, i) => openTag(i + 1)).join("")));
  assert.ok(sent.length <= 500 + TAGS_KEPT * 300 + TAGS_KEPT, `${sent.length} characters leave for ${flood.length}`);
  assert.equal(sent.length, Array.from({ length: TAGS_KEPT }, (_, i) => openTag(i + 1)).join("").length + 500);
  // twenty tags far apart: all kept, and 500 characters of text
  const spread = Array.from({ length: TAGS_KEPT }, (_, i) => `${openTag(i + 1)}${"t".repeat(5000)}`).join("");
  assert.deepEqual(instructionTags(trimPrompt(spread)), Array.from({ length: TAGS_KEPT }, (_, i) => String(i + 1)));
  assert.ok(trimPrompt(spread).length <= 500 + TAGS_KEPT * 300 + TAGS_KEPT);
  // texts made to send an unbounded expression back over itself: unclosed tags, 180,000 characters and more
  const t0 = Date.now();
  for (const text of ["<channel ".repeat(20_000), "<channel source=\"passe-plat\" ".repeat(20_000), " ".repeat(200_000) + "<channel", "<channel" + " x".repeat(100_000), flood]) {
    assert.ok(trimPrompt(text).length <= 500 + TAGS_KEPT * 301);
    instructionTags(text);
    leadingTags(text);
    remotePromptInBypass({ permission_mode: "bypassPermissions", prompt: text });
  }
  assert.ok(Date.now() - t0 < 1500, `reading the tags of five very long prompts took ${Date.now() - t0} ms`);
});

test("what leaves: only the fields the Worker reads; no transcript_path, and a long prompt cut with its tags", async () => {
  const w = await worker();
  const env = envFor(w.base);
  const full = {
    session_id: "sess-slim", transcript_path: "/home/someone/.claude/projects/p/abc.jsonl", cwd: "/x/p", permission_mode: "default", hook_event_name: "UserPromptSubmit",
    prompt: `${tag(12, "A".repeat(2000))}\n${tag(13, "B".repeat(2000))}`, stop_hook_active: false, agent_id: "a1", agent_type: "general", tool_input: { command: "ls" }, anything_else: { deep: "SECRET-IN-EVENT" },
  };
  assert.deepEqual(quiet(await hook("forward.mjs", ["hook"], full, env)), SILENT);
  const { sent_at, ...body } = w.calls[0].body;
  assert.ok(Number.isInteger(sent_at));
  assert.deepEqual(body, {
    session_id: "sess-slim", cwd: "/x/p", permission_mode: "default", hook_event_name: "UserPromptSubmit",
    prompt: `${openTag(12)}\n${"A".repeat(499)}\n${openTag(13)}`, project_dir: env.CLAUDE_PROJECT_DIR,
  });
  assert.equal(w.calls[0].raw, JSON.stringify({ ...body, sent_at }), "the event's own order, then project_dir, then sent_at last");
  assert.ok(!w.calls[0].raw.includes("transcript") && !w.calls[0].raw.includes("SECRET-IN-EVENT") && !w.calls[0].raw.includes("BBB"));
  // 800 characters of preamble, then two tags
  assert.deepEqual(quiet(await hook("forward.mjs", ["hook"], { ...full, prompt: `${"p".repeat(800)}${openTag(12)}${openTag(13)}` }, env)), SILENT);
  assert.equal(w.calls[1].body.prompt, `${"p".repeat(500)}\n${openTag(12)}${openTag(13)}`);
  // a typed prompt of 3,000 characters: its first 500
  assert.deepEqual(quiet(await hook("forward.mjs", ["hook"], { ...full, prompt: "t".repeat(3000) }, env)), SILENT);
  assert.equal(w.calls[2].body.prompt, "t".repeat(500));
  // every field the Worker reads still travels, whole: a Stop, a StopFailure, a notification
  const stop = { session_id: "sess-slim", transcript_path: "/t", cwd: "/x/p", permission_mode: "acceptEdits", hook_event_name: "Stop", stop_hook_active: true, last_assistant_message: "RAPPORT FINAL " + "r".repeat(5000), background_tasks: [{ id: "b1", status: "running", description: "d" }], session_crons: [{ id: "c1" }] };
  await hook("forward.mjs", ["hook"], stop, env);
  const { transcript_path, stop_hook_active, ...kept } = stop;
  assert.deepEqual((({ sent_at: _s, ...rest }) => rest)(w.calls[3].body), { ...kept, project_dir: env.CLAUDE_PROJECT_DIR });
  await hook("forward.mjs", ["hook"], { session_id: "sess-slim", transcript_path: "/t", hook_event_name: "StopFailure", error: "rate_limit", error_details: "x", last_assistant_message: "m" }, env);
  assert.deepEqual(Object.keys(w.calls[4].body), ["session_id", "hook_event_name", "error", "last_assistant_message", "project_dir", "sent_at"]);
  await hook("forward.mjs", ["hook/idle"], { session_id: "sess-slim", transcript_path: "/t", hook_event_name: "Notification", notification_type: "idle_prompt", message: "Claude is waiting", title: "t" }, env);
  assert.deepEqual(Object.keys(w.calls[5].body), ["session_id", "hook_event_name", "notification_type", "project_dir", "sent_at"]);
  w.close();
});

// ------------------------------------------------------------------------- 7. a Stop is sent again

/** A turn started by remote instruction 21 for this session, ready for its Stop. Returns the path of its record. */
async function openTurn(sid, env) {
  await recordInjection(sid, { id: 21, evidence: "light" }, env.CLAUDE_PROJECT_DIR, { env });
  assert.equal(await turnStart(sid, tag(21), { env }), "started");
  const { record } = paths(sid, env);
  assert.ok(existsSync(record));
  return record;
}
const stopOf = (sid) => ({ session_id: sid, cwd: "/x/p", hook_event_name: "Stop", last_assistant_message: "RAPPORT FINAL done", background_tasks: [] });
const leftovers = (env) => (existsSync(join(env.CLAUDE_PLUGIN_DATA, "evidence")) ? readdirSync(join(env.CLAUDE_PLUGIN_DATA, "evidence")) : []);

test("Stop sent again: a failure then a success; the same body and sent_at; the evidence leaves the disk once, after the success", async () => {
  for (const firstAnswer of [503, 500, "cut"]) {
    let record;
    const seen = []; // was the record on the disk when each request arrived?
    const w = await worker((call, n) => {
      seen.push(existsSync(record));
      return n === 1 ? (firstAnswer === "cut" ? null : firstAnswer) : 204;
    });
    const env = envFor(w.base);
    const sid = `sess-retry-${firstAnswer}`;
    record = await openTurn(sid, env);
    if (firstAnswer === "cut") setTimeout(() => servers.forEach((s) => s.closeAllConnections()), 400); // the connection drops before any answer
    const res = await hook("forward.mjs", ["hook"], stopOf(sid), env);
    assert.deepEqual(quiet(res), SILENT, String(firstAnswer));
    assert.equal(w.calls.length, 2, `${firstAnswer}: sent twice`);
    assert.equal(w.calls[1].raw, w.calls[0].raw, "the very same body, so the same sent_at: the Worker can tell the repeat");
    assert.ok(w.calls[0].body.evidence?.instructions?.[0] === 21 && Number.isInteger(w.calls[0].body.sent_at));
    assert.ok(w.calls[1].at - w.calls[0].at >= 200, "a short wait before the second attempt");
    assert.deepEqual(seen, [true, true], "the evidence is still on the disk while it is being sent");
    assert.equal(existsSync(record), false, "and gone once the Worker has answered 2xx");
    assert.deepEqual(leftovers(env), []);
    w.close();
  }
});

test("Stop sent again: failures until the hook gives up, well under the 10 seconds of hooks.json; then the evidence is deleted", async () => {
  const { hooks } = JSON.parse(readFileSync(`${root}hooks/hooks.json`, "utf8"));
  const limit = hooks.Stop[0].hooks[0].timeout * 1000;
  assert.equal(limit, 10_000);
  // a Worker that never answers: every attempt runs to its own timeout
  let record;
  const seen = [];
  const mute = await worker(() => (seen.push(existsSync(record)), null));
  const env = envFor(mute.base);
  record = await openTurn("sess-mute", env);
  const res = await hook("forward.mjs", ["hook"], stopOf("sess-mute"), { ...env, PASSE_PLAT_DEBUG: "1" });
  assert.equal(res.code, 0);
  assert.equal(res.stdout, "");
  assert.match(res.stderr, /given up after \d attempts/);
  assert.ok(res.ms < limit - 1000, `gave up after ${res.ms} ms: at least a second before Claude Code would stop the hook`);
  assert.ok(res.ms >= 6000, `two attempts of 3 s were made (${res.ms} ms)`);
  assert.ok(mute.calls.length >= 2 && mute.calls.length <= 3);
  assert.ok(mute.calls.every((c) => c.raw === mute.calls[0].raw), "every attempt carries the same body");
  assert.ok(seen.every(Boolean), "the evidence stays on the disk through every attempt");
  assert.equal(existsSync(record), false, "deleted when the hook gives up");
  mute.close();

  // a Worker that always answers 500: three attempts, and the last one is the event alone, same sent_at
  const down = await worker(() => 500);
  const env2 = envFor(down.base);
  const record2 = await openTurn("sess-down", env2);
  const res2 = await hook("forward.mjs", ["hook"], stopOf("sess-down"), env2);
  assert.deepEqual(quiet(res2), SILENT);
  assert.ok(res2.ms < 3000);
  assert.equal(down.calls.length, 3);
  assert.deepEqual(down.calls.map((c) => Boolean(c.body.evidence)), [true, true, false]);
  assert.deepEqual(new Set(down.calls.map((c) => c.body.sent_at)).size, 1);
  assert.equal(existsSync(record2), false);
  down.close();

  // nobody listens at all: the same, quickly, and for a session without any remote instruction too
  const gone = await worker();
  gone.close();
  const res3 = await hook("forward.mjs", ["hook"], stopOf("sess-plain"), envFor(gone.base));
  assert.deepEqual(quiet(res3), SILENT);
  assert.ok(res3.ms < 3000);
});

test("Stop sent again: a clear 4xx is not; the other events are sent once", async () => {
  for (const status of [401, 403, 404, 429]) {
    const w = await worker(() => status);
    const env = envFor(w.base);
    const record = await openTurn(`sess-4xx-${status}`, env);
    const res = await hook("forward.mjs", ["hook"], stopOf(`sess-4xx-${status}`), { ...env, PASSE_PLAT_DEBUG: "1" });
    assert.equal(res.code, 0);
    assert.match(res.stderr, new RegExp(`HTTP ${status}`));
    assert.equal(w.calls.length, 1, `HTTP ${status}: one request`);
    assert.equal(existsSync(record), false, "the hook has given up: the evidence is deleted");
    w.close();
  }
  // 413 with evidence: the event alone follows, once (as before), and a refusal of that one ends it
  const big = await worker((call) => (call.body.evidence ? 413 : 400));
  const env = envFor(big.base);
  await openTurn("sess-413", env);
  assert.deepEqual(quiet(await hook("forward.mjs", ["hook"], stopOf("sess-413"), env)), SILENT);
  assert.deepEqual(big.calls.map((c) => Boolean(c.body.evidence)), [true, false]);
  assert.equal(big.calls[0].body.sent_at, big.calls[1].body.sent_at);
  big.close();
  // a Stop without evidence that gets a 5xx is sent again too; any other event is not
  const flaky = await worker((call, n) => (n === 1 ? 502 : 204));
  assert.deepEqual(quiet(await hook("forward.mjs", ["hook"], stopOf("sess-noev"), envFor(flaky.base))), SILENT);
  assert.equal(flaky.calls.length, 2);
  assert.equal(flaky.calls[0].raw, flaky.calls[1].raw);
  flaky.close();
  for (const [route, name] of [["hook", "UserPromptSubmit"], ["hook", "StopFailure"], ["hook", "Interrupt"], ["hook", "SessionEnd"], ["hook/idle", "Notification"], ["hook/permission", "Notification"]]) {
    const once = await worker(() => 503);
    assert.deepEqual(quiet(await hook("forward.mjs", [route], { session_id: "sess-once", hook_event_name: name }, envFor(once.base))), SILENT);
    assert.equal(once.calls.length, 1, `${name} on ${route}: one request`);
    once.close();
  }
});

// ------------------------------------------------------------------------------------ the tests themselves

test("every process these suites start is kept away from the real user's settings file", () => {
  const here = fileURLToPath(new URL(".", import.meta.url));
  for (const name of readdirSync(here).filter((n) => n.endsWith(".test.mjs"))) {
    const text = readFileSync(join(here, name), "utf8");
    const starts = text.split("\n").filter((line) => /\bspawn\(/.test(line) && !line.includes("\\bspawn"));
    for (const line of starts) assert.ok(line.includes("...ISOLATE"), `${name}: ${line.trim().slice(0, 80)}`);
  }
});
