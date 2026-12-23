// Confirmed delivery: the relay's memory of the instruction numbers it has already injected.
// The Worker serves again what was delivered and not confirmed; this memory is what keeps the relay from
// injecting the same instruction twice, across a restart too. It lives in the plugin's data folder (never in
// the project), one small file per session, or per project while the relay does not know its session.
// Node built-ins only. Nothing here throws: a memory that cannot be read or written is an empty one.
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { dataDir } from "./evidence.mjs";

/** How long an injected number is remembered. The Worker stops serving an item again well before that. */
export const MEMORY_MS = 30 * 60 * 1000;

/** The name a memory is filed under: the session when it is known, the project otherwise. */
export const deliveryKey = (sessionId, project) => (sessionId ? `session:${sessionId}` : `project:${project}`);

export function deliveryPaths(key, env = process.env) {
  const dir = join(dataDir(env), "delivery");
  return { dir, file: join(dir, `${createHash("sha256").update(String(key)).digest("hex").slice(0, 32)}.json`) };
}

const remove = (file) => {
  try {
    rmSync(file, { force: true });
  } catch {}
};

/** The numbers injected under this key in the last 30 minutes: Map of String(number) -> time of injection. */
export function loadInjected(key, env = process.env, now = Date.now()) {
  const known = new Map();
  try {
    const stored = JSON.parse(readFileSync(deliveryPaths(key, env).file, "utf8"));
    if (stored?.v !== 1 || !stored.instructions || typeof stored.instructions !== "object") return known;
    for (const [id, at] of Object.entries(stored.instructions)) {
      if (Number.isFinite(at) && now - at <= MEMORY_MS) known.set(id, at);
    }
  } catch {} // no file, or an unreadable one: nothing is known
  return known;
}

/**
 * Adds numbers to the memory of this key. What the file already holds is kept (another process may have
 * written it), entries older than 30 minutes are dropped. Returns false when the file could not be written.
 */
export function saveInjected(key, entries, env = process.env, now = Date.now()) {
  try {
    const p = deliveryPaths(key, env);
    const merged = loadInjected(key, env, now);
    for (const [id, at] of entries) {
      if (Number.isFinite(at) && now - at <= MEMORY_MS) merged.set(String(id), at);
    }
    mkdirSync(p.dir, { recursive: true, mode: 0o700 });
    const tmp = `${p.file}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify({ v: 1, instructions: Object.fromEntries(merged) }), { mode: 0o600 });
    renameSync(tmp, p.file);
    return true;
  } catch {
    return false;
  }
}

/** Deletes the memories nobody wrote for 30 minutes: every entry in them has expired. */
export function sweepDelivery(env = process.env, now = Date.now()) {
  const { dir } = deliveryPaths("", env);
  let names = [];
  try {
    names = readdirSync(dir);
  } catch {}
  for (const name of names) {
    try {
      if (now - statSync(join(dir, name)).mtimeMs > MEMORY_MS) remove(join(dir, name));
    } catch {}
  }
}
