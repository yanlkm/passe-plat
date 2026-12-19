import { addPermissionRequest, applyHook, projectKey, projectOf, pull, purge, type Env } from "./hooks.ts";
import { handleOAuth, oauthConfigured } from "./oauth.ts";

const enc = new TextEncoder();

/** Comparaison à temps constant (empreintes SHA-256). Secret absent ou vide : refus. */
async function bearerOk(request: Request, secret: string | undefined): Promise<boolean> {
  if (!secret) return false;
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
        // Diagnostic (métadonnées seulement, jamais la valeur du jeton).
        const h = request.headers.get("Authorization");
        const t = h?.replace(/^Bearer /, "") ?? "";
        console.log(`401 ${pathname} auth=${h === null ? "absent" : "présent"} jeton_len=${t.length} littéral=${t.includes("$")} secret_configuré=${!!env.HOOK_TOKEN} secret_len=${env.HOOK_TOKEN?.length ?? 0}`);
        return unauthorized();
      }
      const body = await readJson(request);
      if (!body) return new Response("Bad Request", { status: 400 });

      if (hookRoute) {
        await applyHook(env, hookRoute, body);
        return noContent();
      }
      const project = typeof body.project === "string" && body.project.trim() ? body.project : projectOf(body.cwd);
      const sessionId = typeof body.session_id === "string" && body.session_id.trim() ? body.session_id.trim().slice(0, 200) : null;
      if (pathname === "/permission-request") {
        return (await addPermissionRequest(env, project, sessionId, body)) ? noContent() : new Response("Bad Request", { status: 400 });
      }
      return Response.json(await pull(env, projectKey(project), sessionId, Date.now(), body.hold === true));
    }

    // Tout le reste : /mcp (OAuth), métadonnées, /authorize, /callback, /oauth/*.
    // Sans PUBLIC_URL, l'émetteur est l'origine de la requête : chez Cloudflare, le nom d'hôte est celui
    // de la route qui a servi la requête, un appelant ne peut pas le choisir.
    const oauthEnv = oauthConfigured(env) ? env : { ...env, PUBLIC_URL: new URL(request.url).origin };
    return handleOAuth(request, oauthEnv, ctx);
  },

  async scheduled(_event: ScheduledController, env: Env): Promise<void> {
    const [s, r, i, c, p] = await purge(env);
    console.log(`purge: sessions=${s} reports=${r} instructions=${i} channel_seen=${c} permission_requests=${p}`);
  },
} satisfies ExportedHandler<Env>;
