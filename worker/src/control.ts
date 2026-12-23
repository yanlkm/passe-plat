// Mission, journal, arrêt d'urgence : ce qui encadre l'envoi de consignes.
import type { Env } from "./hooks.ts";
import { field, fmtDate, inline } from "./format.ts";

export { field };

/** Ce que le Worker sait de l'appelant, sans rien inventer : identité OAuth, client OAuth, client MCP s'il s'annonce. */
export interface Caller { login?: string; id?: string; client?: string; mcp?: string }
/**
 * L'identité et le client OAuth sont vérifiés par le Worker ; le nom du client MCP est ce que le client dit de
 * lui-même, et le journal le marque comme tel, entre guillemets, en dernier.
 */
export const describeCaller = (c: Caller) =>
  [
    c.login ? `identité ${field(c.login, 80)}${c.id ? ` (id ${field(c.id, 40)})` : ""}` : null,
    c.client ? `client OAuth ${field(c.client, 200)}` : null,
    c.mcp ? `client MCP auto-déclaré « ${field(c.mcp, 120).replace(/[«»]/g, "'")} »` : null,
  ].filter(Boolean).join(" · ") || "inconnu";

export const MISSION_MAX_CONTRACT = 8000;
export const MISSION_DEFAULT_INSTRUCTIONS = 6;
export const MISSION_MAX_INSTRUCTIONS = 20;
export const MISSION_DEFAULT_HOURS = 4;
export const MISSION_MAX_HOURS = 24;
/** Frein : au plus tant de consignes par heure et par projet. */
export const HOURLY_LIMIT = 30;
export const HOUR_MS = 60 * 60 * 1000;

export interface Entry { action: string; project?: string | null; session?: string | null; instruction?: number | null; mission?: number | null; detail?: string | null }

/** Une ligne de journal. `instruction: "last"` : le numéro de la ligne insérée juste avant, dans le même lot. */
export function journalStmt(db: D1Database, now: number, caller: string, e: Omit<Entry, "instruction"> & { instruction?: number | null | "last" }) {
  const last = e.instruction === "last";
  return db
    .prepare(
      // « last » : seulement si l'insertion qui précède dans le lot a bien écrit une ligne.
      `INSERT INTO journal (at, action, project, session_id, instruction, mission, detail, caller)
       SELECT ?1, ?2, ?3, ?4, ${last ? "last_insert_rowid()" : "?8"}, ?5, ?6, ?7${last ? " WHERE changes() > 0" : ""}`,
    )
    .bind(now, e.action, e.project ?? null, e.session ?? null, e.mission ?? null, e.detail ?? null, caller, ...(last ? [] : [e.instruction ?? null]));
}
/** Écrit une ligne de journal ; un échec du journal ne doit pas défaire l'action déjà faite. */
export const journal = (env: Env, now: number, caller: string, e: Entry) =>
  journalStmt(env.DB, now, caller, e).run().then(() => true, () => false);

export interface Pause { at: number; reason: string | null }
export const readPause = (env: Env) =>
  env.DB.prepare(`SELECT at, value AS reason FROM settings WHERE key = 'pause'`).first<Pause>();
/** La pause, telle que status, wait_for_instruction et l'envoi d'une consigne la disent, en première ligne. */
export const pauseLine = (p: Pause, tz: string) =>
  `⏸ PAUSE active depuis ${fmtDate(p.at, tz)}${p.reason ? ` — raison : ${inline(p.reason)}` : ""} : aucune consigne ni réponse n'est remise aux relais.`;
/** Ce qu'il faut ajouter à une réponse d'autorisation enregistrée pendant une pause : elle n'est pas remise. */
export const HELD_ANSWER = "⏸ PAUSE active : cette réponse est enregistrée mais n'est PAS remise au relais. Elle le sera à la levée de la pause si la demande a alors moins de 15 minutes ; sinon elle sera perdue, et la session attend toujours.";
/** À mettre dans le WHERE d'une remise au relais : rien ne sort pendant une pause. */
export const NOT_PAUSED = `NOT EXISTS (SELECT 1 FROM settings WHERE key = 'pause')`;

export interface MissionRow {
  id: number; project: string; session_id: string; contract: string; max_instructions: number; used: number;
  evidence: string | null; created_at: number; expires_at: number; closed_at: number | null; verdict: string | null; note: string | null;
}
export const readMission = (env: Env, id: number) => env.DB.prepare(`SELECT * FROM missions WHERE id = ?1`).bind(id).first<MissionRow>();

/** Pourquoi cette mission n'accepte plus de consigne, ou null si elle en accepte. */
export function missionRefusal(m: MissionRow, now: number, fmt: (ms: number) => string): string | null {
  if (m.closed_at !== null) return `la mission n° ${m.id} est close (${m.verdict === "accepted" ? "acceptée" : "abandonnée"} le ${fmt(m.closed_at)})`;
  if (now >= m.expires_at) return `la mission n° ${m.id} a expiré le ${fmt(m.expires_at)}`;
  if (m.used >= m.max_instructions) return `le budget de la mission n° ${m.id} est épuisé (${m.used} consigne(s) sur ${m.max_instructions})`;
  return null;
}

/** Prend une consigne sur le budget, en une instruction SQL : deux envois concurrents ne dépassent pas le budget. */
export const spendMission = (env: Env, id: number, now: number) =>
  env.DB
    .prepare(`UPDATE missions SET used = used + 1 WHERE id = ?1 AND closed_at IS NULL AND expires_at > ?2 AND used < max_instructions RETURNING used, max_instructions`)
    .bind(id, now)
    .first<{ used: number; max_instructions: number }>();
