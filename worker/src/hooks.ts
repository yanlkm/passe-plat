// Machine à états des sessions. Principe : ne jamais écrire « repos » (terminé)
// sans la preuve complète : Stop sans travail de fond, PUIS idle_prompt.

export interface Env {
  DB: D1Database;
  HOOK_TOKEN?: string;
  MCP_TOKEN?: string; // jeton statique optionnel pour /mcp (tests) ; absent en production
  OAUTH_KV: KVNamespace;
  PUBLIC_URL?: string; // optionnel : URL publique du Worker, sans / final (émetteur OAuth) ; défaut : l'origine de la requête
  OWNER_SECRET?: string; // secret propriétaire saisi sur la page de consentement (16 caractères au moins)
  GITHUB_CLIENT_ID?: string;
  GITHUB_CLIENT_SECRET?: string;
  GITHUB_ALLOWED?: string; // ids numériques ou logins GitHub autorisés, séparés par des virgules
  GITHUB_WEB_URL?: string; // tests seulement
  GITHUB_API_URL?: string; // tests seulement
  ALLOWED_HOSTNAMES?: string; // optionnel : domaines personnalisés, séparés par des virgules
  TZ_DISPLAY?: string; // optionnel, défaut Europe/Paris
  RETENTION_DAYS?: string; // optionnel, défaut 30 (1 à 365)
  STORE_REPORTS?: string; // "final" (défaut) : seuls les RAPPORT FINAL sont conservés ; "all" : toute fin de tour
}

export const INSTRUCTION_TTL_MS = 15 * 60 * 1000;
export const CHANNEL_ALIVE_MS = 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;
export function retentionMs(env: Env): number {
  const d = Number(env.RETENTION_DAYS);
  return (Number.isFinite(d) && d >= 1 ? Math.min(Math.floor(d), 365) : 30) * DAY_MS;
}
export const storeAllReports = (env: Env) => (env.STORE_REPORTS ?? "").trim().toLowerCase() === "all";
const MAX_REPORT_CHARS = 200_000;

/** Nom du dernier dossier de cwd (gère / et \). */
export function projectOf(cwd: unknown): string {
  const parts = String(cwd ?? "").split(/[\\/]+/).filter(Boolean);
  return parts.length ? parts[parts.length - 1] : "racine";
}

/** Clé de rapprochement canal <-> projet : insensible à la casse. */
export const projectKey = (p: string) => p.trim().toLowerCase();

// Statuts clairement terminés. Tout le reste (running, pending, inconnu, absent)
// compte comme travail en cours : dans le doute, la session n'est pas finie.
const FINISHED = new Set([
  "completed", "complete", "done", "finished", "succeeded", "success",
  "failed", "error", "errored", "killed", "cancelled", "canceled", "stopped",
  "exited", "terminated", "timed_out", "timeout",
]);

interface BgTask {
  type?: unknown; status?: unknown; description?: unknown; command?: unknown;
  agent_type?: unknown; name?: unknown; server?: unknown; tool?: unknown;
}

export function unfinishedTasks(tasks: unknown[]): BgTask[] {
  return tasks.filter((t): t is BgTask => {
    const s = (t as BgTask | null)?.status;
    return !(typeof s === "string" && FINISHED.has(s.trim().toLowerCase()));
  });
}

export function summarizeTasks(tasks: BgTask[]): string {
  return tasks
    .slice(0, 5)
    .map((t) => {
      const type = String(t.type ?? "tâche");
      const what = String(t.description ?? t.command ?? t.name ?? t.agent_type ?? t.tool ?? "").replace(/\s+/g, " ").trim();
      return what ? `${type} : ${what.slice(0, 120)}` : type;
    })
    .join(" ; ") + (tasks.length > 5 ? ` (+${tasks.length - 5})` : "");
}

const str = (v: unknown) => (typeof v === "string" ? v : "");

/** Fin ou début de tour : les demandes d'autorisation restées sans réponse n'ont plus d'objet. */
const dropPending = (db: D1Database, sid: string) =>
  db.prepare(`DELETE FROM permission_requests WHERE session_id = ?1 AND behavior IS NULL`).bind(sid);

