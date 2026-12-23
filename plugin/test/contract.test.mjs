// The contract between the forwarding hook and the Worker, read from both sources.
// `hooks/forward.mjs` only sends the fields of FORWARDED, plus three of its own. If the Worker starts reading a
// field of a hook event that the hook does not send, a feature breaks without a sound once the plugin is
// updated: this suite fails first. It reads source text only: no process, no network.
import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const at = (path) => fileURLToPath(new URL(`../../${path}`, import.meta.url));
const WORKER_HOOKS = at("worker/src/hooks.ts");
const WORKER_INDEX = at("worker/src/index.ts");
const FORWARD = at("plugin/hooks/forward.mjs");
// The plugin may be installed without the Worker next to it: nothing to compare then.
const skip = existsSync(WORKER_HOOKS) && existsSync(WORKER_INDEX) ? false : "the Worker sources are not next to the plugin";

/** What the hook adds itself, each with the piece of source that proves it. */
const OWN = { project_dir: "project_dir: dir", sent_at: "sent_at: sentAt", evidence: "evidence" };

/** The fields the hook sends: FORWARDED, read from the source, and its own three. */
export function sentFields(forwardSource) {
  const list = /const FORWARDED = new Set\(\[([\s\S]*?)\]\)/.exec(forwardSource);
  assert.ok(list, "FORWARDED is no longer a literal Set in hooks/forward.mjs: update this suite");
  const forwarded = [...list[1].matchAll(/"([a-z_]+)"/g)].map((m) => m[1]);
  assert.ok(forwarded.length > 0, "FORWARDED is empty");
  for (const [field, proof] of Object.entries(OWN)) assert.ok(forwardSource.includes(proof), `the hook no longer adds ${field}`);
  return new Set([...forwarded, ...Object.keys(OWN)]);
}

/**
 * The fields of a hook event the Worker reads on /hook, /hook/idle and /hook/permission: every `body.<field>`
 * of src/hooks.ts outside addPermissionRequest (that one serves /permission-request, fed by the relay).
 * Also checks that the event cannot be read by a path this reading would not see.
 */
export function readFields(hooksSource, indexSource) {
  const start = hooksSource.indexOf("export async function addPermissionRequest");
  assert.ok(start > 0, "addPermissionRequest is gone from src/hooks.ts: update this suite");
  const end = hooksSource.indexOf("\n}\n", start);
  const events = hooksSource.slice(0, start) + hooksSource.slice(end);

  assert.ok(!/\bbody\s*\[/.test(events), "src/hooks.ts reads a hook event by a computed key: this suite cannot follow it");
  assert.ok(!/\.\.\.\s*body\b|JSON\.stringify\(\s*body\b|Object\.(keys|entries|values)\(\s*body\b/.test(events), "src/hooks.ts copies or lists a whole hook event");
  // The event is only handed to functions of this same file, whose reads are counted below.
  const handed = [...events.matchAll(/\b([A-Za-z_]\w*)\(([^()]*)\)/g)]
    .filter((m) => /(^|[\s,])body\s*(,|$)/.test(m[2]))
    .map((m) => m[1]);
  for (const name of handed) {
    assert.ok(["applyEvent", "sentAtOf"].includes(name), `src/hooks.ts hands the hook event to ${name}(): check what it reads, then add it here`);
  }
  // In src/index.ts the hook routes hand the event to applyHook and read nothing of it themselves.
  const hookBranch = /if \(hookRoute\) \{([\s\S]*?)\n {6}\}/.exec(indexSource);
  assert.ok(hookBranch, "the hook branch of src/index.ts changed shape: update this suite");
  assert.ok(!/\bbody\.[a-z_]+/.test(hookBranch[1]), "src/index.ts reads a field of a hook event itself");
  assert.match(hookBranch[1], /applyHook\(env, hookRoute, body\)/);

  return new Set([...events.matchAll(/\bbody\.([a-z_]+)/g)].map((m) => m[1]));
}

/** Fields the Worker reads and the hook does not send. */
export const missing = (read, sent) => [...read].filter((f) => !sent.has(f)).sort();

test("contract: every field of a hook event the Worker reads is sent by the forwarding hook", { skip }, () => {
  const sent = sentFields(readFileSync(FORWARD, "utf8"));
  const read = readFields(readFileSync(WORKER_HOOKS, "utf8"), readFileSync(WORKER_INDEX, "utf8"));
  assert.deepEqual(missing(read, sent), [], "the Worker reads fields of a hook event that hooks/forward.mjs does not send: add them to FORWARDED");
  // And nothing leaves for nothing: a field no longer read should stop being sent.
  assert.deepEqual(missing(sent, read), [], "hooks/forward.mjs sends fields the Worker no longer reads");
});

test("contract: the comparison does fail when the Worker reads one more field, directly or through a helper", { skip }, () => {
  const sent = sentFields(readFileSync(FORWARD, "utf8"));
  const hooks = readFileSync(WORKER_HOOKS, "utf8");
  const index = readFileSync(WORKER_INDEX, "utf8");
  const marker = "export async function applyHook(";
  assert.ok(hooks.includes(marker));
  const direct = hooks.replace(marker, `const extra = (body: Record<string, unknown>) => str(body.transcript_path);\n${marker}`);
  assert.deepEqual(missing(readFields(direct, index), sent), ["transcript_path"]);
  const helper = hooks.replace(marker, `const look = (body: Record<string, unknown>) => elsewhere(body);\n${marker}`);
  assert.throws(() => readFields(helper, index), /hands the hook event to elsewhere\(\)/);
  const computed = hooks.replace(marker, `const pick = (body: Record<string, unknown>, k: string) => body[k];\n${marker}`);
  assert.throws(() => readFields(computed, index), /computed key/);
});
