// Confirmed delivery: the relay against fake Workers that serve again what was not confirmed, fail, or know
// nothing of the protocol. Run: node --test "plugin/test/*.test.mjs"
import test, { after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ISOLATE } from "./helpers/isolate.mjs";
import { MEMORY_MS, deliveryKey, deliveryPaths, loadInjected, saveInjected, sweepDelivery } from "../lib/delivery.mjs";

const root = fileURLToPath(new URL("..", import.meta.url));
const TOKEN = "tok-test";
const scratch = mkdtempSync(join(tmpdir(), "passe-plat-delivery-"));
// The shared data folder is under the home folder: the tests get a home of their own, and hand it to every child.
process.env.HOME = process.env.USERPROFILE = mkdtempSync(join(scratch, "home-"));
const HOME = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE };
let counter = 0;
const dataFolder = () => mkdtempSync(join(scratch, `data-${++counter}-`));
const servers = new Set();
const children = new Set(); // none may outlive the tests, even a failed one
after(() => {
  for (const child of children) child.kill();
  for (const server of servers) server.close();
  rmSync(scratch, { recursive: true, force: true });
});

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (fn, what, tries = 150) => {
  for (let i = 0; i < tries; i++) {
    const v = fn();
    if (v) return v;
    await sleep(20);
  }
  assert.fail(`timeout: ${what}`);
};

/**
 * A fake Worker. `answer(body, n, pulls)` decides the n-th pull (from 1): `{ instructions, verdicts }`,
 * `{ status: 500 }` or `{ drop: true }` (the connection is cut: a network error). Every pull is kept with
 * the time it arrived and what was answered.
 */
async function worker(answer = () => ({})) {
  const pulls = []; // { body, at, answered }
  const others = []; // { path, body }
  const server = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (d) => (raw += d)).on("end", () => {
      const body = JSON.parse(raw);
      if (req.headers.authorization !== `Bearer ${TOKEN}`) return res.writeHead(401).end();
      if (req.url !== "/pull") return others.push({ path: req.url, body }), res.writeHead(204).end();
      const pull = { body, at: Date.now() };
      pulls.push(pull);
      const a = (pull.answered = answer(body, pulls.length, pulls) ?? {});
      if (a.drop) return req.socket.destroy();
      if (a.status) return res.writeHead(a.status).end();
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ instructions: a.instructions ?? [], verdicts: a.verdicts ?? [] }));
    });
  });
  servers.add(server);
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  return { base: `http://127.0.0.1:${server.address().port}`, pulls, others, acks: () => pulls.map((p) => p.body.ack) };
}

/** A relay process, initialized. `bind` is what the UserPromptSubmit hook does at each prompt. */
async function relay(base, data, env = {}) {
  const child = spawn(process.execPath, [...ISOLATE, `${root}server/relay.mjs`], {
    env: { PATH: process.env.PATH, ...HOME, RELAY_URL: base, RELAY_HOOK_TOKEN: TOKEN, RELAY_POLL_MS: "100", CLAUDE_PROJECT_DIR: join(scratch, "SomeProject"), CLAUDE_PLUGIN_DATA: data, ...env },
    stdio: ["pipe", "pipe", "pipe"],
  });
  children.add(child);
  const out = [];
  let stderr = "";
  createInterface({ input: child.stdout }).on("line", (l) => out.push(JSON.parse(l)));
  child.stderr.on("data", (d) => (stderr += d));
  const send = (m) => child.stdin.write(JSON.stringify({ jsonrpc: "2.0", ...m }) + "\n");
  let id = 0;
  const request = async (method, params) => {
    const mine = ++id;
    send({ id: mine, method, params });
    return until(() => out.find((m) => m.id === mine), `response to ${method}`);
  };
  await request("initialize", { protocolVersion: "2025-11-25" });
  send({ method: "notifications/initialized" });
  return {
    out, send, request, stderr: () => stderr,
    bind: (session_id, permission_mode = "default") => request("tools/call", { name: "bind_session", arguments: { session_id, permission_mode } }),
    injected: () => out.filter((m) => m.method === "notifications/claude/channel").map((m) => m.params),
    verdicts: () => out.filter((m) => m.method === "notifications/claude/channel/permission").map((m) => m.params),
    stop: () => new Promise((r) => (child.on("exit", r), child.stdin.end())),
  };
}