/**
 * Applique un évènement de hook. Renvoie false si l'évènement est ignoré.
 * `route` : "hook" | "permission" | "idle" (déterminé par l'URL).
 */
export const BYPASS = "bypassPermissions";

export async function applyHook(
  env: Env,
  route: "hook" | "permission" | "idle",
  body: Record<string, unknown>,
  now = Date.now(),
): Promise<boolean> {
  const applied = await applyEvent(env, route, body, now);
  // Le mode d'autorisation voyage avec la plupart des évènements : on retient le dernier vu.
  const mode = str(body.permission_mode);
  if (applied && mode) {
    await env.DB.prepare(`UPDATE sessions SET permission_mode = ?2 WHERE session_id = ?1`).bind(str(body.session_id), mode.slice(0, 40)).run();
  }
  return applied;
}

async function applyEvent(
  env: Env,
  route: "hook" | "permission" | "idle",
  body: Record<string, unknown>,
  now: number,
): Promise<boolean> {
  const sid = str(body.session_id);
  if (!sid) return false;
  const cwd = str(body.cwd);
  // Le dossier du projet (CLAUDE_PROJECT_DIR, ajouté par le plugin) prime sur cwd, qui suit les `cd` de la session.
  const project = projectOf(str(body.project_dir) || cwd);
  const db = env.DB;

  // Crée la ligne si besoin (hooks installés en cours de session).
  const ensure = (state: string) =>
    db
      .prepare(
        `INSERT INTO sessions (session_id, project, cwd, state, started_at, updated_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?5)
         ON CONFLICT(session_id) DO UPDATE SET project = ?2, cwd = ?3`,
      )
      .bind(sid, project, cwd, state, now);

  if (route === "idle") {
    const nt = str(body.notification_type);
    if (nt && nt !== "idle_prompt") return false;
    // Seul chemin vers « terminé » : uniquement depuis arret, et seulement si
    // le Stop portait bien le registre de tâches (sinon on ne peut pas affirmer).
    await db
      .prepare(
        `UPDATE sessions SET state = 'repos', updated_at = ?2
         WHERE session_id = ?1 AND state = 'arret' AND bg_known = 1`,
      )
      .bind(sid, now)
      .run();
    return true;
  }

  if (route === "permission") {
    const nt = str(body.notification_type);
    if (nt && nt !== "permission_prompt") return false;
    await db.batch([
      ensure("en_cours"),
      db.prepare(`UPDATE sessions SET permission_at = ?2, updated_at = ?2 WHERE session_id = ?1`).bind(sid, now),
    ]);
    return true;
  }

  switch (str(body.hook_event_name)) {
    case "UserPromptSubmit": {
      await db.batch([
        dropPending(db, sid),
        ensure("en_cours"),
        db
          .prepare(
            `UPDATE sessions SET state = 'en_cours', prompt_at = ?2, prompt_text = ?3, permission_at = NULL,
               bg_summary = NULL, error_text = NULL, updated_at = ?2 WHERE session_id = ?1`,
          )
          .bind(sid, now, str(body.prompt).slice(0, 500)),
      ]);
      return true;
    }
    case "Stop": {
      const message = str(body.last_assistant_message);
      const tasks = Array.isArray(body.background_tasks) ? body.background_tasks : null;
      const crons = Array.isArray(body.session_crons) ? body.session_crons.length : 0;
      const open = tasks ? unfinishedTasks(tasks) : [];
      const state = open.length > 0 ? "fond" : "arret";
      const stmts = [
        dropPending(db, sid),
        ensure(state),
        db
          .prepare(
            `UPDATE sessions SET state = ?2, stopped_at = ?3, bg_summary = ?4, bg_known = ?5, crons = ?6,
               permission_at = NULL, updated_at = ?3 WHERE session_id = ?1`,
          )
          .bind(sid, state, now, open.length ? summarizeTasks(open) : null, tasks ? 1 : 0, crons),
      ];
      const final = message.includes("RAPPORT FINAL");
      // Par défaut seuls les rapports finaux sont conservés : moins de contenu du dépôt chez un tiers.
      if (message.trim() && (final || storeAllReports(env))) {
        stmts.push(
          db
            .prepare(`INSERT INTO reports (session_id, project, created_at, final, text) VALUES (?1, ?2, ?3, ?4, ?5)`)
            .bind(sid, project, now, final ? 1 : 0, message.slice(0, MAX_REPORT_CHARS)),
        );
      }
      await db.batch(stmts);
      return true;
    }
    case "Interrupt":
      await db.batch([
        ensure("interrompu"),
        db.prepare(`UPDATE sessions SET state = 'interrompu', permission_at = NULL, updated_at = ?2 WHERE session_id = ?1`).bind(sid, now),
      ]);
      return true;
    case "StopFailure": {
      const detail = [str(body.error), str(body.last_assistant_message)].filter(Boolean).join(" — ").slice(0, 300);
      await db.batch([
        ensure("erreur"),
        db.prepare(`UPDATE sessions SET state = 'erreur', error_text = ?3, updated_at = ?2 WHERE session_id = ?1`).bind(sid, now, detail),
      ]);
      return true;
    }
    case "SessionEnd":
      await db.batch([
        ensure("fermee"),
        db.prepare(`UPDATE sessions SET state = 'fermee', permission_at = NULL, updated_at = ?2 WHERE session_id = ?1`).bind(sid, now),
      ]);
      return true;
    default:
      return false;
  }
}

