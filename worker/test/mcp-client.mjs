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
export const toolNames = async (base, token) => (await rpc(base, token, "tools/list")).tools.map((t) => t.name).sort();
export async function callTool(base, token, name, args) {
  const r = await rpc(base, token, "tools/call", { name, arguments: args });
  if (r.isError) throw new Error(`${name} : ${r.content?.[0]?.text}`);
  return r.content[0].text;
}