const EMPTY = { instructions: [], verdicts: [] };
const instruction = (id, text = `do ${id}`) => ({ id, text });

test("every pull carries proto 2 and an ack; an instruction is confirmed by the very next pull, at once, then leaves the ack", async () => {
  let serve = [];
  const w = await worker((body) => (body.hold ? {} : { instructions: serve.splice(0) }));
  // a 5-second poll: a pull that comes sooner than that did not wait for the tick
  const r = await relay(w.base, dataFolder(), { RELAY_POLL_MS: "5000" });
  await until(() => w.pulls.length === 1, "first pull");
  assert.deepEqual(w.pulls[0].body, { project: "SomeProject", hold: true, proto: 2, ack: EMPTY }, "a holding pull carries them too");

  serve = [instruction(12), instruction(13)];
  await r.bind("sess-confirm");
  const served = await until(() => w.pulls.find((p) => p.answered.instructions?.length), "the pull that brings the instructions");
  const n = w.pulls.indexOf(served);
  assert.deepEqual(served.body, { project: "SomeProject", session_id: "sess-confirm", proto: 2, ack: EMPTY });
  const next = await until(() => w.pulls[n + 1], "the pull that confirms");
  assert.deepEqual(next.body, { project: "SomeProject", session_id: "sess-confirm", proto: 2, ack: { instructions: [12, 13], verdicts: [] } });
  assert.ok(next.at - served.at < 1500, `the confirmation left ${next.at - served.at} ms after the delivery, not at the next 5 s tick`);
  assert.deepEqual(r.injected(), [{ content: "do 12", meta: { instruction: "12" } }, { content: "do 13", meta: { instruction: "13" } }]);

  // that pull brought nothing: the relay goes back to waiting for its tick
  await sleep(400);
  assert.equal(w.pulls.length, n + 2, "no pull in a row once there is nothing left to confirm");
  // the next pull (asked for by a change of mode, so as not to wait 5 s) has nothing to confirm any more
  await r.bind("sess-confirm", "acceptEdits");
  const later = await until(() => w.pulls[n + 2], "a later pull");
  assert.deepEqual(later.body.ack, EMPTY, "confirmed once a pull carrying it was answered 200");
  assert.ok(w.pulls.every((p) => p.body.proto === 2 && Array.isArray(p.body.ack.instructions) && Array.isArray(p.body.ack.verdicts)));
  await r.stop();
});

test("a pull that carries an ack and fails (HTTP 500, then a cut connection) keeps it for the next pull", async () => {
  let serve = [instruction(21)];
  let failing = ["500", "drop", "500"];
  const w = await worker((body) => {
    if (body.hold) return {};
    if (body.ack.instructions.length && failing.length) return failing.shift() === "drop" ? { drop: true } : { status: 500 };
    return { instructions: serve.splice(0) };
  });
  const r = await relay(w.base, dataFolder());
  await r.bind("sess-fail");
  await until(() => !failing.length, "the three failed pulls");
  const done = await until(() => w.pulls.find((p) => p.body.ack.instructions.length && !p.answered.status && !p.answered.drop), "a confirmation that gets through");
  const n = w.pulls.indexOf(done);
  const carrying = w.pulls.slice(0, n + 1).filter((p) => p.body.ack.instructions.length);
  assert.deepEqual(carrying.map((p) => p.answered.status ?? (p.answered.drop ? "drop" : 200)), [500, "drop", 500, 200]);
  for (const p of carrying) assert.deepEqual(p.body.ack, { instructions: [21], verdicts: [] }, "the same confirmation, pull after pull");
  await until(() => w.pulls[n + 1], "a pull after the confirmation");
  assert.deepEqual(w.pulls[n + 1].body.ack, EMPTY);
  assert.deepEqual(r.injected().map((p) => p.meta.instruction), ["21"], "failures inject nothing twice");
  assert.match(r.stderr(), /poll failed/);
  await r.stop();
});

