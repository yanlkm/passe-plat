// L'issue d'une consigne : un seul modèle, lu depuis la base à chaque requête, pour les deux transports
// (l'outil wait_for_instruction et la tâche MCP rendue par send_instruction).
import { INSTRUCTION_TTL_MS, REFUSED, REFUSED_BYPASS, projectKey, type Env } from "./hooks.ts";
import { pauseLine } from "./control.ts";
import { asLevel, details, facts, parseEvidence, unbacked, viewFor } from "./evidence.ts";
import { DAY, IN_TURN, TAKE_GRACE_MS, ago, background, describeState, fmtDate, inline, pendingFor, quote, span, stuckInTurn, type PendingRow, type SessionRow } from "./format.ts";

export { quote };

/** Session EN COURS dont le relais lié se tait depuis ce délai : la consigne n'aboutira probablement pas. */
export const OUTCOME_MUTE_MS = 10 * 60 * 1000;
/** Une tâche de suivi vit aussi longtemps que l'on peut raisonnablement attendre un tour. */
export const FOLLOW_TTL_MS = DAY;
export const FOLLOW_POLL_MS = 10_000;
/** Préfixe des identifiants de tâche qui suivent une consigne (les tâches de task_probe n'en ont pas). */
export const FOLLOW_PREFIX = "i-";

export type Phase =
  | "file" | "remise" | "cours" | "fond" | "decision" // la consigne suit son cours
  | "close" // le tour qui l'a prise est terminé
  | "interrompue" | "erreur" | "fermee" | "perdue" | "expiree" | "muet" | "refusee"; // échecs

const FAILED = new Set<Phase>(["interrompue", "erreur", "fermee", "perdue", "expiree", "muet", REFUSED]);
export const isFailure = (p: Phase) => FAILED.has(p);
/** Une issue est établie : il n'y a plus rien à attendre. */
export const isSettled = (p: Phase) => p === "close" || FAILED.has(p);

interface Row {
  id: number; project: string; session_id: string | null; created_at: number; delivered_at: number | null;
  taken_at: number | null; taken_session: string | null; closed_at: number | null; outcome: string | null;
  outcome_text: string | null; outcome_final: number | null; outcome_crons: number | null; other_prompts: number;
  task_id: string | null; track_cancelled_at: number | null; tracked: number;
  evidence_level: string | null; evidence: string | null; mission_id: number | null;
  acked_at: number | null; served_in_turn: number | null;
  /** Demandes d'autorisation en attente lues avec la consigne (JSON), ou null quand la lecture ne les demande pas. */
  pending: string | null;
  pause_at: number | null; pause_reason: string | null;
  s_id: string | null; s_project: string | null; s_state: string | null; s_stopped_at: number | null; s_updated_at: number | null;
  s_bg_summary: string | null; s_bg_known: number | null; s_error_text: string | null; relay_seen: number | null;
}

export interface Tracked { row: Row; phase: Phase; pending: PendingRow[]; session: SessionRow | null }

// La session suivie : celle qui a pris la consigne, sinon celle qu'elle vise, sinon la plus récente du projet.
// `pendingSince` : le paramètre SQL qui borne les demandes d'autorisation à lire dans la même requête (celles de
// la session suivie, et celles sans session, que l'appelant trie par projet) ; null : la lecture ne les demande pas.
const select = (pendingSince: string | null) => `
  SELECT i.id, i.project, i.session_id, i.created_at, i.delivered_at, i.taken_at, i.taken_session, i.closed_at, i.outcome,
         i.outcome_text, i.outcome_final, i.outcome_crons, i.other_prompts, i.task_id, i.track_cancelled_at, i.tracked, i.evidence_level, i.evidence, i.mission_id,
         i.acked_at, i.served_in_turn,
         ${
           pendingSince
             ? `(SELECT json_group_array(json_object('id', p.id, 'request_id', p.request_id, 'tool_name', p.tool_name, 'description', p.description,
                   'input_preview', p.input_preview, 'created_at', p.created_at, 'project', p.project, 'session_id', p.session_id))
                 FROM permission_requests p
                 WHERE p.behavior IS NULL AND p.created_at > ${pendingSince} AND (p.session_id = s.session_id OR p.session_id IS NULL))`
             : "NULL"
         } AS pending,
         (SELECT at FROM settings WHERE key = 'pause') AS pause_at, (SELECT value FROM settings WHERE key = 'pause') AS pause_reason,
         s.session_id AS s_id, s.project AS s_project, s.state AS s_state, s.stopped_at AS s_stopped_at, s.updated_at AS s_updated_at,
         s.bg_summary AS s_bg_summary, s.bg_known AS s_bg_known, s.error_text AS s_error_text, c.seen_at AS relay_seen
  FROM instructions i
  LEFT JOIN sessions s ON s.session_id = coalesce(i.taken_session, i.session_id,
    (SELECT session_id FROM sessions WHERE lower(project) = i.project ORDER BY updated_at DESC LIMIT 1))
  LEFT JOIN channel_seen c ON c.id = s.session_id`;

