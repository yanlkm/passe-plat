import { addPermissionRequest, applyHook, cleanName, projectKey, projectOf, pull, purge, type Env } from "./hooks.ts";
import { handleOAuth, oauthConfigured } from "./oauth.ts";

const enc = new TextEncoder();

/** Un jeton partagé plus court se devinerait en ligne : ces routes n'ont pas de limite d'essais. */
const MIN_HOOK_TOKEN = 32;

/** Comparaison à temps constant (empreintes SHA-256). Secret absent, vide ou trop court : refus. */
async function bearerOk(request: Request, secret: string | undefined): Promise<boolean> {
  if (!secret || secret.length < MIN_HOOK_TOKEN) return false;
  const m = /^Bearer (.+)$/.exec(request.headers.get("Authorization") ?? "");
  if (!m) return false;
  const [a, b] = await Promise.all([
    crypto.subtle.digest("SHA-256", enc.encode(m[1])),
    crypto.subtle.digest("SHA-256", enc.encode(secret)),
  ]);
  return (crypto.subtle as unknown as { timingSafeEqual(a: ArrayBuffer, b: ArrayBuffer): boolean }).timingSafeEqual(a, b);
}

const unauthorized = () =>
  new Response("Unauthorized", { status: 401, headers: { "WWW-Authenticate": 'Bearer realm="passe-plat"' } });
const noContent = () => new Response(null, { status: 204 }); // un corps texte serait une erreur côté Code

async function readJson(request: Request): Promise<Record<string, unknown> | null> {
  try {
    const v = await request.json();
    return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const { pathname } = new URL(request.url);

    const hookRoute =
      pathname === "/hook" ? "hook" : pathname === "/hook/permission" ? "permission" : pathname === "/hook/idle" ? "idle" : null;
    if (hookRoute || pathname === "/pull" || pathname === "/permission-request") {
      if (request.method !== "POST") return new Response("Method Not Allowed", { status: 405, headers: { Allow: "POST" } });
      if (!(await bearerOk(request, env.HOOK_TOKEN))) {
        // Diagnostic (métadonnées seulement : jamais la valeur d'un jeton ou d'un secret, ni sa longueur).
        const h = request.headers.get("Authorization");
        const t = h?.replace(/^Bearer /, "") ?? "";
        console.log(`401 ${pathname} auth=${h === null ? "absent" : "présent"} littéral=${t.includes("$")} secret_configuré=${!!env.HOOK_TOKEN}${env.HOOK_TOKEN && env.HOOK_TOKEN.length < MIN_HOOK_TOKEN ? " secret_trop_court=true" : ""}`);
        return unauthorized();
      }
      const body = await readJson(request);
      if (!body) return new Response("Bad Request", { status: 400 });

      if (hookRoute) {
        await applyHook(env, hookRoute, body);
        return noContent();
      }
      // Ce qui nomme une session ou un projet tient sur une ligne et dans une longueur bornée, ici comme dans les hooks.
      const project = cleanName(body.project) || projectOf(body.cwd);
      const sessionId = cleanName(body.session_id) || null;
      if (pathname === "/permission-request") {
        return (await addPermissionRequest(env, project, sessionId, body)) ? noContent() : new Response("Bad Request", { status: 400 });
      }
      const info: { wrote?: boolean } = {};
      const out = await pull(env, projectKey(project), sessionId, Date.now(), {
        hold: body.hold === true, bound: body.bound === true, proto: typeof body.proto === "number" ? body.proto : undefined, ack: body.ack as never, info,
      });
      // En mode test seulement : dit si ce relevé a écrit le signe de vie (preuve du quota).
      return Response.json(out, env.COUNT_QUERIES === "1" ? { headers: { "X-Passe-Plat-Heartbeat": info.wrote ? "written" : "kept" } } : undefined);
    }

    // Tout le reste : /mcp (OAuth), métadonnées, /authorize, /callback, /oauth/*.
    // Sans PUBLIC_URL, l'émetteur est l'origine de la requête : chez Cloudflare, le nom d'hôte est celui
    // de la route qui a servi la requête, un appelant ne peut pas le choisir.
    const oauthEnv = oauthConfigured(env) ? env : { ...env, PUBLIC_URL: new URL(request.url).origin };
    return handleOAuth(request, oauthEnv, ctx);
  },

  async scheduled(_event: ScheduledController, env: Env): Promise<void> {
    const { counts, failures } = await purge(env);
    for (const failure of failures) console.error(`purge: échec ${failure}`);
    console.log(`purge: ${Object.entries(counts).map(([table, n]) => `${table}=${n ?? "?"}`).join(" ")}`);
    // Un échec ne passe pas pour une purge réussie : l'invocation du cron est marquée en erreur.
    if (failures.length) throw new Error(`purge: ${failures.length} échec(s)`);
  },
} satisfies ExportedHandler<Env>;
