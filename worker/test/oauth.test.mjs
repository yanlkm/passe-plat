// Flux OAuth complet contre `wrangler dev`, avec un faux GitHub local (port 9911).
// Uses the test-only values of test/github.vars (see test/run-all.sh).
import test, { before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { createHash, randomBytes } from "node:crypto";
import { toolNames } from "./mcp-client.mjs";

const BASE = process.env.RELAY_URL ?? "http://localhost:8787";
const REDIRECT = "https://client.example/callback";
const USERS = { "code-yan": { id: 4242, login: "Yan-Test" }, "code-intrus": { id: 666, login: "intrus" }, "code-sosie": { id: 999, login: "4242" } };
let fake;
const seen = { tokenBodies: [] };

before(async () => {
  fake = http.createServer((req, res) => {
    let body = "";
    req.on("data", (d) => (body += d)).on("end", () => {
      res.setHeader("content-type", "application/json");
      if (req.url === "/login/oauth/access_token") {
        const b = JSON.parse(body);
        seen.tokenBodies.push(b);
        return res.end(JSON.stringify(USERS[b.code] ? { access_token: `tok-${b.code}` } : { error: "bad_verification_code" }));
      }
      if (req.url === "/user") {
        const u = USERS[(req.headers.authorization ?? "").replace("Bearer tok-", "")];
        res.statusCode = u ? 200 : 401;
        return res.end(JSON.stringify(u ?? {}));
      }
      res.statusCode = 404;
      res.end("{}");
    });
  });
  await new Promise((r) => fake.listen(9911, "127.0.0.1", r));
});
after(() => fake.close());

const cookiesOf = (res) => res.headers.getSetCookie().map((c) => c.split(";")[0]).filter((c) => !/=$/.test(c));
const b64url = (buf) => buf.toString("base64url");

async function register() {
  const r = await fetch(`${BASE}/oauth/register`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ client_name: "Client <b>de test</b>", redirect_uris: [REDIRECT], token_endpoint_auth_method: "none", grant_types: ["authorization_code", "refresh_token"], response_types: ["code"] }),
  });
  assert.equal(r.status, 201, await r.clone().text());
  return (await r.json()).client_id;
}

/** Joue le navigateur jusqu'au retour chez le client. Renvoie l'URL de redirection finale. */
async function browse(clientId, ghCode, { decision = "approve", dropCookies = false } = {}) {
  const verifier = b64url(randomBytes(32));
  const q = new URLSearchParams({
    response_type: "code", client_id: clientId, redirect_uri: REDIRECT, state: "xyz", scope: "mcp",
    code_challenge: b64url(createHash("sha256").update(verifier).digest()), code_challenge_method: "S256", resource: `${BASE}/mcp`,
  });
  const page = await fetch(`${BASE}/authorize?${q}`, { redirect: "manual" });
  const html = await page.text();
  assert.equal(page.status, 200, html);
  let jar = cookiesOf(page);
  const handle = /name="handle" value="([^"]+)"/.exec(html)[1];
  const post = await fetch(`${BASE}/authorize`, {
    method: "POST", redirect: "manual",
    headers: { "content-type": "application/x-www-form-urlencoded", cookie: dropCookies ? "" : jar.join("; ") },
    body: new URLSearchParams({ handle, decision }),
  });
  if (post.status !== 302) return { status: post.status, html, verifier };
  const loc = new URL(post.headers.get("location"));
  if (decision !== "approve") return { final: loc, html, verifier };
  jar = [...jar, ...cookiesOf(post)];
  assert.equal(loc.origin + loc.pathname, "http://127.0.0.1:9911/login/oauth/authorize");
  assert.ok(loc.searchParams.get("code_challenge"), "PKCE vers GitHub");
  const cb = await fetch(`${BASE}/callback?code=${ghCode}&state=${encodeURIComponent(loc.searchParams.get("state"))}`, { redirect: "manual", headers: { cookie: jar.join("; ") } });
  return { status: cb.status, final: cb.status === 302 ? new URL(cb.headers.get("location")) : null, html, verifier, ghState: loc.searchParams.get("state"), jar };
}

async function exchange(clientId, code, verifier) {
  const r = await fetch(`${BASE}/oauth/token`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ grant_type: "authorization_code", code, client_id: clientId, redirect_uri: REDIRECT, code_verifier: verifier, resource: `${BASE}/mcp` }),
  });
  return { status: r.status, json: await r.json() };
}

const mcpStatus = (token) => toolNames(BASE, token);

