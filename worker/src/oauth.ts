// OAuth 2.1 pour /mcp : ce Worker est à la fois le serveur d'autorisation et le
// serveur de ressource. Deux façons de prouver qu'on est le propriétaire :
//  - secret propriétaire (OWNER_SECRET), saisi sur la page de consentement : le mode par défaut ;
//  - GitHub (GITHUB_CLIENT_ID + GITHUB_CLIENT_SECRET), restreint à la liste blanche GITHUB_ALLOWED.
// GitHub l'emporte s'il est configuré. Sans aucun des deux, personne n'obtient de jeton.
import {
  AuthorizationError,
  CimdFetchError,
  OAuthAuthorizationServer,
  OAuthResourceServer,
  authorizationErrorRedirect,
  insufficientScope,
  type ConsentDescription,
} from "@cloudflare/workers-oauth-provider";
import { createMcpHandler } from "agents/mcp/server";
import type { Env } from "./hooks.ts";
import { buildServer } from "./mcp.ts";

const SCOPE = "mcp";
type Props = { login: string; id: string };

const enc = new TextEncoder();
export async function sameSecret(a: string, b: string): Promise<boolean> {
  const [x, y] = await Promise.all([crypto.subtle.digest("SHA-256", enc.encode(a)), crypto.subtle.digest("SHA-256", enc.encode(b))]);
  return (crypto.subtle as unknown as { timingSafeEqual(a: ArrayBuffer, b: ArrayBuffer): boolean }).timingSafeEqual(x, y);
}

const publicUrl = (env: Env) => (env.PUBLIC_URL ?? "").replace(/\/+$/, "");
export const oauthConfigured = (env: Env) => /^https?:\/\//.test(publicUrl(env));

const MIN_OWNER_SECRET = 16;
/** Mode de preuve d'identité. Un secret propriétaire trop court est ignoré : il se devinerait. */
export function authMode(env: Env): "github" | "owner" | null {
  if (env.GITHUB_CLIENT_ID && env.GITHUB_CLIENT_SECRET) return "github";
  return (env.OWNER_SECRET ?? "").length >= MIN_OWNER_SECRET ? "owner" : null;
}

// Construits une fois par isolat (les options sont figées à la construction).
let cached: { key: string; as: OAuthAuthorizationServer<Env>; rs: OAuthResourceServer<Env, Props> } | undefined;

function servers(env: Env) {
  const base = publicUrl(env);
  if (cached?.key === base) return cached;
  const resource = `${base}/mcp`;
  const as = new OAuthAuthorizationServer<Env>({
    issuer: base,
    resources: [resource],
    scopesSupported: [SCOPE],
    clientIdMetadataDocumentEnabled: true,
    clientRegistrationEndpoint: "/oauth/register",
  });
  const rs = new OAuthResourceServer<Env, Props>({
    resourceMetadata: { resource, authorization_servers: [base] },
    requiredScopes: [SCOPE],
    validateToken: (env) => async (res, token) => {
      // Jeton statique : seulement s'il est configuré (tests, dépannage). Absent en production.
      if (env.MCP_TOKEN && (await sameSecret(token, env.MCP_TOKEN))) {
        return { props: { login: "jeton-statique", id: "0" }, audience: res, scope: [SCOPE] };
      }
      return as.validateToken(res, token, env) as Promise<{ props: Props; audience: string } | null>;
    },
    handler: {
      fetch(request, env, ctx) {
        if (!ctx.auth.scope.includes(SCOPE)) return insufficientScope(ctx.auth, [SCOPE]);
        const hosts = env.ALLOWED_HOSTNAMES?.split(",").map((h) => h.trim()).filter(Boolean);
        return createMcpHandler(() => buildServer(env, { login: (ctx.props as Props | undefined)?.login, id: (ctx.props as Props | undefined)?.id, client: ctx.auth.clientId }), hosts?.length ? { allowedHostnames: hosts } : {})(request, env, ctx);
      },
    },
  });
  cached = { key: base, as, rs };
  return cached;
}

const esc = (v: string) => v.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

function page(title: string, body: string, status = 200, headers = new Headers()): Response {
  headers.set("Content-Type", "text/html; charset=utf-8");
  headers.set("Cache-Control", "no-store");
  if (!headers.has("Content-Security-Policy")) headers.set("Content-Security-Policy", "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'");
  return new Response(
    `<!doctype html><html lang="fr"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(title)}</title>
<style>body{font:16px/1.5 system-ui,sans-serif;max-width:34rem;margin:3rem auto;padding:0 1rem;color:#1a1a1a}button{font:inherit;padding:.5rem 1rem;margin-right:.5rem}.warn{background:#fff4d6;padding:.6rem .8rem;border-left:4px solid #c98a00}</style>
<h1>${esc(title)}</h1>${body}</html>`,
    { status, headers },
  );
}

