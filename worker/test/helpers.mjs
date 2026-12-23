// Aides communes aux suites qui jouent une session Claude Code contre une instance locale.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { callCounted, callTool } from "./mcp-client.mjs";

const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);
/**
 * Garde-fou : l'adresse de base d'une suite, lue dans la variable d'environnement `name` (ou, à défaut, `fallback`).
 * Lève une erreur si son hôte n'est pas cette machine, avant toute requête. Le message ne recopie pas l'adresse.
 */
export function localUrl(name, fallback, env = process.env) {
  const value = env[name] ?? fallback;
  let host = null;
  try {
    const u = new URL(value);
    if (u.protocol === "http:" || u.protocol === "https:") host = u.hostname;
  } catch {}
  if (!LOCAL_HOSTS.has(host)) throw new Error(`${name} n'est pas locale : les tests ne s'adressent qu'à localhost`);
  return value;
}

export const URL_ = localUrl("RELAY_URL", "http://localhost:8787");
export const HOOK = process.env.HOOK_TOKEN ?? "test-hook-token-0123456789-abcdefghij";
export const MCP = process.env.MCP_TOKEN ?? "test-mcp-token";
export const run = Date.now().toString(36) + Math.floor(Math.random() * 1296).toString(36);

export const post = (path, body, token = HOOK) =>
  fetch(URL_ + path, {
    method: "POST",
    headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: JSON.stringify(body),
  });

export async function hook(path, body) {
  const r = await post(path, body);
  assert.equal(r.status, 204, `${path} ${body.hook_event_name ?? ""} -> ${r.status}`);
}

export const call = (name, args) => callTool(URL_, MCP, name, args);
export const counted = (name, args) => callCounted(URL_, MCP, name, args);

let n = 0;
/** Une session fictive : ses évènements de hook, son relais (relevé de /pull), ses demandes d'autorisation. */
export function session(label) {
  const id = `${label.slice(0, 4)}-${run}-${++n}`;
  const project = `proj-${run}-${label}-${n}`;
  const base = { session_id: id, cwd: `/home/u/work/${project}` };
  const event = (name, extra = {}) => hook("/hook", { ...base, hook_event_name: name, ...extra });
  return {
    id, project, base, event,
    submit: (prompt = "fais X", extra = {}) => event("UserPromptSubmit", { prompt, permission_mode: "default", ...extra }),
    stop: (msg, extra = {}) => event("Stop", { last_assistant_message: msg, background_tasks: [], session_crons: [], ...extra }),
    idle: () => hook("/hook/idle", { ...base, hook_event_name: "Notification", notification_type: "idle_prompt", message: "idle" }),
    pull: async (extra = {}) => (await post("/pull", { project, session_id: id, ...extra })).json(),
    ask: (request_id, tool_name = "Bash", description = "Liste les fichiers", input_preview = '{"command":"ls"}') =>
      post("/permission-request", { project, session_id: id, request_id, tool_name, description, input_preview }),
  };
}

/** La balise telle que Claude Code la met dans le prompt d'une consigne injectée par le canal. */
export const balise = (num, corps = "fais Y") => `<channel source="plugin:passe-plat:relay" instruction="${num}">\n${corps}\n</channel>`;

/** Envoie une consigne et renvoie son numéro, lu dans la réponse. */
export async function envoie(args) {
  const out = await call("send_instruction", args);
  const m = /Consigne n° (\d+) mise en file/.exec(out);
  assert.ok(m, out);
  return Number(m[1]);
}

/** Session ouverte et à l'écoute, consigne envoyée, remise au relais, puis prise en charge par un prompt qui porte sa balise. */
export async function enCours(label, text = "fais Y") {
  const s = session(label);
  await s.submit("premier prompt");
  await s.stop("prêt");
  await s.pull();
  const num = await envoie({ project: s.project, text, session: s.id });
  const { instructions } = await s.pull();
  assert.deepEqual(instructions.map((i) => i.id), [num]);
  await s.submit(balise(num, text));
  return { s, num };
}

// Vieillit des lignes de la base locale (tests marqués BACKDATE seulement).
export const sql = (command) =>
  execFileSync("npx", ["wrangler", "d1", "execute", "passe-plat", "--local", "--persist-to", ".wrangler/state", "--command", command], { stdio: "pipe" });

// Identifiants de demande propres à cette exécution : cinq minuscules de a à z, sans l.
export const rid = () => Array.from({ length: 5 }, () => "abcdefghijkmnopqrstuvwxyz"[Math.floor(Math.random() * 25)]).join("");