/**
 * Relevé du canal : signe de vie + retrait atomique des consignes non livrées
 * (une seule instruction SQL UPDATE … RETURNING : deux relevés concurrents
 * ne peuvent pas obtenir la même ligne).
 * Un canal qui connaît sa session reçoit les consignes qui la visent, plus celles
 * du projet sans session ; un canal qui l'ignore ne reçoit que ces dernières.
 */
export async function pull(env: Env, project: string, sessionId: string | null = null, now = Date.now(), hold = false) {
  const key = projectKey(project);
  const heartbeat = env.DB
    .prepare(
      `INSERT INTO channel_seen (id, project, session_id, seen_at, hold) VALUES (?1, ?2, ?3, ?4, ?5)
       ON CONFLICT(id) DO UPDATE SET project = ?2, seen_at = ?4, hold = ?5`,
    )
    .bind(sessionId ?? `p:${key}`, key, sessionId, now, hold ? 1 : 0);
  // Canal qui retient (bypassPermissions, ou mode encore inconnu) : signe de vie seulement, rien n'est retiré de la file.
  if (hold) {
    await heartbeat.run();
    return { instructions: [], verdicts: [] };
  }
  // Second verrou, côté serveur : même si le canal ne retient pas, rien n'est livré à une session vue en bypassPermissions.
  if (sessionId) {
    const s = await env.DB.prepare(`SELECT permission_mode FROM sessions WHERE session_id = ?1`).bind(sessionId).first<{ permission_mode: string | null }>();
    if (s?.permission_mode === BYPASS) {
      await heartbeat.run();
      return { instructions: [], verdicts: [] };
    }
  }
  // Canal qui ignore sa session (relais v1) : on ne peut pas savoir laquelle il sert, donc rien ne sort
  // tant qu'une session ouverte du projet est en bypassPermissions.
  if (!sessionId) {
    const s = await env.DB
      .prepare(`SELECT count(*) AS n FROM sessions WHERE lower(project) = ?1 AND permission_mode = ?2 AND state != 'fermee' AND updated_at > ?3`)
      .bind(key, BYPASS, now - DAY_MS)
      .first<{ n: number }>();
    if (s && s.n > 0) {
      await heartbeat.run();
      return { instructions: [], verdicts: [] };
    }
  }
  const [, res, ver] = await env.DB.batch([
    heartbeat,
    env.DB
      .prepare(
        `UPDATE instructions SET delivered_at = ?2
         WHERE delivered_at IS NULL AND created_at > ?3
           AND ((session_id IS NULL AND project = ?1) OR (?4 IS NOT NULL AND session_id = ?4))
         RETURNING id, text`,
      )
      .bind(key, now, now - INSTRUCTION_TTL_MS, sessionId),
    env.DB
      .prepare(
        // Livrée, la demande est supprimée : elle contient des commandes et des contenus de fichiers.
        `DELETE FROM permission_requests
         WHERE behavior IS NOT NULL AND created_at > ?2
           AND ((session_id IS NULL AND project = ?1) OR (?3 IS NOT NULL AND session_id = ?3))
         RETURNING request_id, behavior`,
      )
      .bind(key, now - INSTRUCTION_TTL_MS, sessionId),
  ]);
  const rows = (res.results ?? []) as { id: number; text: string }[];
  return {
    instructions: rows.sort((a, b) => a.id - b.id),
    verdicts: (ver.results ?? []) as { request_id: string; behavior: "allow" | "deny" }[],
  };
}