/**
 * Les demandes en attente de la session suivie, telles que la requête de la consigne les a ramenées : celles de
 * la session, plus celles de son projet sans session, par numéro. La même règle que `pendingFor`.
 * null : rien d'exploitable dans la ligne (l'appelant relit alors par `pendingFor`).
 */
function pendingOf(raw: string | null, s: SessionRow): PendingRow[] | null {
  if (raw === null) return null;
  try {
    const key = projectKey(s.project);
    return (JSON.parse(raw) as (PendingRow & { project: string; session_id: string | null })[])
      .filter((p) => p.session_id === s.session_id || (p.session_id === null && p.project === key))
      .sort((a, b) => a.id - b.id)
      .map((p) => ({ id: p.id, request_id: p.request_id, tool_name: p.tool_name, description: p.description, input_preview: p.input_preview, created_at: p.created_at }));
  } catch {
    return null;
  }
}

function sessionOf(r: Row): SessionRow | null {
  if (r.s_id === null || r.s_state === null) return null;
  return {
    session_id: r.s_id, project: r.s_project ?? r.project, state: r.s_state, prompt_at: null, prompt_text: null,
    stopped_at: r.s_stopped_at, bg_summary: r.s_bg_summary, bg_known: r.s_bg_known ?? 0, crons: 0,
    permission_at: null, error_text: r.s_error_text, updated_at: r.s_updated_at ?? 0, permission_mode: null,
  };
}

/** Session EN COURS dont le relais lié et les hooks se taisent : rien n'aboutira tant qu'elle ne revient pas. */
const silent = (r: Row, s: SessionRow, now: number) =>
  s.state === "en_cours" && r.relay_seen !== null && now - r.relay_seen > OUTCOME_MUTE_MS && now - s.updated_at > OUTCOME_MUTE_MS;

/** Où en est la consigne, sans regarder les demandes d'autorisation. */
function phaseOf(r: Row, s: SessionRow | null, now: number): Phase {
  if (r.closed_at !== null) {
    return r.outcome === "interrompue" || r.outcome === "erreur" || r.outcome === "fermee" || r.outcome === REFUSED ? r.outcome : "close";
  }
  if (r.delivered_at === null) return now - r.created_at > INSTRUCTION_TTL_MS ? "expiree" : "file";
  if (r.taken_at === null) {
    // Remise au relais, jamais prise en charge : même règle que status (90 s après la remise ou le dernier arrêt).
    if (!s) return now - r.delivered_at > TAKE_GRACE_MS ? "perdue" : "remise";
    if (s.state === "en_cours") return silent(r, s, now) ? "muet" : "remise"; // en file dans la session, lue à la fin du tour
    if (s.state === "fermee") return r.session_id !== null ? "fermee" : now - r.delivered_at > TAKE_GRACE_MS ? "perdue" : "remise";
    const stoppedAt = (s.state === "arret" || s.state === "repos" || s.state === "fond") && s.stopped_at !== null ? s.stopped_at : s.updated_at;
    return now - Math.max(r.delivered_at, stoppedAt) > TAKE_GRACE_MS ? "perdue" : "remise";
  }
  if (!s) return "cours";
  if (s.state === "fond") return "fond";
  if (silent(r, s, now)) return "muet";
  return "cours";
}