test("the same number served twice: one channel notification, and it is confirmed again", async () => {
  // the Worker never sees the first confirmation (as if it were lost) and serves 31 again two pulls later,
  // then once more in the very answer to a pull that confirms it
  let step = 0;
  const w = await worker((body) => {
    if (body.hold) return {};
    step++;
    if (step === 1 || step === 3) return { instructions: [instruction(31)] };
    if (step === 5 && body.ack.instructions.includes(31)) return { instructions: [instruction(31)] };
    return {};
  });
  const r = await relay(w.base, dataFolder(), { RELAY_POLL_MS: "60" });
  await r.bind("sess-twice");
  const live = () => w.pulls.filter((p) => !p.body.hold);
  // step 3 serves it again (tick), step 4 confirms it at once; step 5 is the next tick: make it carry an ack
  await until(() => live().length >= 8, "eight pulls");
  const acks = live().map((p) => p.body.ack.instructions);
  assert.deepEqual(acks.slice(0, 5).map((a) => a.length), [0, 1, 0, 1, 0]);
  assert.deepEqual(acks[1], [31]);
  assert.deepEqual(acks[3], [31], "served again: confirmed again");
  assert.deepEqual(r.injected(), [{ content: "do 31", meta: { instruction: "31" } }], "exactly one notification");
  assert.match(r.stderr(), /instruction 31 already injected: confirmed again/);
  await r.stop();

  // served again in the answer to the pull that carried its confirmation: it stays to be confirmed
  let n = 0;
  const w2 = await worker((body) => (body.hold ? {} : ++n <= 2 ? { instructions: [instruction(32)] } : {}));
  const r2 = await relay(w2.base, dataFolder(), { RELAY_POLL_MS: "60" });
  await r2.bind("sess-twice-2");
  await until(() => w2.pulls.filter((p) => !p.body.hold).length >= 4, "four pulls");
  assert.deepEqual(w2.pulls.filter((p) => !p.body.hold).slice(0, 4).map((p) => p.body.ack.instructions), [[], [32], [32], []]);
  assert.equal(r2.injected().length, 1);
  await r2.stop();
});

test("the same number served again after a relay restart (new process, same data folder, same session): not injected, confirmed", async () => {
  const data = dataFolder();
  let serve = [instruction(41), instruction(42)];
  const w = await worker((body) => (body.hold ? {} : { instructions: serve.splice(0) }));
  const first = await relay(w.base, data);
  await first.bind("sess-restart");
  await until(() => first.injected().length === 2, "both injected");
  await first.stop(); // maybe before its confirmation left: the Worker serves both again, with a new one
  assert.equal(readdirSync(join(data, "delivery")).length, 1, "one memory file, in the data folder");
  assert.ok(!existsSync(join(scratch, "SomeProject")), "nothing is written in the project folder");

  const from = w.pulls.length;
  serve = [instruction(41), instruction(43), instruction(42)];
  const second = await relay(w.base, data);
  await second.bind("sess-restart");
  await until(() => second.injected().length, "the new one injected");
  const confirmed = await until(() => w.pulls.slice(from).find((p) => p.body.ack.instructions.length), "confirmation by the new process");
  assert.deepEqual(confirmed.body.ack.instructions, [41, 43, 42], "the two it never injected itself are confirmed with the new one");
  assert.deepEqual(second.injected(), [{ content: "do 43", meta: { instruction: "43" } }]);
  await second.stop();

  // another session with the same data folder has its own memory: the number is new to it
  serve = [instruction(41)];
  const other = await relay(w.base, data);
  await other.bind("sess-other");
  await until(() => other.injected().length, "injected in the other session");
  assert.equal(readdirSync(join(data, "delivery")).length, 2);
  await other.stop();
});

