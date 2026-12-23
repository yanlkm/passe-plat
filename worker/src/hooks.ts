// Machine à états des sessions. Principe : ne jamais écrire « repos » (terminé)
// sans la preuve complète : Stop sans travail de fond, PUIS idle_prompt.
import { cleanEvidence } from "./evidence.ts";
import { NOT_PAUSED, journalStmt } from "./control.ts";
import { inline } from "./format.ts";

export interface Env {
  DB: D1Database;
  HOOK_TOKEN?: string; // 32 caractères au moins ; plus court, il est ignoré : tout est refusé, comme sans secret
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
  COUNT_QUERIES?: string; // tests seulement : "1" ajoute à chaque résultat MCP le nombre de requêtes D1 de l'invocation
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

/** Longueur la plus grande d'un identifiant de session ou d'un nom de projet reçu. */
export const MAX_NAME_CHARS = 200;
/** Un identifiant de session ou un nom de projet reçu par une route : sur une ligne, borné. Chaîne vide : absent. */
export const cleanName = (v: unknown) => (typeof v === "string" ? inline(v).slice(0, MAX_NAME_CHARS).trim() : "");

/** Nom du dernier dossier de cwd (gère / et \). */
export function projectOf(cwd: unknown): string {
  const parts = String(cwd ?? "").split(/[\\/]+/).filter(Boolean);
  // Un nom de dossier s'affiche dans des lignes d'état : il tient sur une ligne, et il est borné.
  return (parts.length ? inline(parts[parts.length - 1]).slice(0, MAX_NAME_CHARS).trim() : "") || "racine";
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
      const type = inline(String(t.type ?? "tâche")).slice(0, 40);
      const what = inline(String(t.description ?? t.command ?? t.name ?? t.agent_type ?? t.tool ?? ""));
      return what ? `${type} : ${what.slice(0, 120)}` : type;
    })
    .join(" ; ") + (tasks.length > 5 ? ` (+${tasks.length - 5})` : "");
}

const str = (v: unknown) => (typeof v === "string" ? v : "");

/**
 * Le marqueur de rapport final : « RAPPORT FINAL » en tête de la première ligne non vide, après d'éventuels
 * caractères de mise en forme (dièses, astérisques, tirets bas, signe de citation, guillemets, espaces).
 * Un message qui le cite plus loin n'est pas final.
 */