// Claude Code relaie jusqu'à 3 500 points de code par argument, début et fin conservés : la fin d'une
// commande doit arriver à qui approuve. Tout est gardé jusqu'à ce plafond ; au-delà, début et fin, coupe signalée.
const MAX_PREVIEW_CHARS = 40_000;
export function clip(v: string, max = MAX_PREVIEW_CHARS): string {
  if (v.length <= max) return v;
  const half = Math.floor((max - 80) / 2);
  return `${v.slice(0, half)}\n[… ${v.length - 2 * half} caractères coupés au milieu …]\n${v.slice(-half)}`;
}
/** Identifiant émis par Claude Code : cinq minuscules de a à z, sans l. */
export const REQUEST_ID = /^[a-km-z]{5}$/;

/** Demande d'autorisation transmise par le canal. Renvoie false si elle est mal formée. */
export async function addPermissionRequest(env: Env, project: string, sessionId: string | null, body: Record<string, unknown>, now = Date.now()) {
  const requestId = str(body.request_id);
  if (!REQUEST_ID.test(requestId)) return false;
  await env.DB
    .prepare(
      `INSERT INTO permission_requests (request_id, project, session_id, tool_name, description, input_preview, created_at)
       VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)`,
    )
    .bind(requestId, projectKey(project), sessionId, str(body.tool_name).slice(0, 200), clip(str(body.description)), clip(str(body.input_preview)), now)
    .run();
  return true;
}

/** Un canal relève-t-il pour cette session (par son id, ou à défaut par le projet) ? */
export async function listeningFor(env: Env, project: string, sessionId: string, now = Date.now()) {
  const r = await env.DB
    .prepare(
      `SELECT max(CASE WHEN session_id = ?2 THEN seen_at END) AS own,
              max(CASE WHEN session_id IS NULL THEN seen_at END) AS shared,
              max(CASE WHEN session_id = ?2 THEN hold END) AS own_hold,
              max(CASE WHEN session_id IS NULL THEN hold END) AS shared_hold
       FROM channel_seen WHERE (session_id = ?2 OR (session_id IS NULL AND project = ?1)) AND seen_at > ?3`,
    )
    .bind(projectKey(project), sessionId, now - CHANNEL_ALIVE_MS)
    .first<{ own: number | null; shared: number | null; own_hold: number | null; shared_hold: number | null }>();
  // Le canal lié à la session fait foi ; un autre canal du même dossier qui retient ne la concerne pas.
  return { own: r?.own ?? null, shared: r?.shared ?? null, hold: r?.own ? !!r.own_hold : !!r?.shared_hold };
}

export async function purge(env: Env, now = Date.now()) {
  const cut = now - retentionMs(env);
  const out = await env.DB.batch([
    env.DB.prepare(`DELETE FROM sessions WHERE updated_at < ?1`).bind(cut),
    env.DB.prepare(`DELETE FROM reports WHERE created_at < ?1`).bind(cut),
    env.DB.prepare(`DELETE FROM instructions WHERE created_at < ?1`).bind(cut),
    env.DB.prepare(`DELETE FROM channel_seen WHERE seen_at < ?1`).bind(cut),
    // Demandes d'autorisation : sans objet au bout de 15 min, jamais gardées plus d'un jour.
    env.DB.prepare(`DELETE FROM permission_requests WHERE created_at < ?1`).bind(Math.max(cut, now - DAY_MS)),
  ]);
  return out.map((r) => r.meta.changes ?? 0);
}
