// Mode par défaut (secret propriétaire, sans GitHub ni PUBLIC_URL) contre une seconde instance :
//   wrangler dev --local --port 8788 --persist-to .wrangler/state-owner --env-file test/owner.vars
import test from "node:test";
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { execFileSync } from "node:child_process";
import { TOOLS, callTool, toolNames } from "./mcp-client.mjs";
import { localUrl } from "./helpers.mjs";

const BASE = localUrl("OWNER_URL", "http://localhost:8788");
const SECRET = "test-owner-secret-0123456789";
const HOOK = "test-hook-token-0123456789-abcdefghij";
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
// Le compteur d'essais est tenu par adresse et survit dix minutes dans la base locale : chaque exécution a la sienne.
const RUN_IP = `192.0.2.1-${Date.now().toString(36)}`;
const submit = (s, fields, ip = RUN_IP) =>
  fetch(`${BASE}/authorize`, {
    method: "POST", redirect: "manual",
    headers: { "content-type": "application/x-www-form-urlencoded", cookie: s.cookie, "CF-Connecting-IP": ip },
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
  // D'une autre adresse : cinq essais ratés par adresse bloqueraient le sixième, même bon (voir le dernier test).
  const absent = await submit(s, { decision: "approve" }, `198.51.100.7-${Date.now().toString(36)}`);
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
  assert.deepEqual(await toolNames(BASE, token), TOOLS);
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

test("secret propriétaire : cinq essais ratés par adresse en dix minutes, le sixième est refusé sans être comparé", async () => {
  const ip = `203.0.113.${1 + Math.floor(Math.random() * 250)}-${Date.now().toString(36)}`;
  const s = await start();
  for (let i = 0; i < 5; i++) assert.equal((await submit(s, { decision: "approve", secret: `faux-${i}` }, ip)).status, 403);
  // Le bon secret lui-même est refusé : l'essai n'est pas comparé.
  const sixth = await submit(s, { decision: "approve", secret: SECRET }, ip);
  assert.equal(sixth.status, 429);
  assert.ok(Number(sixth.headers.get("retry-after")) > 0);
  assert.match(await sixth.text(), /Trop d'essais du secret propriétaire/);
  assert.equal((await submit(s, { decision: "approve", secret: SECRET }, ip)).status, 429);
  // Une autre adresse n'est pas touchée, et le consentement n'a pas été consommé par les refus.
  const other = await submit(s, { decision: "approve", secret: SECRET }, `${ip}-autre`);
  assert.equal(other.status, 302);
  // Un bon secret remet le compteur de son adresse à zéro : quatre ratés, un bon, puis de nouveau quatre ratés passent.
  const ip2 = `${ip}-b`;
  for (let round = 0; round < 2; round++) {
    const t = await start();
    for (let i = 0; i < 4; i++) assert.equal((await submit(t, { decision: "approve", secret: "faux" }, ip2)).status, 403);
    assert.equal((await submit(t, { decision: "approve", secret: SECRET }, ip2)).status, 302);
  }
});

test("secret propriétaire : vingt essais simultanés d'une même adresse, cinq comparés au plus", async () => {
  const ip = `203.0.113.77-${Date.now().toString(36)}-c`;
  const s = await start();
  const codes = (await Promise.all(Array.from({ length: 20 }, (_, i) => submit(s, { decision: "approve", secret: `faux-${i}` }, ip)))).map((r) => r.status);
  assert.equal(codes.filter((c) => c === 403).length, 5, codes.join(","));
  assert.equal(codes.filter((c) => c === 429).length, 15, codes.join(","));
  // Le compteur est écrit avant la comparaison : le bon secret est refusé ensuite, sans être comparé.
  assert.equal((await submit(s, { decision: "approve", secret: SECRET }, ip)).status, 429);
});

test("secret propriétaire : en IPv6, le compteur est celui du /64", async () => {
  const hex = () => (1 + Math.floor(Math.random() * 0xfffe)).toString(16);
  const [a, b] = [hex(), hex()];
  const s = await start();
  // Cinq adresses du même /64, sous plusieurs écritures de la même adresse.
  const same = [`2001:db8:${a}:${b}::1`, `2001:db8:${a}:${b}::2`, `2001:DB8:${a}:${b}:0:0:0:3`, `2001:db8:${a}:${b}:aaaa:bbbb:cccc:dddd`, `2001:0db8:${a.padStart(4, "0")}:${b.padStart(4, "0")}::5`];
  for (const ip of same) assert.equal((await submit(s, { decision: "approve", secret: "faux" }, ip)).status, 403, ip);
  assert.equal((await submit(s, { decision: "approve", secret: SECRET }, `2001:db8:${a}:${b}:1:2:3:4`)).status, 429, "sixième essai du même /64");
  // Un autre /64, et une adresse IPv4, ont chacun le leur.
  const c = (((parseInt(b, 16) + 1) & 0xffff) || 1).toString(16);
  assert.equal((await submit(s, { decision: "approve", secret: "faux" }, `2001:db8:${a}:${c}::1`)).status, 403);
  assert.equal((await submit(s, { decision: "approve", secret: SECRET }, `2001:db8:${a}:${c}::1`)).status, 302);
  assert.equal((await submit(await start(), { decision: "approve", secret: SECRET }, `::ffff:192.0.2.${1 + Math.floor(Math.random() * 250)}`)).status, 302, "IPv4 portée en IPv6 : son propre compteur");
});

test("secret propriétaire : si le compteur ne peut pas être écrit, l'essai est refusé sans être comparé", { skip: process.env.OWNER_URL ? "instance locale seulement" : false }, async () => {
  const sql = (command) => execFileSync("npx", ["wrangler", "d1", "execute", "passe-plat", "--local", "--persist-to", ".wrangler/state-owner", "--command", command], { stdio: "pipe" });
  const ip = `198.51.100.9-${Date.now().toString(36)}-err`;
  const trigger = `essai_compteur_${Date.now().toString(36)}`;
  const s = await start();
  sql(`CREATE TRIGGER ${trigger} BEFORE INSERT ON owner_tries WHEN NEW.key = '${ip}' BEGIN SELECT RAISE(ABORT, 'essai : compteur refusé'); END`);
  try {
    const r = await submit(s, { decision: "approve", secret: SECRET }, ip);
    assert.equal(r.status, 503);
    assert.equal(r.headers.get("location"), null);
    assert.match(await r.text(), /Connexion indisponible/);
  } finally {
    sql(`DROP TRIGGER IF EXISTS ${trigger}`);
  }
  // Le compteur revenu, le même formulaire passe : le refus n'a pas consommé le consentement.
  assert.equal((await submit(s, { decision: "approve", secret: SECRET }, ip)).status, 302);
});

test("secret propriétaire : cinquante essais d'une même adresse, le compteur s'arrête à la limite + 1 (plus aucune écriture) ; fenêtre échue, il repart de 1", { skip: process.env.OWNER_URL ? "instance locale seulement" : false }, async () => {
  const sql = (command) =>
    JSON.parse(execFileSync("npx", ["wrangler", "d1", "execute", "passe-plat", "--local", "--persist-to", ".wrangler/state-owner", "--json", "--command", command], { stdio: "pipe" }).toString())[0].results;
  const ip = `198.51.100.50-${Date.now().toString(36)}-q`;
  const ligne = () => sql(`SELECT n, until FROM owner_tries WHERE key = '${ip}'`)[0];
  const s = await start();
  const codes = [];
  for (let i = 0; i < 50; i++) {
    const r = await submit(s, { decision: "approve", secret: `faux-${i}` }, ip);
    codes.push(r.status);
    if (r.status === 429) {
      const wait = Number(r.headers.get("retry-after"));
      assert.ok(wait > 0 && wait <= 600, `Retry-After ${wait}`);
    }
    if (i === 7) assert.equal(ligne().n, 6, "au huitième essai le compteur ne bouge déjà plus");
  }
  assert.deepEqual(codes, [...Array(5).fill(403), ...Array(45).fill(429)]);
  const fin = ligne();
  assert.equal(fin.n, 6, "limite + 1 : les essais suivants n'ont rien écrit");
  assert.ok(fin.until > Date.now() && fin.until <= Date.now() + 10 * 60 * 1000);
  // Le bon secret est refusé sans être comparé, et le texte dit toujours combien attendre.
  const bon = await submit(s, { decision: "approve", secret: SECRET }, ip);
  assert.equal(bon.status, 429);
  assert.match(await bon.text(), /Trop d'essais du secret propriétaire depuis cette adresse\. Réessaie dans (10|[1-9]) minute\(s\)\./);
  assert.equal(ligne().n, 6);
  // Fenêtre échue (la ligne est vieillie) : l'essai suivant est compté 1 dans une nouvelle fenêtre, et comparé.
  sql(`UPDATE owner_tries SET until = ${Date.now() - 1000} WHERE key = '${ip}'`);
  assert.equal((await submit(s, { decision: "approve", secret: "faux" }, ip)).status, 403);
  const neuve = ligne();
  assert.equal(neuve.n, 1);
  assert.ok(neuve.until > Date.now() + 9 * 60 * 1000);
  // Et le bon secret passe de nouveau (le compteur de l'adresse est alors effacé).
  assert.equal((await submit(s, { decision: "approve", secret: SECRET }, ip)).status, 302);
  assert.equal(ligne(), undefined);
});