/**
 * Lit l'état d'une consigne. Une requête D1 : la consigne avec sa session, son relais et les demandes
 * d'autorisation en attente (elles ne comptent que pendant le tour).
 * Secours : si cette requête échoue (des demandes assez volumineuses pour dépasser la taille d'une valeur D1),
 * la lecture d'avant, en deux requêtes.
 */
export async function track(env: Env, by: { id: number } | { taskId: string }, now: number): Promise<Tracked | null> {
  const read = (withPending: boolean) =>
    "id" in by
      ? env.DB.prepare(`${select(withPending ? "?2" : null)} WHERE i.id = ?1`).bind(by.id, ...(withPending ? [now - INSTRUCTION_TTL_MS] : [])).first<Row>()
      : env.DB
          .prepare(`${select(withPending ? "?3" : null)} WHERE i.task_id = ?1 AND i.created_at > ?2`)
          .bind(by.taskId, now - FOLLOW_TTL_MS, ...(withPending ? [now - INSTRUCTION_TTL_MS] : []))
          .first<Row>();
  const row = await read(true).catch(() => read(false));
  if (!row) return null;
  const session = sessionOf(row);
  let phase = phaseOf(row, session, now);
  let pending: PendingRow[] = [];
  if (session && (phase === "cours" || phase === "fond")) {
    pending = pendingOf(row.pending, session) ?? (await pendingFor(env, session, now));
    if (pending.length) phase = "decision";
  }
  return { row, phase, pending, session };
}

/** Les consignes d'une mission, chacune avec son état : une seule requête, sans les demandes d'autorisation. */
export async function trackMission(env: Env, mission: number, now: number): Promise<Tracked[]> {
  const rows = (await env.DB.prepare(`${select(null)} WHERE i.mission_id = ?1 ORDER BY i.id`).bind(mission).all<Row>()).results;
  return rows.map((row) => {
    const session = sessionOf(row);
    return { row, phase: phaseOf(row, session, now), pending: [], session };
  });
}

/** L'état en une ligne : sert de message d'état à la tâche et de ligne « Issue » au texte. */
export function label(t: Tracked, now: number): string {
  const { row: r, session: s } = t;
  switch (t.phase) {
    case "file": return "EN FILE — pas encore remise à un relais";
    case "remise":
      return `REMISE AU RELAIS ${ago(r.delivered_at ?? now, now)}, pas encore prise en charge${
        s?.state !== "en_cours" ? "" : stuckInTurn(r) ? ` : ${IN_TURN}` : " : la session travaille, elle la lira à la fin du tour"
      }`;
    case "cours": return `EN COURS depuis ${span(r.taken_at ?? now, now)}`;
    case "fond": return `EN PAUSE — travail d'arrière-plan : ${background(s?.bg_summary)}`;
    case "decision": return `DÉCISION ATTENDUE — ${t.pending.length} demande${t.pending.length > 1 ? "s" : ""} d'autorisation en attente`;
    case "close": return "CLOSE — le tour qui a pris la consigne est terminé";
    case "interrompue": return "INTERROMPUE — le tour a été interrompu avant sa fin";
    case "erreur": return "ERREUR — le tour a échoué";
    case "fermee": return r.taken_at === null ? "SESSION FERMÉE avant d'avoir lu la consigne" : "SESSION FERMÉE avant la fin du tour";
    case "perdue":
      return `PROBABLEMENT PERDUE — remise au relais ${ago(r.delivered_at ?? now, now)}, jamais prise en charge${
        stuckInTurn(r) ? ` : ${IN_TURN}` : " (session lancée sans le canal ?)"
      }`;
    case "expiree": return "EXPIRÉE — jamais remise à un relais en 15 minutes";
    // Le motif est celui que le Worker a écrit au refus (aujourd'hui un seul : bypassPermissions).
    case "refusee": return `REFUSÉE — ${inline(r.outcome_text ?? "") || REFUSED_BYPASS} : la consigne n'a pas été prise en charge`;
    case "muet":
      return `RELAIS MUET — session EN COURS, mais son relais se tait depuis ${span(r.relay_seen ?? now, now)} : session probablement fermée ou machine en veille`;
  }
}

