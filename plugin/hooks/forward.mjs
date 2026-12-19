#!/usr/bin/env node
// Forwards one hook event (JSON on stdin) to the passe-plat Worker.
// Usage: node forward.mjs <hook | hook/idle | hook/permission>
// Never fails the hook: it stays silent and exits 0 whatever happens, so a relay
// outage cannot disturb the session. PASSE_PLAT_DEBUG=1 prints the reason on stderr.
const route = process.argv[2] ?? "hook";
const base = (process.env.CLAUDE_PLUGIN_OPTION_RELAY_URL ?? process.env.RELAY_URL ?? "").replace(/\/+$/, "");
const token = process.env.CLAUDE_PLUGIN_OPTION_HOOK_TOKEN ?? process.env.RELAY_HOOK_TOKEN ?? "";
const debug = (m) => process.env.PASSE_PLAT_DEBUG && process.stderr.write(`[passe-plat] ${m}\n`);

try {
  if (!/^https?:\/\//.test(base) || !token) throw new Error("relay_url or hook_token is not configured");
  let body = "";
  for await (const chunk of process.stdin) body += chunk;
  // cwd follows the session's `cd`; the project folder does not. The Worker files the session under it.
  const dir = process.env.CLAUDE_PROJECT_DIR;
  if (dir) {
    try {
      body = JSON.stringify({ ...JSON.parse(body), project_dir: dir });
    } catch {} // not JSON: sent as is, the Worker answers 400
  }
  const res = await fetch(`${base}/${route}`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
    body,
    // Short on purpose: these hooks run in the foreground (SessionEnd hooks share 1.5 s).
    signal: AbortSignal.timeout(body.includes('"SessionEnd"') ? 1200 : 3000),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
} catch (err) {
  debug(`${route}: ${err?.message ?? err}`);
}
process.exit(0);
