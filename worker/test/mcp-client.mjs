// Client MCP minimal pour les tests : le point /mcp est sans état, un POST JSON-RPC suffit.
let seq = 0;
export async function rpc(base, token, method, params = {}) {
  const res = await fetch(`${base}/mcp`, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream", ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: JSON.stringify({ jsonrpc: "2.0", id: ++seq, method, params }),
  });
  if (!res.ok) throw Object.assign(new Error(`HTTP ${res.status}`), { status: res.status });
  const raw = await res.text();
  const msg = JSON.parse(/^\s*\{/.test(raw) ? raw : raw.split("\n").filter((l) => l.startsWith("data:")).pop().slice(5));
  if (msg.error) throw new Error(`${method} : ${msg.error.message}`);
  return msg.result;
}
/** Les quatre outils d'origine, et l'outil de diagnostic des tâches MCP. */
export const TOOLS = ["answer_permission", "close_mission", "evidence", "journal", "last_report", "mission_status", "open_mission", "pause", "send_instruction", "status", "task_probe", "wait_for_instruction"];
export const toolNames = async (base, token) => (await rpc(base, token, "tools/list")).tools.map((t) => t.name).sort();
export async function callTool(base, token, name, args) {
  const r = await rpc(base, token, "tools/call", { name, arguments: args });
  if (r.isError) throw new Error(`${name} : ${r.content?.[0]?.text}`);
  return r.content[0].text;
}

// Révision 2026-07-28 : pas d'initialisation, chaque requête porte sa révision et ses capacités dans `_meta`.
export const TASKS_EXTENSION = "io.modelcontextprotocol/tasks";
export const DECLARES_TASKS = { elicitation: {}, extensions: { [TASKS_EXTENSION]: {} } };
/** Renvoie le message JSON-RPC entier (résultat ou erreur) et le code HTTP : les tests lisent les deux. */
export async function rpc2026(base, token, method, params = {}, capabilities = DECLARES_TASKS, name) {
  const res = await fetch(`${base}/mcp`, {
    method: "POST",
    headers: {
      "content-type": "application/json", accept: "application/json, text/event-stream", authorization: `Bearer ${token}`,
      "mcp-protocol-version": "2026-07-28", "mcp-method": method, ...(name ? { "mcp-name": name } : {}),
    },
    body: JSON.stringify({
      jsonrpc: "2.0", id: ++seq, method,
      params: { ...params, _meta: { "io.modelcontextprotocol/protocolVersion": "2026-07-28", "io.modelcontextprotocol/clientCapabilities": capabilities } },
    }),
  });
  const raw = await res.text();
  const msg = JSON.parse(/^\s*\{/.test(raw) ? raw : raw.split("\n").filter((l) => l.startsWith("data:")).pop().slice(5));
  return { http: res.status, result: msg.result, error: msg.error };
}

/** Clé `_meta` du compteur de requêtes D1 (instances de test lancées avec COUNT_QUERIES=1). */
export const QUERIES_META = "passe-plat/d1Queries";
/** Appelle un outil et renvoie le texte avec le nombre de requêtes D1 de l'invocation. */
export async function callCounted(base, token, name, args) {
  const r = await rpc(base, token, "tools/call", { name, arguments: args });
  if (r.isError) throw new Error(`${name} : ${r.content?.[0]?.text}`);
  return { text: r.content[0].text, queries: r._meta?.[QUERIES_META] };
}