/** La demande d'autorisation en entier : on ne tranche pas sur un extrait. */
export function describeRequest(p: PendingRow, now: number): string {
  return [
    `⏳ autorisation [${p.request_id}] ${inline(p.tool_name)} (${ago(p.created_at, now)})`,
    "  description :",
    quote(p.description.trim()),
    "  arguments :",
    quote(p.input_preview.trim()),
  ].join("\n");
}

/** Le texte de l'issue, identique dans les deux transports. */
export function render(t: Tracked, now: number, tz: string): string {
  const { row: r, session: s } = t;
  const sid = r.taken_session ?? r.session_id;
  const lines = [
    // L'arrêt d'urgence se lit avant tout le reste : tant qu'il dure, rien n'est remis aux relais.
    ...(r.pause_at !== null && !isSettled(t.phase) ? [pauseLine({ at: r.pause_at, reason: r.pause_reason }, tz)] : []),
    `Consigne n° ${r.id}${r.mission_id !== null ? ` (mission n° ${r.mission_id})` : ""} — projet ${s?.project ?? r.project} — session ${sid ? sid.slice(0, 8) : "non ciblée"}`,
    `Issue : ${label(t, now)}`,
  ];
  // Les preuves ne valent que pour un tour clos : ce sont les faits relevés à sa fin.
  const ev = t.phase === "close" ? viewFor(parseEvidence(r.evidence), asLevel(r.evidence_level)) : null;
  lines.push(...unbacked(ev, r.outcome_text));
  const times = [`envoyée ${fmtDate(r.created_at, tz)}`];
  if (r.delivered_at !== null) times.push(`remise au relais ${fmtDate(r.delivered_at, tz)}`);
  if (r.taken_at !== null) times.push(`prise en charge ${fmtDate(r.taken_at, tz)}`);
  if (r.closed_at !== null) times.push(`close ${fmtDate(r.closed_at, tz)}`);
  if (r.taken_at !== null) times.push(`durée ${span(r.taken_at, r.closed_at ?? now)}${r.closed_at === null ? " à ce stade" : ""}`);
  lines.push(`Heures : ${times.join(" · ")}`);
  // L'état est celui de la session à l'instant de la lecture, pas celui de la clôture : c'est ainsi que le repos confirmé apparaît.
  lines.push(`État actuel de la session : ${s ? describeState(s, now) : "inconnu (aucune session connue pour cette consigne)"}`);
  if (t.phase === "close") {
    lines.push(`Marqueur RAPPORT FINAL : ${r.outcome_final ? "présent" : "ABSENT (message de fin de tour sans marqueur)"}`);
    if (s && s.state !== "repos") lines.push("⚠ repos non confirmé : la session peut encore travailler ou attendre une saisie");
    if ((r.outcome_crons ?? 0) > 0) lines.push(`⚠ ${r.outcome_crons} tâche(s) planifiée(s) dans la session à la clôture`);
  }
  if (r.other_prompts > 0) lines.push(`⚠ ${r.other_prompts} autre(s) prompt(s) tapé(s) au terminal pendant le tour`);
  for (const p of t.pending) lines.push(describeRequest(p, now));
  if (t.phase === "decision") lines.push("Répondre avec answer_permission et l'identifiant entre crochets, sur décision explicite de l'utilisateur.");
  if (t.phase === "close") {
    lines.push(...facts(ev, asLevel(r.evidence_level)));
    lines.push("───── message de fin de tour");
    lines.push(r.outcome_text?.trim() ? quote(r.outcome_text) : "(message de fin de tour vide)");
    lines.push(...details(ev, r.id));
  } else if (t.phase === "erreur" && r.outcome_text?.trim()) {
    lines.push("───── erreur rapportée");
    lines.push(quote(r.outcome_text));
  } else if (t.phase === "refusee") {
    // Le Worker refuse de la suivre ; il n'arrête pas un tour sur la machine. Seul le plugin le fait.
    lines.push("⚠ un plugin à jour bloque ce prompt dans le terminal ; un plugin plus ancien l'a laissé partir, et le Worker ne suit pas ce tour : vérifier dans le terminal. La renvoyer une fois la session sortie de bypassPermissions.");
  }
  return lines.join("\n");
}

