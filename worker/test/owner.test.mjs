// Mode par défaut (secret propriétaire, sans GitHub ni PUBLIC_URL) contre une seconde instance :
//   wrangler dev --local --port 8788 --persist-to .wrangler/state-owner --env-file test/owner.vars
import test from "node:test";
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { callTool, toolNames } from "./mcp-client.mjs";

const BASE = process.env.OWNER_URL ?? "http://localhost:8788";
const SECRET = "test-owner-secret-0123456789";
const HOOK = "test-hook-token";
const REDIRECT = "https://client.example/callback";
const run = Date.now().toString(36);
const b64url = (buf) => buf.toString("base64url");
const cookiesOf = (res) => res.headers.getSetCookie().map((c) => c.split(";")[0]).filter((c) => !/=$/.test(c));

async function start() {
  const reg = await fetch(`${BASE}/oauth/register`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ client_name: "Client de test", redirect_uris: [REDIRECT], token_endpoint_auth_method: "none", grant_types: ["authorization_code", "refresh_token"], response_types: ["code"] }),
  });
  assert.equal(reg.status, 201);
  const clientId = (await reg.json()).client_id;
  const verifier = b64url(randomBytes(32));
  const q = new URLSearchParams({
    response_type: "code", client_id: clientId, redirect_uri: REDIRECT, state: "xyz", scope: "mcp",
    code_challenge: b64url(createHash("sha256").update(verifier).digest()), code_challenge_method: "S256", resource: `${BASE}/mcp`,
  });
  const page = await fetch(`${BASE}/authorize?${q}`, { redirect: "manual" });
  const html = await page.text();
  assert.equal(page.status, 200, html);
  return { clientId, verifier, html, cookie: cookiesOf(page).join("; "), handle: /name="handle" value="([^"]+)"/.exec(html)[1] };
}
const submit = (s, fields) =>
  fetch(`${BASE}/authorize`, {
    method: "POST", redirect: "manual",
    headers: { "content-type": "application/x-www-form-urlencoded", cookie: s.cookie },
    body: new URLSearchParams({ handle: s.handle, ...fields }),
  });
async function exchange(s, code) {
  const r = await fetch(`${BASE}/oauth/token`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ grant_type: "authorization_code", code, client_id: s.clientId, redirect_uri: REDIRECT, code_verifier: s.verifier, resource: `${BASE}/mcp` }),
  });
  return { status: r.status, json: await r.json() };
}

let token;

test("sans PUBLIC_URL : l'émetteur est l'origine de la requête", async () => {
  const as = await (await fetch(`${BASE}/.well-known/oauth-authorization-server`)).json();
  assert.equal(as.issuer, BASE);
  assert.equal(as.token_endpoint, `${BASE}/oauth/token`);
  const prm = await (await fetch(`${BASE}/.well-known/oauth-protected-resource/mcp`)).json();
  assert.equal(prm.resource, `${BASE}/mcp`);
});

test("secret propriétaire : champ sur la page, secret faux ou absent -> 403 sans code, bon secret -> jeton -> /mcp", async () => {
  const s = await start();
  assert.match(s.html, /type="password" name="secret"/);
  assert.doesNotMatch(s.html, /GitHub/);
  for (const secret of ["", "mauvais", SECRET + "x", SECRET.slice(0, -1)]) {
    const r = await submit(s, { decision: "approve", secret });
    assert.equal(r.status, 403, `« ${secret} » doit être refusé`);
    assert.equal(r.headers.get("location"), null);
  }
  const absent = await submit(s, { decision: "approve" });
  assert.equal(absent.status, 403);
  // le consentement n'a pas été consommé par les essais ratés : le bon secret passe avec le même formulaire
  const ok = await submit(s, { decision: "approve", secret: SECRET });
  assert.equal(ok.status, 302, await ok.clone().text());
  const loc = new URL(ok.headers.get("location"));
  assert.equal(loc.origin + loc.pathname, REDIRECT);
  assert.equal(loc.searchParams.get("state"), "xyz");
  const t = await exchange(s, loc.searchParams.get("code"));
  assert.equal(t.status, 200, JSON.stringify(t.json));
  token = t.json.access_token;
  assert.deepEqual(await toolNames(BASE, token), ["answer_permission", "last_report", "send_instruction", "status"]);
});

test("secret propriétaire : refus -> access_denied ; bon secret sans le cookie du navigateur -> refusé ; /callback inconnu", async () => {
  const s = await start();
  const denied = await submit(s, { decision: "deny" });
  assert.equal(new URL(denied.headers.get("location")).searchParams.get("error"), "access_denied");
  const s2 = await start();
  const noCookie = await submit({ ...s2, cookie: "" }, { decision: "approve", secret: SECRET });
  assert.notEqual(noCookie.status, 302);
  assert.equal((await fetch(`${BASE}/callback?code=x&state=y`)).status, 404);
  await assert.rejects(toolNames(BASE, "jeton-bidon"), /401/);
  await assert.rejects(toolNames(BASE, SECRET), /401/, "le secret propriétaire n'est pas un jeton d'accès");
});

test("conservation par défaut : seul le rapport final est gardé", async () => {
  assert.ok(token, "dépend du test de connexion");
  const project = `proj-${run}-conserv`;
  const hook = (body) =>
    fetch(`${BASE}/hook`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${HOOK}` },
      body: JSON.stringify({ session_id: `s-${run}`, cwd: `/w/${project}`, background_tasks: [], session_crons: [], ...body }),
    });
  await hook({ hook_event_name: "Stop", last_assistant_message: "point d'étape confidentiel" });
  assert.match(await callTool(BASE, token, "last_report", { project, final_only: false }), /Aucun rapport/);
  await hook({ hook_event_name: "Stop", last_assistant_message: "RAPPORT FINAL : fait" });
  await hook({ hook_event_name: "Stop", last_assistant_message: "autre étape confidentielle" });
  const out = await callTool(BASE, token, "last_report", { project, final_only: false });
  assert.match(out, /RAPPORT FINAL : fait/);
  assert.doesNotMatch(out, /confidentiel/);
  assert.match(out, /a terminé d'autres tours depuis ce rapport/);
});