export function isFinalReport(message: string): boolean {
  const first = message.split(/\r?\n/).find((l) => l.trim() !== "") ?? "";
  return /^[\s#*_>"'«»“”‘’`]*RAPPORT FINAL/.test(first);
}

const CHANNEL_TAG = /<channel\b([^<>]*)>/g;
const MAX_TAGGED = 50;
/**
 * Numéros des consignes dont le prompt porte la balise : <channel source="…passe-plat…" instruction="N">.
 * Le prompt n'est pas une preuve (on peut taper une balise) : l'appelant ne retient que les consignes
 * réellement remises à la session.
 */
export function taggedInstructions(prompt: string): number[] {
  const ids = new Set<number>();
  for (const m of prompt.matchAll(CHANNEL_TAG)) {
    if (!/\bsource\s*=\s*"[^"]*passe-plat[^"]*"/.test(m[1])) continue;
    const n = /\binstruction\s*=\s*"(\d{1,15})"/.exec(m[1]);
    if (n) ids.add(Number(n[1]));
    if (ids.size >= MAX_TAGGED) break;
  }
  return [...ids].sort((a, b) => a - b);
}

/** Consignes d'une session : celles qui la visent, plus celles de son projet sans session. `sid`, `key` : paramètres SQL. */
export const ownInstruction = (sid: string, key: string) => `(session_id = ${sid} OR (session_id IS NULL AND project = ${key}))`;

/** Fin ou début de tour : les demandes d'autorisation restées sans réponse n'ont plus d'objet. */
const dropPending = (db: D1Database, sid: string) =>
  db.prepare(`DELETE FROM permission_requests WHERE session_id = ?1 AND behavior IS NULL`).bind(sid);

/**
 * Clôt les consignes que cette session a prises en charge et qui sont encore ouvertes.
 * `outcome` : close (fin de tour) | interrompue | erreur | fermee.
 */
const closeTaken = (db: D1Database, sid: string, now: number, outcome: string, message: string | null, final = 0, crons: number | null = null, evidence: string | null = null, sentAt: number | null = null) =>
  db
    .prepare(
      // `?8` : l'heure que le hook a posée sur ce Stop. Un Stop plus ancien que le dernier prompt de la session
      // est celui d'un tour précédent, arrivé en retard : il ne clôt pas le tour en cours.
      `UPDATE instructions SET closed_at = ?2, outcome = ?3, outcome_text = ?4, outcome_final = ?5, outcome_crons = ?6, evidence = ?7
       WHERE taken_session = ?1 AND taken_at IS NOT NULL AND closed_at IS NULL
         AND NOT EXISTS (SELECT 1 FROM sessions WHERE session_id = ?1 AND ?8 IS NOT NULL AND prompt_sent_at IS NOT NULL AND ?8 < prompt_sent_at)`,
    )
    .bind(sid, now, outcome, message === null ? null : message.slice(0, MAX_REPORT_CHARS), final, crons, evidence, sentAt);

/** L'heure que le hook a posée sur l'évènement (plugin 2.2), sur l'horloge de la machine de la session. */
const sentAtOf = (body: Record<string, unknown>) => (typeof body.sent_at === "number" && Number.isFinite(body.sent_at) && body.sent_at > 0 ? Math.trunc(body.sent_at) : null);
/** Texte de l'issue quand le prompt d'une consigne arrive au Worker après le Stop de son tour. */
export const LATE_PROMPT_NOTE = "(évènements reçus dans le désordre : la fin de ce tour est arrivée au Worker avant son prompt, son message de fin de tour n'a pas pu être rattaché à la consigne ; voir last_report)";

/**
 * Prompts techniques : Claude Code les soumet à la session comme un prompt (le hook UserPromptSubmit part), mais
 * personne ne les a tapés. C'est ici, et nulle part ailleurs dans le Worker, qu'ils sont reconnus ; le plugin tient
 * la même liste dans lib/evidence.mjs (`technicalPrompt`). Formes observées dans le champ `prompt` du hook :
 *  - <agent-message from="…"> : le retour d'un sous-agent ;
 *  - <task-notification> : la fin d'une tâche de fond.
 * La documentation des hooks ne décrit aucune de ces formes ni aucun champ d'origine : la liste vient de l'observation.
 * Seul le début du prompt compte : un texte tapé qui cite une de ces balises plus loin reste un prompt tapé.
 * Une consigne du canal (<channel …>) n'en fait pas partie : elle a son propre traitement, par sa balise.
 */
const TECHNICAL: [RegExp, string][] = [
  [/^\s*<agent-message\b/, "retour de sous-agent"],
  [/^\s*<task-notification\b/, "notification de tâche de fond"],
];
/** Le nom d'un prompt technique, ou null pour tout autre prompt (tapé, ou consigne du canal). */
export function technicalPrompt(prompt: string): string | null {
  for (const [form, name] of TECHNICAL) if (form.test(prompt)) return name;
  return null;
}

/**
 * Applique un évènement de hook. Renvoie false si l'évènement est ignoré.
 * `route` : "hook" | "permission" | "idle" (déterminé par l'URL).
 */
export const BYPASS = "bypassPermissions";
/** Issue d'une consigne refusée à la réception de son prompt (jamais prise en charge), et son motif. */
export const REFUSED = "refusee";
export const REFUSED_BYPASS = "session en bypassPermissions au moment du prompt";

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
    await env.DB.prepare(`UPDATE sessions SET permission_mode = ?2 WHERE session_id = ?1`).bind(cleanName(body.session_id), mode.slice(0, 40)).run();
  }
  return applied;
}