test("without a known session the memory is kept per project; an entry older than 30 minutes is forgotten", async () => {
  const data = dataFolder();
  let serve = [instruction(51)];
  const w = await worker((body) => (body.hold ? {} : { instructions: serve.splice(0) }));
  // the hook's placeholder was not resolved: the mode is known, the session is not
  const first = await relay(w.base, data);
  await first.bind("${session_id}");
  await until(() => first.injected().length, "injected without a session");
  assert.equal(w.pulls.at(-1).body.session_id, undefined);
  await first.stop();
  const env = { CLAUDE_PLUGIN_DATA: data };
  assert.deepEqual([...loadInjected(deliveryKey(null, "SomeProject"), env).keys()], ["51"]);

  serve = [instruction(51)];
  const from = w.pulls.length;
  const second = await relay(w.base, data);
  await second.bind("${session_id}");
  await until(() => w.pulls.slice(from).some((p) => p.body.ack.instructions.includes(51)), "confirmed by the new process");
  assert.deepEqual(second.injected(), []);
  await second.stop();

  // 31 minutes later the number is forgotten: the file is rewritten as it would be by then
  const { file } = deliveryPaths(deliveryKey("sess-old", "SomeProject"), env);
  writeFileSync(file, JSON.stringify({ v: 1, instructions: { 52: Date.now() - MEMORY_MS - 60_000, 53: Date.now() - 60_000 } }));
  serve = [instruction(52), instruction(53)];
  const third = await relay(w.base, data);
  await third.bind("sess-old");
  await until(() => third.injected().length, "the forgotten one injected");
  await until(() => w.pulls.at(-1).body.ack.instructions.length, "confirmation");
  assert.deepEqual(third.injected().map((p) => p.meta.instruction), ["52"], "53 is still remembered");
  assert.deepEqual(w.pulls.findLast((p) => p.body.ack.instructions.length).body.ack.instructions.toSorted(), [52, 53]);
  await third.stop();
});

test("the memory file: merge, expiry, unreadable content, sweep", () => {
  const env = { CLAUDE_PLUGIN_DATA: dataFolder() };
  const now = Date.now();
  assert.deepEqual([...loadInjected("k", env)], [], "no file: nothing known");
  assert.equal(saveInjected("k", [["1", now - 1000]], env, now), true);
  assert.equal(saveInjected("k", [[2, now], ["3", now - MEMORY_MS - 1]], env, now), true);
  assert.deepEqual([...loadInjected("k", env, now)], [["1", now - 1000], ["2", now]], "merged with what was there; an expired entry is not kept");
  assert.deepEqual([...loadInjected("k", env, now + MEMORY_MS - 500).keys()], ["2"], "entries expire one by one");
  assert.deepEqual([...loadInjected("other", env, now)], [], "one memory per key");
  const { dir, file } = deliveryPaths("k", env);
  assert.ok(file.startsWith(env.CLAUDE_PLUGIN_DATA) && !file.includes("k.json"), "in the data folder, under a hashed name");
  for (const junk of ["", "{", "[]", '{"v":2,"instructions":{"9":1}}', '{"v":1,"instructions":{"9":"x"}}']) {
    writeFileSync(file, junk);
    assert.deepEqual([...loadInjected("k", env, now)], []);
  }
  assert.equal(saveInjected("k", [["4", now]], env, now), true, "an unreadable file is replaced");
  // a folder that cannot be created: false, no throw
  const blocked = join(env.CLAUDE_PLUGIN_DATA, "a-file");
  writeFileSync(blocked, "");
  assert.equal(saveInjected("k", [["4", now]], { CLAUDE_PLUGIN_DATA: blocked }, now), false);
  assert.deepEqual([...loadInjected("k", { CLAUDE_PLUGIN_DATA: blocked }, now)], []);
  // sweep: a file nobody wrote for 30 minutes goes, a recent one stays
  mkdirSync(dir, { recursive: true });
  saveInjected("fresh", [["5", now]], env, now);
  const old = new Date(now - MEMORY_MS - 60_000);
  utimesSync(file, old, old);
  sweepDelivery(env, now);
  assert.equal(existsSync(file), false);
  assert.equal(existsSync(deliveryPaths("fresh", env).file), true);
  sweepDelivery({ CLAUDE_PLUGIN_DATA: blocked }, now); // no folder: no throw
});