test("découverte : 401 avec resource_metadata, métadonnées ressource et serveur d'autorisation", async () => {
  const r = await fetch(`${BASE}/mcp`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
  assert.equal(r.status, 401);
  const www = r.headers.get("www-authenticate");
  assert.match(www, /resource_metadata="http:\/\/localhost:8787\/\.well-known\/oauth-protected-resource\/mcp"/);
  const prm = await (await fetch(/resource_metadata="([^"]+)"/.exec(www)[1])).json();
  assert.equal(prm.resource, `${BASE}/mcp`);
  assert.deepEqual(prm.authorization_servers, [BASE]);
  const as = await (await fetch(`${BASE}/.well-known/oauth-authorization-server`)).json();
  assert.equal(as.issuer, BASE);
  assert.equal(as.authorization_endpoint, `${BASE}/authorize`);
  assert.equal(as.token_endpoint, `${BASE}/oauth/token`);
  assert.equal(as.registration_endpoint, `${BASE}/oauth/register`);
  assert.ok(as.code_challenge_methods_supported.includes("S256"));
});

test("compte autorisé : consentement -> GitHub -> jeton -> /mcp ; rafraîchissement", async () => {
  const clientId = await register();
  const b = await browse(clientId, "code-yan");
  assert.match(b.html, /Client &#60;b&#62;de test&#60;\/b&#62;/, "le nom du client est échappé");
  assert.match(b.html, /client\.example/);
  assert.equal(b.status, 302);
  assert.equal(b.final.origin + b.final.pathname, REDIRECT);
  assert.equal(b.final.searchParams.get("state"), "xyz");
  const code = b.final.searchParams.get("code");
  assert.ok(code);
  assert.ok(seen.tokenBodies.at(-1).code_verifier, "le verifier PKCE est envoyé à GitHub");
  const t = await exchange(clientId, code, b.verifier);
  assert.equal(t.status, 200, JSON.stringify(t.json));
  assert.deepEqual(await mcpStatus(t.json.access_token), ["answer_permission", "last_report", "send_instruction", "status"]);
  // rafraîchissement
  const r = await fetch(`${BASE}/oauth/token`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ grant_type: "refresh_token", refresh_token: t.json.refresh_token, client_id: clientId }) });
  assert.equal(r.status, 200);
  const fresh = (await r.json()).access_token;
  assert.deepEqual(await mcpStatus(fresh), ["answer_permission", "last_report", "send_instruction", "status"]);
  // code rejoué : refusé, et l'octroi entier est révoqué (les jetons déjà émis ne valent plus rien)
  assert.notEqual((await exchange(clientId, code, b.verifier)).status, 200);
  const dead = await fetch(`${BASE}/mcp`, { method: "POST", headers: { authorization: `Bearer ${fresh}`, "content-type": "application/json" }, body: "{}" });
  assert.equal(dead.status, 401);
});

test("compte GitHub hors liste blanche : access_denied, aucun code", async () => {
  const clientId = await register();
  const b = await browse(clientId, "code-intrus");
  assert.equal(b.status, 302);
  assert.equal(b.final.searchParams.get("error"), "access_denied");
  assert.equal(b.final.searchParams.get("code"), null);
});

test("login tout en chiffres égal à un id autorisé : access_denied (une entrée numérique ne vaut que pour l'id)", async () => {
  const b = await browse(await register(), "code-sosie");
  assert.equal(b.status, 302);
  assert.equal(b.final.searchParams.get("error"), "access_denied");
  assert.equal(b.final.searchParams.get("code"), null);
});

test("code GitHub invalide : access_denied", async () => {
  const b = await browse(await register(), "code-bidon");
  assert.equal(b.final.searchParams.get("error"), "access_denied");
});

test("refus sur la page de consentement : access_denied sans passer par GitHub", async () => {
  const before = seen.tokenBodies.length;
  const b = await browse(await register(), "code-yan", { decision: "deny" });
  assert.equal(b.final.origin + b.final.pathname, REDIRECT);
  assert.equal(b.final.searchParams.get("error"), "access_denied");
  assert.equal(seen.tokenBodies.length, before);
});

test("formulaire rejoué sans le cookie du navigateur : refusé", async () => {
  const b = await browse(await register(), "code-yan", { dropCookies: true });
  assert.equal(b.status, 400);
});

test("callback rejoué (state à usage unique) ou sans cookie : refusé", async () => {
  const b = await browse(await register(), "code-yan");
  const again = await fetch(`${BASE}/callback?code=code-yan&state=${encodeURIComponent(b.ghState)}`, { redirect: "manual", headers: { cookie: b.jar.join("; ") } });
  assert.equal(again.status, 400);
  const forged = await fetch(`${BASE}/callback?code=code-yan&state=inconnu`, { redirect: "manual" });
  assert.equal(forged.status, 400);
});

test("jetons invalides sur /mcp : 401 ; mauvais verifier PKCE : refusé", async () => {
  for (const tok of ["n-importe-quoi", "test-hook-token"]) {
    const r = await fetch(`${BASE}/mcp`, { method: "POST", headers: { authorization: `Bearer ${tok}`, "content-type": "application/json" }, body: "{}" });
    assert.equal(r.status, 401, tok);
  }
  const clientId = await register();
  const b = await browse(clientId, "code-yan");
  const t = await exchange(clientId, b.final.searchParams.get("code"), "mauvais-verifier-mauvais-verifier-mauvais-verifier");
  assert.notEqual(t.status, 200);
});

test("redirect_uri non enregistrée : page d'erreur locale, pas de redirection", async () => {
  const clientId = await register();
  const q = new URLSearchParams({ response_type: "code", client_id: clientId, redirect_uri: "https://evil.example/cb", state: "s", code_challenge: "x".repeat(43), code_challenge_method: "S256", resource: `${BASE}/mcp` });
  const r = await fetch(`${BASE}/authorize?${q}`, { redirect: "manual" });
  assert.equal(r.status, 400);
  assert.equal(r.headers.get("location"), null);
});