const iso = (ms: number) => new Date(ms).toISOString();

/** Clé de la question posée pour une demande d'autorisation : unique sur toute la vie de la tâche. */
export const permissionKey = (p: { id: number }) => `perm-${p.id}`;
export const PERMISSION_KEY = /^perm-(\d{1,15})$/;

const CANCELLED = "Suivi arrêté par tasks/cancel. La session Claude Code n'est PAS arrêtée : la consigne suit son cours, et status ou wait_for_instruction la montrent toujours.";

/**
 * La tâche telle que tasks/get la rend. `canAsk` : la requête déclare l'elicitation par formulaire ;
 * sinon une décision attendue reste « working », et son message d'état dit comment répondre.
 */
export function taskView(t: Tracked, now: number, tz: string, canAsk: boolean) {
  const { row: r } = t;
  const cancelled = r.track_cancelled_at !== null;
  const asks = !cancelled && t.phase === "decision" && canAsk;
  const status = cancelled ? "cancelled" : t.phase === "close" ? "completed" : isFailure(t.phase) ? "failed" : asks ? "input_required" : "working";
  const head = `Consigne n° ${r.id} : ${label(t, now)}`;
  const base = {
    taskId: r.task_id ?? "",
    status,
    statusMessage: cancelled
      ? `${CANCELLED} Dernier état vu : ${label(t, now)}`
      : t.phase === "decision" && !asks
        ? `${head}. Répondre avec answer_permission : ${t.pending.map((p) => `[${p.request_id}] ${inline(p.tool_name)}`).join(", ")}`
        : head,
    createdAt: iso(r.created_at),
    lastUpdatedAt: iso(Math.max(r.created_at, r.delivered_at ?? 0, r.taken_at ?? 0, r.closed_at ?? 0, r.track_cancelled_at ?? 0, ...t.pending.map((p) => p.created_at))),
    ttlMs: FOLLOW_TTL_MS,
    pollIntervalMs: FOLLOW_POLL_MS,
  };
  if (status === "completed") return { ...base, result: { content: [{ type: "text", text: render(t, now, tz) }], isError: false } };
  // L'extension réserve « failed » aux erreurs JSON-RPC : l'issue d'échec y est portée comme une erreur interne.
  if (status === "failed") return { ...base, error: { code: -32603, message: render(t, now, tz) } };
  if (status === "input_required") {
    return {
      ...base,
      inputRequests: Object.fromEntries(
        t.pending.map((p) => [
          permissionKey(p),
          {
            method: "elicitation/create",
            params: {
              mode: "form",
              message: [
                `Consigne n° ${r.id} : la session ${(t.session?.session_id ?? "").slice(0, 8)} demande une autorisation [${p.request_id}].`,
                `Outil : ${inline(p.tool_name)}`,
                "Description :",
                quote(p.description.trim()),
                "Arguments :",
                quote(p.input_preview.trim()),
                "« Autoriser » laisse cet appel d'outil s'exécuter sur la machine de l'utilisateur.",
              ].join("\n"),
              requestedSchema: {
                type: "object",
                properties: {
                  decision: {
                    type: "string",
                    title: "Décision",
                    oneOf: [{ const: "allow", title: "Autoriser" }, { const: "deny", title: "Refuser" }],
                  },
                },
                required: ["decision"],
              },
            },
          },
        ]),
      ),
    };
  }
  return base;
}

export const CANCEL_NOTE = CANCELLED;