test("verdicts: one the relay ignores is confirmed; one served twice is relayed once and confirmed twice", async () => {
  let serve = [];
  const w = await worker(() => ({ verdicts: serve.splice(0) }));
  const r = await relay(w.base, dataFolder(), { RELAY_POLL_MS: "60" });
  await r.bind("sess-verdict");
  r.send({ method: "notifications/claude/channel/permission_request", params: { request_id: "abcde", tool_name: "Bash", description: "List files", input_preview: "{}" } });
  await until(() => w.others.find((o) => o.path === "/permission-request"), "request relayed");

  // an id this relay never relayed, and one with no id at all
  serve = [{ request_id: "zzzzz", behavior: "allow" }, { behavior: "allow" }];
  const ignored = await until(() => w.pulls.find((p) => p.body.ack.verdicts.length), "confirmation of the ignored verdict");
  assert.deepEqual(ignored.body.ack, { instructions: [], verdicts: ["zzzzz"] });
  assert.deepEqual(r.verdicts(), [], "ignored, yet confirmed");

  serve = [{ request_id: "abcde", behavior: "deny" }];
  await until(() => r.verdicts().length, "verdict relayed");
  const once = await until(() => w.pulls.find((p) => p.body.ack.verdicts.includes("abcde")), "confirmation of the relayed verdict");
  await until(() => w.pulls.indexOf(once) < w.pulls.length - 1, "a pull after it");
  const from = w.pulls.length;
  serve = [{ request_id: "abcde", behavior: "allow" }]; // served again, and with another answer
  await until(() => w.pulls.slice(from).find((p) => p.body.ack.verdicts.includes("abcde")), "confirmed again");
  await until(() => w.pulls.at(-1).body.ack.verdicts.length === 0, "nothing left to confirm");
  assert.deepEqual(r.verdicts(), [{ request_id: "abcde", behavior: "deny" }], "relayed once, the first answer");
  await r.stop();
});

test("a Worker in the 2.1.0 shape (ignores proto and ack, never serves again): one delivery, one verdict, as before", async () => {
  // it reads project, session_id and hold only, and delivery is final
  const queue = { instructions: [], verdicts: [] };
  const seen = [];
  const w = await worker(({ project, session_id, hold }) => {
    seen.push({ project, session_id, hold });
    return hold ? {} : { instructions: queue.instructions.splice(0), verdicts: queue.verdicts.splice(0) };
  });
  const r = await relay(w.base, dataFolder(), { RELAY_POLL_MS: "200" });
  await until(() => seen.length, "first pull");
  assert.deepEqual(seen[0], { project: "SomeProject", session_id: undefined, hold: true });
  queue.instructions.push({ id: 7, text: "old shape" }); // no `evidence` level either
  await r.bind("sess-old-worker");
  await until(() => r.injected().length, "delivery");
  r.send({ method: "notifications/claude/channel/permission_request", params: { request_id: "fghij", tool_name: "Bash", description: "d", input_preview: "{}" } });
  await until(() => w.others.length, "request relayed");
  assert.deepEqual(w.others[0], { path: "/permission-request", body: { project: "SomeProject", session_id: "sess-old-worker", request_id: "fghij", tool_name: "Bash", description: "d", input_preview: "{}" } }, "the other routes carry nothing new");
  queue.verdicts.push({ request_id: "fghij", behavior: "allow" });
  await until(() => r.verdicts().length, "verdict");
  const count = w.pulls.length;
  await until(() => w.pulls.length >= count + 3, "the relay keeps polling");
  assert.deepEqual(r.injected(), [{ content: "old shape", meta: { instruction: "7" } }]);
  assert.deepEqual(r.verdicts(), [{ request_id: "fghij", behavior: "allow" }]);
  assert.deepEqual(w.pulls.at(-1).body.ack, EMPTY, "a 200 from an old Worker empties the ack as well: nothing piles up");
  assert.ok(seen.slice(1).every((s) => s.project === "SomeProject"));
  assert.ok(!/poll failed/.test(r.stderr()));
  await r.stop();
});

test("no tight loop: one immediate pull per tick for a Worker that repeats itself, five in a row at most for one that always has something new", async () => {
  // repeats the same instruction in every answer, for ever
  const repeat = await worker((body) => (body.hold ? {} : { instructions: [instruction(61)] }));
  const r = await relay(repeat.base, dataFolder(), { RELAY_POLL_MS: "5000" });
  await r.bind("sess-loop");
  await until(() => r.injected().length, "injected");
  await sleep(500);
  const live = repeat.pulls.filter((p) => !p.body.hold);
  assert.equal(live.length, 2, "the pull that brought it, one immediate pull that brought nothing new, then the tick is awaited");
  assert.deepEqual(live.map((p) => p.body.ack.instructions), [[], [61]]);
  assert.equal(r.injected().length, 1);
  await r.stop();

  // a new instruction in every answer, for ever
  let next = 100;
  const flood = await worker((body) => (body.hold ? {} : { instructions: [instruction(next++)] }));
  const r2 = await relay(flood.base, dataFolder(), { RELAY_POLL_MS: "5000" });
  await r2.bind("sess-flood");
  await until(() => r2.injected().length >= 6, "six injected");
  await sleep(500);
  const pulls = flood.pulls.filter((p) => !p.body.hold);
  assert.equal(pulls.length, 6, "one pull and five in a row, then the tick is awaited");
  assert.deepEqual(pulls.map((p) => p.body.ack.instructions), [[], [100], [101], [102], [103], [104]]);
  assert.deepEqual(r2.injected().map((p) => p.meta.instruction), ["100", "101", "102", "103", "104", "105"]);
  await r2.stop();
});