async function applyEvent(
  env: Env,
  route: "hook" | "permission" | "idle",
  body: Record<string, unknown>,
  now: number,
): Promise<boolean> {
  const sid = cleanName(body.session_id);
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
      // Le prompt complet, pas sa version coupée : une balise peut suivre un long texte.
      const tagged = taggedInstructions(str(body.prompt));
      // Session en bypassPermissions au moment du prompt (basculée à l'arrêt : aucun évènement ne l'avait dit, la
      // consigne a donc été remise) : la consigne n'est pas prise en charge, elle est close avec son motif, et ce
      // prompt ne met pas la session « en cours ». Le plugin bloque ce prompt dans le terminal ; son hook d'envoi
      // part quand même, c'est lui qui arrive ici. Le garde-fou est celui de la prise en charge : seulement les
      // consignes remises à cette session (ou à son projet sans session), jamais prises ni closes.
      const bypass = str(body.permission_mode) === BYPASS;
      if (tagged.length && bypass) {
        // Un seul aller-retour : le refus, puis la lecture de ce qui est refusé derrière ces balises, à l'instant ou
        // déjà avant (même évènement reçu deux fois, second prompt qui porte la même balise).
        const own = [JSON.stringify(tagged), sid, projectKey(project)] as const;
        const [done, known] = await db.batch<{ id: number; mission_id: number | null }>([
          db
            .prepare(
              `UPDATE instructions SET closed_at = ?4, outcome = '${REFUSED}', outcome_text = ?5, acked_at = coalesce(acked_at, ?4)
               WHERE id IN (SELECT value FROM json_each(?1)) AND delivered_at IS NOT NULL AND taken_at IS NULL AND closed_at IS NULL
                 AND ${ownInstruction("?2", "?3")}
               RETURNING id, mission_id`,
            )
            .bind(...own, now, REFUSED_BYPASS),
          db
            .prepare(
              `SELECT id, mission_id FROM instructions
               WHERE id IN (SELECT value FROM json_each(?1)) AND outcome = '${REFUSED}' AND closed_at IS NOT NULL AND ${ownInstruction("?2", "?3")} LIMIT 1`,
            )
            .bind(...own),
        ]);
        const refused = done.results ?? [];
        // Une consigne de cette session derrière une balise, refusée à l'instant ou déjà refusée : le plugin a
        // bloqué ce prompt, aucun tour ne commence et aucun Stop ne viendrait corriger un « en cours ».
        if (refused.length || known.results?.length) {
          // La ligne de session doit exister pour que son mode soit retenu (applyHook) : une session inconnue est
          // créée à l'arrêt, sans registre de tâches, jamais « en cours ». Une session connue n'est pas touchée.
          await ensure("arret").run();
          // Une ligne de journal par consigne refusée par CET évènement : un rejeu n'en écrit pas. Un échec du
          // journal ne défait pas le refus.
          if (refused.length) {
            await db
              .batch(refused.sort((x, y) => x.id - y.id).map((r) => journalStmt(db, now, `hook de la session ${sid.slice(0, 8).replace(/[^\w-]/g, "-")}`, { action: "consigne refusée", project: projectKey(project), session: sid, instruction: r.id, mission: r.mission_id, detail: REFUSED_BYPASS })))
              .catch(() => {});
          }
          return true;
        }
        // Aucune consigne de cette session derrière ces balises (texte tapé qui en cite une) : un prompt ordinaire.
      }
      // Un prompt peut arriver en plein tour (prompt technique, message tapé pendant le travail) : ce n'est
      // pas un début de tour. La règle porte sur l'état de la session, pas sur le texte du prompt : ce qui
      // attend une réponse dans un tour en cours attend toujours. Les deux instructions lisent l'état
      // d'avant l'évènement (pour une session inconnue, il n'y a rien à garder).
      // Un prompt technique (retour de sous-agent, fin d'une tâche de fond) n'est pas une demande : il ne remplace
      // pas la dernière, ne compte pas comme « autre prompt tapé », et ne retire aucune demande d'autorisation.
      // Seul le début du prompt tranche : un retour de sous-agent qui cite une balise de consigne reste technique.
      // Exception, décidée plus bas par la base et non par le texte : s'il prend réellement en charge une consigne
      // remise à cette session, il devient la dernière demande.
      const technical = technicalPrompt(str(body.prompt)) ? 1 : 0;
      // Ordre des évènements : chaque hook part seul, un prompt peut arriver après le Stop de son propre tour.
      // On compare les heures posées par le hook, toutes deux sur l'horloge de la machine de la session.
      const sent = sentAtOf(body);
      const LATE = `EXISTS (SELECT 1 FROM sessions WHERE session_id = ?3 AND ?5 IS NOT NULL AND stop_sent_at IS NOT NULL AND ?5 < stop_sent_at)`;
      // Vrai, dans la dernière instruction du lot, si la prise en charge juste au-dessus a pris une consigne.
      const JUST_TAKEN = `EXISTS (SELECT 1 FROM instructions WHERE taken_session = ?1 AND taken_at = ?2)`;
      await db.batch([
        db
          .prepare(
            `DELETE FROM permission_requests WHERE session_id = ?1 AND behavior IS NULL AND ?2 = 0
               AND NOT EXISTS (SELECT 1 FROM sessions WHERE session_id = ?1 AND state = 'en_cours')`,
          )
          .bind(sid, technical),
        ensure("en_cours"),
        // Un prompt sans balise tapé pendant un tour lancé par une consigne : l'issue le signalera. Avant la prise
        // en charge ci-dessous, pour que le prompt qui porte la consigne ne se compte pas lui-même.
        ...(!tagged.length && !technical
          ? [db.prepare(`UPDATE instructions SET other_prompts = other_prompts + 1 WHERE taken_session = ?1 AND taken_at IS NOT NULL AND closed_at IS NULL`).bind(sid)]
          : []),
        // Prise en charge. Garde-fou : seulement les consignes déjà remises à cette session (ou à son projet
        // sans session) ; un prompt tapé qui cite une balise ne peut pas dater la consigne d'une autre session.
        // En bypassPermissions, rien n'est pris en charge (voir plus haut).
        ...(tagged.length && !bypass
          ? [
              db
                .prepare(
                  // Prompt arrivé après la fin de son tour : la consigne est prise et close du même geste, sinon
                  // elle resterait « en cours » pour toujours. Une consigne déjà close (refusée) n'est pas rouverte.
                  `UPDATE instructions SET taken_at = ?1, taken_session = ?3, acked_at = coalesce(acked_at, ?1),
                     closed_at = CASE WHEN ${LATE} THEN ?1 END, outcome = CASE WHEN ${LATE} THEN 'close' END,
                     outcome_text = CASE WHEN ${LATE} THEN ?6 END
                   WHERE id IN (SELECT value FROM json_each(?2)) AND delivered_at IS NOT NULL AND taken_at IS NULL AND closed_at IS NULL
                     AND ${ownInstruction("?3", "?4")}`,
                )
                .bind(now, JSON.stringify(tagged), sid, projectKey(project), sent, LATE_PROMPT_NOTE),
            ]
          : []),
        db
          .prepare(
            // Un prompt technique ne remplace pas la dernière demande. Ici seul le texte peut trancher (un message
            // tapé en plein tour, lui, est une demande).
            `UPDATE sessions SET state = 'en_cours',
               prompt_at = CASE WHEN ?4 = 1 AND prompt_text IS NOT NULL AND NOT ${JUST_TAKEN} THEN prompt_at ELSE ?2 END,
               prompt_text = CASE WHEN ?4 = 1 AND prompt_text IS NOT NULL AND NOT ${JUST_TAKEN} THEN prompt_text ELSE ?3 END,
               permission_at = CASE WHEN state = 'en_cours' OR ?4 = 1 THEN permission_at ELSE NULL END,
               bg_summary = NULL, error_text = NULL, updated_at = ?2,
               prompt_sent_at = CASE WHEN ?5 IS NULL THEN prompt_sent_at ELSE max(coalesce(prompt_sent_at, 0), ?5) END
             WHERE session_id = ?1 AND (?5 IS NULL OR stop_sent_at IS NULL OR ?5 >= stop_sent_at)`,
          )
          .bind(sid, now, str(body.prompt).slice(0, 500), technical, sent),
      ]);
      return true;
    }
    case "Stop": {
      const message = str(body.last_assistant_message);
      const tasks = Array.isArray(body.background_tasks) ? body.background_tasks : null;
      const crons = Array.isArray(body.session_crons) ? body.session_crons.length : 0;
      const open = tasks ? unfinishedTasks(tasks) : [];
      const state = open.length > 0 ? "fond" : "arret";
      const final = isFinalReport(message);
      const stmts = [
        // Fin de tour : les demandes restées sans réponse n'ont plus d'objet. Sauf pour un Stop en retard, plus
        // ancien que le dernier prompt : il ne touche pas au tour en cours.
        db
          .prepare(
            `DELETE FROM permission_requests WHERE session_id = ?1 AND behavior IS NULL
               AND NOT EXISTS (SELECT 1 FROM sessions WHERE session_id = ?1 AND ?2 IS NOT NULL AND prompt_sent_at IS NOT NULL AND ?2 < prompt_sent_at)`,
          )
          .bind(sid, sentAtOf(body)),
        ensure(state),
        // Par défaut seuls les rapports finaux sont conservés : moins de contenu du dépôt chez un tiers.
        // Avant la mise à jour de la session, qui retient l'heure de ce Stop : le même Stop reçu une seconde fois
        // (même session, même heure posée par le hook) ne crée pas de second rapport. Un hook sans heure (2.1.0)
        // garde son comportement.
        ...(message.trim() && (final || storeAllReports(env))
          ? [
              db
                .prepare(
                  `INSERT INTO reports (session_id, project, created_at, final, text)
                   SELECT ?1, ?2, ?3, ?4, ?5
                   WHERE NOT EXISTS (SELECT 1 FROM sessions WHERE session_id = ?1 AND ?6 IS NOT NULL AND stop_sent_at = ?6)`,
                )
                .bind(sid, project, now, final ? 1 : 0, message.slice(0, MAX_REPORT_CHARS), sentAtOf(body)),
            ]
          : []),
        db
          .prepare(
            // Un Stop plus ancien que le dernier prompt (tour précédent, arrivé en retard) ne change pas l'état.
            `UPDATE sessions SET state = ?2, stopped_at = ?3, bg_summary = ?4, bg_known = ?5, crons = ?6,
               permission_at = NULL, updated_at = ?3, stop_sent_at = coalesce(?7, stop_sent_at)
             WHERE session_id = ?1 AND (?7 IS NULL OR prompt_sent_at IS NULL OR ?7 >= prompt_sent_at)`,
          )
          .bind(sid, state, now, open.length ? summarizeTasks(open) : null, tasks ? 1 : 0, crons, sentAtOf(body)),
      ];
      // Fin du tour : les consignes prises en charge sont closes, avec le message de fin, même sans marqueur.
      // Un Stop qui laisse du travail de fond ne clôt rien : on attend le suivant.
      // Les preuves jointes par le hook (plugin 2.2) suivent l'issue ; un hook plus ancien n'en joint pas.
      if (!open.length) stmts.push(closeTaken(db, sid, now, "close", message, final ? 1 : 0, crons, cleanEvidence(body.evidence), sentAtOf(body)));
      await db.batch(stmts);
      return true;
    }
    case "Interrupt":
      await db.batch([
        ensure("interrompu"),
        db.prepare(`UPDATE sessions SET state = 'interrompu', permission_at = NULL, updated_at = ?2 WHERE session_id = ?1`).bind(sid, now),
        closeTaken(db, sid, now, "interrompue", null),
      ]);
      return true;
    case "StopFailure": {
      const detail = [str(body.error), str(body.last_assistant_message)].filter(Boolean).join(" — ").slice(0, 300);
      await db.batch([
        ensure("erreur"),
        db.prepare(`UPDATE sessions SET state = 'erreur', error_text = ?3, updated_at = ?2 WHERE session_id = ?1`).bind(sid, now, detail),
        closeTaken(db, sid, now, "erreur", detail || null),
      ]);
      return true;
    }
    case "SessionEnd":
      await db.batch([
        ensure("fermee"),
        db.prepare(`UPDATE sessions SET state = 'fermee', permission_at = NULL, updated_at = ?2 WHERE session_id = ?1`).bind(sid, now),
        closeTaken(db, sid, now, "fermee", null),
        // Le relais de la session s'arrête avec elle : son signe de vie ne doit pas la laisser « à l'écoute » une
        // minute de plus, ni lui attirer une consigne. Un relais encore vivant se réannonce à son relevé suivant.
        db.prepare(`DELETE FROM channel_seen WHERE id = ?1`).bind(sid),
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
/** Un signe de vie n'est réécrit que s'il a cet âge, ou si l'état du relais change : six écritures par minute deviennent deux. */
export const HEARTBEAT_EVERY_MS = 25_000;
/** Protocole 2 : remis au relais et non confirmé après ce délai, c'est resservi. */
export const RESERVE_AFTER_MS = 20_000;

export interface PullOptions {
  hold?: boolean;
  /** Version du protocole annoncée par le relais. Absente (relais 2.1.0) : la remise vaut confirmation. */
  proto?: number;
  /** Le relais relevait sans session et annonce la sienne pour la première fois. */
  bound?: boolean;
  /** Ce que le relais confirme avoir reçu aux relevés précédents. */
  ack?: { instructions: number[]; verdicts: string[] };
  /** Rempli par pull : le signe de vie a-t-il été écrit (tests du quota). */
  info?: { wrote?: boolean };
}

/** Confirmations du relais, ramenées à leur forme : des numéros, des identifiants de demande, en nombre borné. */
export function readAck(raw: unknown): { instructions: number[]; verdicts: string[] } {
  const o = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
  const list = (v: unknown) => (Array.isArray(v) ? v.slice(0, 100) : []);
  return {
    instructions: list(o.instructions).map(Number).filter((n) => Number.isInteger(n) && n > 0),
    verdicts: list(o.verdicts).filter((v): v is string => typeof v === "string" && REQUEST_ID.test(v)),
  };
}

export async function pull(env: Env, project: string, sessionId: string | null = null, now = Date.now(), opts: PullOptions = {}) {
  const key = projectKey(project);
  const hold = opts.hold === true;
  const confirmed = (opts.proto ?? 1) >= 2;
  const beat = [
    // Le relais vient d'apprendre sa session (premier prompt, ou relais relancé dans une session connue) : la
    // ligne qu'il tenait au nom du projet seul n'a plus lieu d'être, sinon il apparaîtrait deux fois pendant une
    // minute. Un relais 2.2 le dit lui-même, une fois (`bound`). Un relais plus ancien ne dit rien : on le déduit
    // de l'absence de ligne pour sa session. Un autre relais du dossier, réellement sans session, recrée la
    // sienne à son relevé suivant.
    ...(sessionId && opts.bound
      ? [env.DB.prepare(`DELETE FROM channel_seen WHERE id = ?1`).bind(`p:${key}`)]
      : sessionId && !confirmed
        ? [env.DB.prepare(`DELETE FROM channel_seen WHERE id = ?1 AND NOT EXISTS (SELECT 1 FROM channel_seen WHERE id = ?2)`).bind(`p:${key}`, sessionId)]
        : []),
    // Une seule instruction : écrit si la ligne manque, si elle a vieilli, ou si ce que le relais dit de lui change.
    env.DB
      .prepare(
        `INSERT INTO channel_seen (id, project, session_id, seen_at, hold) VALUES (?1, ?2, ?3, ?4, ?5)
         ON CONFLICT(id) DO UPDATE SET project = ?2, seen_at = ?4, hold = ?5
         WHERE channel_seen.seen_at <= ?6 OR channel_seen.hold != ?5 OR channel_seen.project != ?2`,
      )
      .bind(sessionId ?? `p:${key}`, key, sessionId, now, hold ? 1 : 0, now - HEARTBEAT_EVERY_MS),
  ];
  const wrote = (results: D1Result[]) => {
    if (opts.info) opts.info.wrote = (results[beat.length - 1]?.meta.changes ?? 0) > 0;
  };
  const scope = (project: string, session: string) => `((session_id IS NULL AND project = ${project}) OR (${session} IS NOT NULL AND session_id = ${session}))`;
  const ack = confirmed ? readAck(opts.ack) : { instructions: [], verdicts: [] };
  // Confirmations : ce que le relais dit avoir reçu ne sera pas resservi, et un verdict confirmé est supprimé.
  // Elles sont prises même quand rien n'est remis (relais qui retient, session en bypassPermissions).
  const acks = [
    ...(ack.instructions.length
      ? [env.DB.prepare(`UPDATE instructions SET acked_at = ?2 WHERE id IN (SELECT value FROM json_each(?1)) AND delivered_at IS NOT NULL AND acked_at IS NULL AND ${scope("?3", "?4")}`).bind(JSON.stringify(ack.instructions), now, key, sessionId)]
      : []),
    ...(ack.verdicts.length
      ? [env.DB.prepare(`DELETE FROM permission_requests WHERE request_id IN (SELECT value FROM json_each(?1)) AND behavior IS NOT NULL AND delivered_at IS NOT NULL AND ${scope("?2", "?3")}`).bind(JSON.stringify(ack.verdicts), key, sessionId)]
      : []),
  ];
  const nothing = async () => {
    wrote(await env.DB.batch([...beat, ...acks]));
    return { instructions: [], verdicts: [] };
  };
  // Canal qui retient (bypassPermissions, ou mode encore inconnu) : signe de vie seulement, rien n'est retiré de la file.
  if (hold) return nothing();
  // Second verrou, côté serveur : même si le canal ne retient pas, rien n'est livré à une session vue en bypassPermissions.
  if (sessionId) {
    const s = await env.DB.prepare(`SELECT permission_mode FROM sessions WHERE session_id = ?1`).bind(sessionId).first<{ permission_mode: string | null }>();
    if (s?.permission_mode === BYPASS) return nothing();
    // Relais en protocole 2 qui annonce une session dont aucun hook n'a jamais parlé : son mode d'autorisation
    // n'a été déclaré que par le relais lui-même, rien ne le recoupe. Rien ne sort tant que la ligne manque
    // (le premier évènement de hook la crée). Une ligne sans mode connu garde la règle d'avant, comme un
    // relais plus ancien.
    if (confirmed && !s) return nothing();
  }
  // Canal qui ignore sa session (relais v1) : on ne peut pas savoir laquelle il sert, donc rien ne sort
  // tant qu'une session ouverte du projet est en bypassPermissions.
  if (!sessionId) {
    const s = await env.DB
      .prepare(`SELECT count(*) AS n FROM sessions WHERE lower(project) = ?1 AND permission_mode = ?2 AND state != 'fermee' AND updated_at > ?3`)
      .bind(key, BYPASS, now - DAY_MS)
      .first<{ n: number }>();
    if (s && s.n > 0) return nothing();
  }
  // Note, sans rien changer à la remise : la session du relais est-elle en plein tour à cet instant ? Une fois
  // vrai, cela le reste (une consigne resservie n'est pas réinjectée par le relais). `?4` : la session du relais.
  const SERVED_IN_TURN = `max(coalesce(served_in_turn, 0), coalesce((SELECT state = 'en_cours' FROM sessions WHERE session_id = ?4), 0))`;
  const results = await env.DB.batch([
    ...beat,
    ...acks,
    confirmed
      ? env.DB
          .prepare(
            // Nouvelles consignes, et celles déjà remises que le relais n'a ni confirmées ni vues prises en charge.
            // Une ligne remise par un Worker d'avant (served_at absent) valait confirmation : elle n'est pas resservie.
            `UPDATE instructions SET delivered_at = coalesce(delivered_at, ?2), served_at = ?2, served_in_turn = ${SERVED_IN_TURN}
             WHERE created_at > ?3 AND ${NOT_PAUSED} AND ${scope("?1", "?4")}
               AND (delivered_at IS NULL OR (acked_at IS NULL AND taken_at IS NULL AND closed_at IS NULL AND served_at <= ?5))
             RETURNING id, text, evidence_level, delivered_at`,
          )
          .bind(key, now, now - INSTRUCTION_TTL_MS, sessionId, now - RESERVE_AFTER_MS)
      : env.DB
          .prepare(
            // Relais sans protocole : la remise vaut confirmation, comme avant.
            `UPDATE instructions SET delivered_at = ?2, served_at = ?2, acked_at = ?2, served_in_turn = ${SERVED_IN_TURN}
             WHERE delivered_at IS NULL AND created_at > ?3 AND ${NOT_PAUSED} AND ${scope("?1", "?4")}
             RETURNING id, text, evidence_level, delivered_at`,
          )
          .bind(key, now, now - INSTRUCTION_TTL_MS, sessionId),
    confirmed
      ? env.DB
          .prepare(
            // Le verdict reste en base jusqu'à sa confirmation : delivered_at date sa dernière remise.
            `UPDATE permission_requests SET delivered_at = ?4
             WHERE behavior IS NOT NULL AND created_at > ?2 AND ${NOT_PAUSED} AND ${scope("?1", "?3")}
               AND (delivered_at IS NULL OR delivered_at <= ?5)
             RETURNING request_id, behavior`,
          )
          .bind(key, now - INSTRUCTION_TTL_MS, sessionId, now, now - RESERVE_AFTER_MS)
      : env.DB
          .prepare(
            // Livrée, la demande est supprimée : elle contient des commandes et des contenus de fichiers.
            `DELETE FROM permission_requests
             WHERE behavior IS NOT NULL AND created_at > ?2 AND ${NOT_PAUSED} AND ${scope("?1", "?3")}
             RETURNING request_id, behavior`,
          )
          .bind(key, now - INSTRUCTION_TTL_MS, sessionId),
  ]);
  wrote(results);
  const [res, ver] = results.slice(-2);
  // Le niveau de preuves demandé suit la consigne ; « light », le défaut, ne s'écrit pas : la réponse garde sa forme d'avant.
  const served = (res.results ?? []) as { id: number; text: string; evidence_level: string | null; delivered_at: number }[];
  const rows = served.map((r) =>
    r.evidence_level && r.evidence_level !== "light" ? { id: r.id, text: r.text, evidence: r.evidence_level } : { id: r.id, text: r.text },
  );
  const verdicts = ((ver.results ?? []) as { request_id: string; behavior: "allow" | "deny" }[]).map((v) => ({ request_id: v.request_id, behavior: v.behavior }));
  // Journal, côté relais : ce qui vient d'être remis, par numéro et par identifiant, sans contenu.
  if (rows.length || verdicts.length) {
    const by = `relais${sessionId ? ` de la session ${sessionId.slice(0, 8).replace(/[^\w-]/g, "-")}` : " sans session"}`;
    await env.DB
      .batch([
        ...served.map((r) => journalStmt(env.DB, now, by, { action: "consigne remise au relais", project: key, session: sessionId, instruction: r.id, detail: r.delivered_at < now ? "resservie, faute de confirmation" : null })),
        ...verdicts.map((v) => journalStmt(env.DB, now, by, { action: "verdict remis au relais", project: key, session: sessionId, detail: `[${v.request_id}] ${v.behavior}` })),
      ])
      .catch(() => {});
  }
  // Verdict remis au relais : la demande n'attend plus. Sans session connue, on ne sait pas quelle ligne effacer.
  if (verdicts.length && sessionId) {
    await env.DB.prepare(`UPDATE sessions SET permission_at = NULL WHERE session_id = ?1`).bind(sessionId).run();
  }
  return { instructions: rows.sort((a, b) => a.id - b.id), verdicts };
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
    .bind(requestId, projectKey(project), sessionId, inline(str(body.tool_name)).slice(0, 200), clip(str(body.description)), clip(str(body.input_preview)), now)
    .run();
  return true;
}

/** Quelle demande reçoit la réponse : par l'identifiant de Claude Code (outil), ou par sa ligne, bornée à une session (question de tâche). */
export type PermissionSelector = { requestId: string } | { rowId: number; sessionId: string; project: string };

/**
 * Enregistre la réponse à une demande d'autorisation. Une seule instruction SQL : de deux réponses concurrentes,
 * la première l'emporte, la seconde ne trouve plus rien. Renvoie null si aucune demande n'attendait.
 */
export async function answerPermission(env: Env, sel: PermissionSelector, behavior: "allow" | "deny", now = Date.now()) {
  const byRequest = "requestId" in sel;
  const inner = byRequest
    ? `SELECT max(id) FROM permission_requests WHERE request_id = ?1 AND behavior IS NULL AND created_at > ?4`
    : `SELECT id FROM permission_requests WHERE id = ?1 AND behavior IS NULL AND created_at > ?4
         AND (session_id = ?5 OR (session_id IS NULL AND project = ?6))`;
  const stmt = env.DB.prepare(
    `UPDATE permission_requests SET behavior = ?2, answered_at = ?3 WHERE id = (${inner}) RETURNING request_id, tool_name, project, session_id`,
  );
  const bound = byRequest
    ? stmt.bind(sel.requestId, behavior, now, now - INSTRUCTION_TTL_MS)
    : stmt.bind(sel.rowId, behavior, now, now - INSTRUCTION_TTL_MS, sel.sessionId, projectKey(sel.project));
  return bound.first<{ request_id: string; tool_name: string; project: string; session_id: string | null }>();
}

/** Ce que la purge a supprimé, table par table (null : la suppression a échoué), et les échecs, pour le journal du Worker. */
export interface Purged { counts: Record<string, number | null>; failures: string[] }

export async function purge(env: Env, now = Date.now()): Promise<Purged> {
  const cut = now - retentionMs(env);
  const counts: Record<string, number | null> = {};
  const failures: string[] = [];
  // Un groupe par lot D1. Un lot est une transaction : les tables de migrations plus récentes ont le leur, pour
  // qu'une base où l'une d'elles manque encore ne défasse pas les suppressions des autres. Un échec n'est pas
  // avalé : il est rendu à l'appelant, qui l'écrit, et les groupes suivants sont purgés quand même.
  const group = async (stmts: [table: string, stmt: D1PreparedStatement][]) => {
    try {
      const out = await env.DB.batch(stmts.map(([, stmt]) => stmt));
      stmts.forEach(([table], i) => (counts[table] = out[i]?.meta.changes ?? 0));
    } catch (error) {
      for (const [table] of stmts) counts[table] = null;
      failures.push(`(${stmts.map(([table]) => table).join(", ")}) : ${inline(error instanceof Error ? error.message : String(error)).slice(0, 300)}`);
    }
  };
  await group([
    ["sessions", env.DB.prepare(`DELETE FROM sessions WHERE updated_at < ?1`).bind(cut)],
    ["reports", env.DB.prepare(`DELETE FROM reports WHERE created_at < ?1`).bind(cut)],
    ["instructions", env.DB.prepare(`DELETE FROM instructions WHERE created_at < ?1`).bind(cut)],
    ["channel_seen", env.DB.prepare(`DELETE FROM channel_seen WHERE seen_at < ?1`).bind(cut)],
    // Demandes d'autorisation : sans objet au bout de 15 min, jamais gardées plus d'un jour.
    ["permission_requests", env.DB.prepare(`DELETE FROM permission_requests WHERE created_at < ?1`).bind(Math.max(cut, now - DAY_MS))],
  ]);
  // Tâches MCP d'essai, inconnues dès leur expiration.
  await group([["mcp_tasks", env.DB.prepare(`DELETE FROM mcp_tasks WHERE expires_at <= ?1`).bind(now)]]);
  // Journal et missions : même durée de conservation que le reste.
  await group([
    ["journal", env.DB.prepare(`DELETE FROM journal WHERE at < ?1`).bind(cut)],
    ["missions", env.DB.prepare(`DELETE FROM missions WHERE created_at < ?1`).bind(cut)],
  ]);
  // Essais du secret propriétaire : sans objet dès la fin de leur fenêtre.
  await group([["owner_tries", env.DB.prepare(`DELETE FROM owner_tries WHERE until <= ?1`).bind(now)]]);
  return { counts, failures };
}