function consentPage(d: ConsentDescription, handle: string, headers: Headers, mode: "github" | "owner"): Response {
  const origin = d.clientDomain
    ? `Application publiée par <strong>${esc(d.clientDomain)}</strong>.`
    : "Cette application s'est enregistrée elle-même : son nom n'est pas vérifié.";
  return page(
    `Autoriser ${d.clientName} ?`,
    `<p>${origin}</p>
<p>L'accès sera envoyé à <strong>${esc(d.redirectHost)}</strong>.</p>
${d.redirectIsLoopback ? '<p class="warn"><strong>L\'accès part vers une application de cet ordinateur.</strong> Ne continue que si tu viens de lancer la connexion depuis elle.</p>' : ""}
<p>Elle pourra : lire l'état et les rapports de tes sessions Claude Code, <strong>leur envoyer des consignes</strong> et <strong>répondre à leurs demandes d'autorisation</strong>.</p>
<form method="post"><input type="hidden" name="handle" value="${esc(handle)}">
${
  mode === "github"
    ? "<p>Étape suivante : connexion avec GitHub pour vérifier ton identité.</p>"
    : '<p><label>Secret propriétaire (OWNER_SECRET, choisi au déploiement)<br><input type="password" name="secret" autocomplete="off" autofocus style="font:inherit;width:100%;padding:.4rem"></label></p>'
}
<p><button name="decision" value="approve">${mode === "github" ? "Autoriser et continuer avec GitHub" : "Autoriser"}</button><button name="decision" value="deny" formnovalidate>Refuser</button></p></form>`,
    200,
    headers,
  );
}