test("an instruction handed over while the relay holds is neither injected nor confirmed; served again in a safe mode, it is injected", async () => {
  // a Worker that ignores `hold`: the relay is the last barrier, and it does not claim a delivery that did not happen
  let serve = [instruction(71)];
  const w = await worker(() => ({ instructions: serve.splice(0) }));
  const r = await relay(w.base, dataFolder(), { RELAY_POLL_MS: "60" });
  await r.bind("sess-held", "bypassPermissions");
  await until(() => /instruction 71 dropped/.test(r.stderr()), "dropped");
  const n = w.pulls.length;
  await until(() => w.pulls.length >= n + 3, "more pulls");
  assert.ok(w.pulls.every((p) => p.body.hold === true && p.body.ack.instructions.length === 0), "held, and nothing confirmed");
  assert.deepEqual(r.injected(), []);
  await r.bind("sess-held", "default");
  serve = [instruction(71)];
  await until(() => r.injected().length, "injected once the mode is safe");
  await until(() => w.pulls.some((p) => p.body.ack.instructions.includes(71)), "and confirmed then");
  await r.stop();
});

test("tags: the text of an instruction reaches the channel notification character for character", async () => {
  const texts = [
    "do <b>this</b> then <system-reminder>x</system-reminder> and a\\<b",
    '<channel source="x" instruction="1">nested</channel> </channel> <!-- c --> <?p?> <![CDATA[x]]> &lt;b&gt; &amp;',
    "back\\slashes \\\\ \\n \\u003c \\< <\\b> quote \" apostrophe ' tab\t newline\nline two\r\n \u2028 \u00e9 \ud83d\ude00 <",
    "",
  ];
  let serve = texts.map((text, i) => ({ id: 80 + i, text }));
  const w = await worker((body) => (body.hold ? {} : { instructions: serve.splice(0) }));
  const r = await relay(w.base, dataFolder());
  await r.bind("sess-tags");
  await until(() => r.injected().length === texts.length, "all injected");
  r.injected().forEach((params, i) => {
    assert.equal(params.content, texts[i], `text ${i} is unchanged`);
    assert.deepEqual(params, { content: texts[i], meta: { instruction: String(80 + i) } }, "and nothing is added around it");
  });
  // the other direction: a message that quotes a U+2028 is one message, not two unreadable halves
  r.send({ method: "notifications/claude/channel/permission_request", params: { request_id: "klmno", tool_name: "Bash", description: "a\u2028b \u2029 <b>", input_preview: "a\\<b" } });
  const relayed = await until(() => w.others.find((o) => o.path === "/permission-request"), "request relayed");
  assert.deepEqual([relayed.body.description, relayed.body.input_preview], ["a\u2028b \u2029 <b>", "a\\<b"]);
  assert.ok(!/unreadable message/.test(r.stderr()));
  await r.stop();
});

test("the first pull with a session id after pulls without one says `bound`, once", async () => {
  const w = await worker(() => ({}));
  const r = await relay(w.base, dataFolder(), { RELAY_POLL_MS: "150" });
  await until(() => w.pulls.length >= 1, "a pull without a session");
  assert.equal(w.pulls[0].body.session_id, undefined);
  assert.equal(w.pulls[0].body.bound, undefined);
  await r.bind("sess-bound");
  await until(() => w.pulls.filter((p) => p.body.session_id === "sess-bound").length >= 3, "three pulls with the session");
  const withSession = w.pulls.filter((p) => p.body.session_id === "sess-bound");
  assert.deepEqual(withSession.map((p) => p.body.bound), [true, undefined, undefined].concat(withSession.slice(3).map(() => undefined)));
  await r.stop();
});