async function s256(verifier: string): Promise<string> {
  const d = new Uint8Array(await crypto.subtle.digest("SHA-256", enc.encode(verifier)));
  return btoa(String.fromCharCode(...d)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

const ghWeb = (env: Env) => (env.GITHUB_WEB_URL || "https://github.com").replace(/\/+$/, "");
const ghApi = (env: Env) => (env.GITHUB_API_URL || "https://api.github.com").replace(/\/+$/, "");

/**
 * Liste blanche : identifiants numériques GitHub (recommandé) ou logins, séparés par des virgules. Vide : tout refuser.
 * Une entrée tout en chiffres ne désigne QU'UN id : GitHub accepte les logins tout en chiffres, donc la comparer
 * aussi au login laisserait entrer quiconque prend l'id (public) d'un compte autorisé comme nom de compte.
 */
export function isAllowed(env: Env, user: { id: number | string; login: string }): boolean {
  const list = (env.GITHUB_ALLOWED ?? "").split(",").map((s) => s.trim().toLowerCase()).filter(Boolean);
  const id = String(user.id);
  const login = String(user.login).toLowerCase();
  return list.some((e) => (/^\d+$/.test(e) ? e === id : e === login));
}

async function githubUser(env: Env, code: string, verifier: string): Promise<{ id: number; login: string } | null> {
  const tokenRes = await fetch(`${ghWeb(env)}/login/oauth/access_token`, {
    method: "POST",
    headers: { Accept: "application/json", "Content-Type": "application/json", "User-Agent": "passe-plat" },
    body: JSON.stringify({
      client_id: env.GITHUB_CLIENT_ID,
      client_secret: env.GITHUB_CLIENT_SECRET,
      code,
      redirect_uri: `${publicUrl(env)}/callback`,
      code_verifier: verifier,
    }),
  });
  const token = tokenRes.ok ? ((await tokenRes.json()) as { access_token?: string }).access_token : undefined;
  if (!token) return null;
  const userRes = await fetch(`${ghApi(env)}/user`, {
    headers: { Authorization: `Bearer ${token}`, Accept: "application/vnd.github+json", "User-Agent": "passe-plat" },
  });
  if (!userRes.ok) return null;
  const u = (await userRes.json()) as { id?: number; login?: string };
  return typeof u.id === "number" && typeof u.login === "string" ? { id: u.id, login: u.login } : null;
}

/** Secret propriétaire : au plus tant d'essais par adresse dans la fenêtre ; le suivant est refusé sans être comparé. */
const OWNER_TRIES = 5;
const OWNER_WINDOW_MS = 10 * 60 * 1000;

/**
 * À qui un essai est compté : l'adresse du client, ou son /64 en IPv6 (un abonné y dispose d'autant d'adresses
 * qu'il veut). Une valeur qui n'a pas la forme d'une adresse IPv6 est prise telle quelle.
 */
export function triesKey(address: string | null): string {
  const raw = (address ?? "inconnue").trim().toLowerCase().slice(0, 80);
  // Une adresse IPv4 portée dans une adresse IPv6 (::ffff:192.0.2.1) : ses quatre premiers groupes sont communs à toutes.
  if (!raw.includes(":") || raw.includes(".")) return raw;
  const [head, tail, ...more] = raw.split("::");
  if (more.length) return raw;
  const groups = (part: string | undefined) => (part ? part.split(":") : []);
  const [left, right] = [groups(head), groups(tail)];
  const missing = tail === undefined ? 0 : 8 - left.length - right.length;
  const all = [...left, ...Array.from({ length: Math.max(0, missing) }, () => "0"), ...right];
  if (all.length !== 8 || (tail !== undefined && missing < 1) || !all.every((g) => /^[0-9a-f]{1,4}$/.test(g))) return raw;
  return `${all.slice(0, 4).map((g) => g.replace(/^0+(?=.)/, "")).join(":")}::/64`;
}

/**
 * Compte un essai AVANT toute comparaison, en une seule instruction SQL : des essais simultanés ne peuvent pas
 * lire le même compte. Une fenêtre échue repart de un. Rend le rang de l'essai dans sa fenêtre.
 * Au-delà de la limite, plus rien n'est écrit : la ligne s'arrête à limite + 1 et l'instruction ne rend aucune
 * ligne (null : trop d'essais). Sinon chaque essai, sans aucun droit, coûterait une écriture D1, et une seule
 * adresse pourrait épuiser le quota d'écritures du jour. Une erreur D1 est levée, pas confondue avec ce refus.
 */
async function countTry(env: Env, key: string, now: number): Promise<{ n: number; until: number } | null> {
  return env.DB
    .prepare(
      `INSERT INTO owner_tries (key, n, until) VALUES (?1, 1, ?2)
       ON CONFLICT(key) DO UPDATE SET
         n = CASE WHEN owner_tries.until <= ?3 THEN 1 ELSE owner_tries.n + 1 END,
         until = CASE WHEN owner_tries.until <= ?3 THEN ?2 ELSE owner_tries.until END
       WHERE owner_tries.until <= ?3 OR owner_tries.n <= ?4
       RETURNING n, until`,
    )
    .bind(key, now + OWNER_WINDOW_MS, now, OWNER_TRIES)
    .first<{ n: number; until: number }>();
}

async function authorize(request: Request, env: Env, mode: "github" | "owner"): Promise<Response> {
  const oauth = servers(env).as.getOAuthApi(env);
  if (request.method === "GET") {
    const authRequest = await oauth.parseAuthRequest(request);
    const details = await oauth.describeConsent(authRequest);
    const consent = await oauth.beginConsent(authRequest);
    return consentPage(details, consent.handle, consent.headers, mode);
  }
  if (request.method !== "POST") return new Response("Method Not Allowed", { status: 405, headers: { Allow: "GET, POST" } });
  const form = await request.formData();
  const handle = String(form.get("handle") ?? "");
  if (form.get("decision") !== "approve") {
    const denied = await oauth.denyConsent(request, handle);
    return new Response(null, { status: 302, headers: denied.headers });
  }
  if (mode === "owner") {
    // Le secret est vérifié AVANT de consommer le consentement : une faute de frappe se corrige par « retour ».
    // Limite d'essais, par adresse, comptée en base : l'essai est compté avant d'être comparé, le sixième de la
    // fenêtre n'est même pas comparé, et à partir du septième plus rien n'est écrit. Pas de plafond toutes adresses
    // confondues : n'importe qui pourrait alors fermer la porte au propriétaire.
    const key = triesKey(request.headers.get("CF-Connecting-IP"));
    const now = Date.now();
    let tries: { n: number; until: number } | null;
    try {
      tries = await countTry(env, key, now);
    } catch {
      // Compteur indisponible : l'essai n'est pas comparé. Sans compte, la limite n'existerait plus.
      console.log("oauth refusé : compteur d'essais du secret propriétaire indisponible");
      return page("Connexion indisponible", "<p>Le compteur d'essais du secret propriétaire est indisponible : l'essai n'a pas été examiné. Réessaie dans un instant.</p>", 503, new Headers({ "Retry-After": "60" }));
    }
    if (!tries || tries.n > OWNER_TRIES) {
      console.log("oauth refusé : trop d'essais du secret propriétaire");
      // Compteur arrêté (aucune ligne rendue) : la fin de la fenêtre se lit, sans rien écrire ; illisible, la fenêtre entière.
      const until = tries?.until ?? (await env.DB.prepare(`SELECT until FROM owner_tries WHERE key = ?1`).bind(key).first<{ until: number }>().catch(() => null))?.until ?? now + OWNER_WINDOW_MS;
      const wait = Math.min(OWNER_WINDOW_MS / 60_000, Math.max(1, Math.ceil((until - now) / 60_000)));
      return page("Trop d'essais", `<p>Trop d'essais du secret propriétaire depuis cette adresse. Réessaie dans ${wait} minute(s).</p>`, 429, new Headers({ "Retry-After": String(wait * 60) }));
    }
    if (!(await sameSecret(String(form.get("secret") ?? ""), env.OWNER_SECRET ?? ""))) {
      console.log("oauth refusé : secret propriétaire incorrect");
      return page("Secret incorrect", "<p>Le secret propriétaire ne correspond pas. Reviens en arrière pour réessayer.</p>", 403);
    }
    // Bon secret : le compteur d'essais de cette adresse repart de zéro. Sans effet sur la connexion s'il échoue.
    await env.DB.prepare(`DELETE FROM owner_tries WHERE key = ?1`).bind(key).run().catch(() => {});
    const approved = await oauth.approveConsent(request, handle, { scope: [SCOPE] });
    const { redirectTo } = await oauth.completeAuthorization({
      request: approved.request,
      userId: "owner",
      metadata: { login: "owner" },
      scope: [SCOPE],
      props: { login: "owner", id: "owner" } satisfies Props,
    });
    approved.headers.set("Location", redirectTo);
    return new Response(null, { status: 302, headers: approved.headers });
  }
  const approved = await oauth.approveConsent(request, handle, { scope: [SCOPE] });
  const verifier = crypto.randomUUID() + crypto.randomUUID();
  const { state, headers } = await oauth.beginUpstream(approved.request, { data: { verifier }, headers: approved.headers });
  const gh = new URL(`${ghWeb(env)}/login/oauth/authorize`);
  gh.searchParams.set("client_id", env.GITHUB_CLIENT_ID ?? "");
  gh.searchParams.set("redirect_uri", `${publicUrl(env)}/callback`);
  gh.searchParams.set("state", state);
  gh.searchParams.set("code_challenge", await s256(verifier));
  gh.searchParams.set("code_challenge_method", "S256");
  gh.searchParams.set("allow_signup", "false");
  headers.set("Location", gh.toString());
  return new Response(null, { status: 302, headers });
}

async function callback(request: Request, env: Env): Promise<Response> {
  const oauth = servers(env).as.getOAuthApi(env);
  const { request: original, data, headers } = await oauth.finishUpstream<{ verifier: string }>(request);
  const params = new URL(request.url).searchParams;
  const deny = (why: string) => {
    console.log(`oauth refusé : ${why}`);
    headers.set("Location", authorizationErrorRedirect(original, "access_denied"));
    return new Response(null, { status: 302, headers });
  };
  const code = params.get("code");
  if (params.get("error") || !code) return deny("GitHub a renvoyé une erreur ou aucun code");
  const user = await githubUser(env, code, data.verifier);
  if (!user) return deny("échange GitHub impossible");
  if (!isAllowed(env, user)) return deny(`compte GitHub non autorisé (${user.login}, id ${user.id})`);
  const { redirectTo } = await oauth.completeAuthorization({
    request: original,
    userId: String(user.id),
    metadata: { login: user.login },
    scope: [SCOPE],
    props: { login: user.login, id: String(user.id) } satisfies Props,
  });
  headers.set("Location", redirectTo);
  return new Response(null, { status: 302, headers });
}

/** Tout ce qui n'est pas un hook : /mcp, métadonnées, /authorize, /callback, /oauth/*. */
export async function handleOAuth(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
  const { pathname } = new URL(request.url);
  const { as, rs } = servers(env);
  if (pathname === "/mcp" || pathname.startsWith("/.well-known/oauth-protected-resource")) return rs.fetch(request, env, ctx);
  if (pathname === "/authorize" || pathname === "/callback") {
    const mode = authMode(env);
    if (!mode || (pathname === "/callback" && mode !== "github")) {
      return page(
        "Connexion indisponible",
        mode ? "<p>Page inconnue.</p>" : "<p>Aucun moyen de connexion n'est configuré sur ce serveur : définir le secret OWNER_SECRET (16 caractères au moins).</p>",
        mode ? 404 : 503,
      );
    }
    try {
      return await (pathname === "/authorize" ? authorize(request, env, mode) : callback(request, env));
    } catch (error) {
      if (error instanceof AuthorizationError && error.redirectTo) return Response.redirect(error.redirectTo, 302);
      if (error instanceof AuthorizationError || error instanceof CimdFetchError) {
        const msg = error instanceof AuthorizationError ? error.description : "Cette application n'a pas pu être vérifiée.";
        return page("Autorisation impossible", `<p>${esc(msg)}</p><p>Relance la connexion depuis l'application.</p>`, 400);
      }
      throw error;
    }
  }
  return as.fetch(request, env, ctx);
}
