// Aides de lecture et de mise en forme partagées par les outils MCP et par l'issue des consignes.
import { INSTRUCTION_TTL_MS, projectKey, taggedInstructions, technicalPrompt, type Env } from "./hooks.ts";

export const DAY = 24 * 60 * 60 * 1000;
export const MAX_INSTRUCTION_CHARS = 8000;
// Une session à l'arrêt lit une consigne en quelques secondes. Passé ce délai sans prise en charge, elle ne l'a pas reçue.
export const TAKE_GRACE_MS = 90 * 1000;
// Le relais relève toutes les 10 s : deux minutes de silence, il ne tourne plus (ou la machine dort).
export const RELAY_MUTE_MS = 2 * 60 * 1000;

export interface SessionRow {
  session_id: string; project: string; state: string; prompt_at: number | null; prompt_text: string | null;
  stopped_at: number | null; bg_summary: string | null; bg_known: number; crons: number;
  permission_at: number | null; error_text: string | null; updated_at: number; permission_mode: string | null;
}

export const text = (t: string) => ({ content: [{ type: "text" as const, text: t }] });

export function fmtDate(ms: number, tz: string) {
  return new Intl.DateTimeFormat("fr-FR", { dateStyle: "short", timeStyle: "short", timeZone: tz }).format(new Date(ms));
}

export function span(ms: number, now: number) {
  const s = Math.max(0, Math.round((now - ms) / 1000));
  if (s < 60) return `${s} s`;
  // Arrondi en minutes d'abord, découpage ensuite : jamais « 60 min » ni « 8 h 60 min ».
  const m = Math.round(s / 60);
  if (m < 60) return `${m} min`;
  if (m < 1440) return `${Math.floor(m / 60)} h ${m % 60} min`;
  return `${Math.floor(m / 1440)} j`;
}
export const ago = (ms: number, now: number) => `il y a ${span(ms, now)}`;

/**
 * Un contenu reçu, ramené sur une ligne : il se lit dans une ligne d'état sans pouvoir en commencer une autre.
 * Tous les sauts de ligne comptent, y compris ceux d'Unicode (U+0085, U+2028, U+2029), que `\s` couvre.
 */
export const inline = (v: string) => v.replace(/[\s\u0085]+/g, " ").trim();

/**
 * Ce qui finit une ligne dans un contenu reçu : la seule expression de découpe du Worker. Tabulation verticale
 * et saut de page compris : un affichage ou un lecteur peut les prendre pour un saut de ligne.
 */
export const LINE_BREAK = /\r\n?|[\n\v\f\u0085\u2028\u2029]/;
/**
 * Préfixe de tout contenu reçu (message de fin de tour, rapport, description, arguments, diff) : chaque ligne
 * porte « │ », aucune ne peut imiter une ligne d'état. `indent` : le retrait des lignes, dans status.
 */
export const quote = (content: string, indent = "") => content.split(LINE_BREAK).map((l) => `${indent}│ ${l}`).join("\n");

/**
 * Un texte venu d'ailleurs, mis dans une ligne du journal : sur une ligne, et sans le séparateur de champs,
 * pour qu'il ne puisse ni commencer une ligne ni imiter un champ.
 */
export const field = (v: string, max = 300) => inline(v).replace(/[·•∙‧⋅・]/g, "-").slice(0, max);
/**
 * Un texte venu de la session, cité dans une ligne d'état : entre guillemets, sans séparateur de champ ni tiret
 * d'état, et sans guillemet qui fermerait la citation. Ce qu'il dit reste entre « », à sa place de donnée.
 */
export const cited = (v: string, max = 300) => `« ${field(v, max).replace(/[—–―]/g, "-").replace(/[«»]/g, "'")} »`;

/** Le résumé des tâches de fond, écrit par la session : cité, jamais mêlé au libellé d'état. */
export const background = (summary: string | null | undefined) => (summary ? cited(summary, 1000) : "non précisé");

/** État lisible. Ne dit « TERMINÉ » que pour `repos` (confirmé par idle_prompt). */
export function describeState(s: SessionRow, now: number): string {
  switch (s.state) {
    case "en_cours":
      return "EN COURS";
    case "fond":
      return `EN PAUSE — travail d'arrière-plan : ${background(s.bg_summary)}`;
    case "arret":
      return s.stopped_at !== null && now - s.stopped_at < 2 * 60 * 1000
        ? "ARRÊT RÉCENT non confirmé (le tour s'est arrêté il y a moins de 2 min ; attendre la confirmation de repos)"
        : s.bg_known
          ? "ARRÊT NON CONFIRMÉ (tour arrêté, mais aucune confirmation de repos reçue : session peut-être encore active ou en attente de saisie)"
          : "ARRÊT NON CONFIRMÉ (registre des tâches d'arrière-plan indisponible : impossible d'affirmer que tout est fini)";
    case "repos":
      return "TERMINÉ (repos confirmé)";
    case "interrompu":
      return "INTERROMPU";
    case "erreur":
      return `ERREUR${s.error_text ? ` : ${cited(s.error_text)}` : ""}`;
    case "fermee":
      return "FERMÉE";
    default:
      return `ÉTAT INCONNU (${s.state})`;
  }
}

/**
 * Une consigne que le relais a confirmé avoir reçue alors que sa session était en plein tour, et qu'aucun prompt
 * n'a prise en charge. Observé avec Claude Code le 22 décembre 2026 : la notification de canal reçue pendant un
 * tour est montrée au modèle comme un message externe, sans ouvrir de prompt ; elle n'est pas exécutée, et rien
 * ne la représentera. Les deux libellés d'avant (« lue à la fin du tour », « session lancée sans le canal ? »)
 * seraient faux dans ce cas, et dans ce cas seulement.
 */
export const IN_TURN = "remise en plein tour, où Claude Code la présente comme un message externe sans l'exécuter (comportement observé) ; la renvoyer une fois le tour clos";
/** Le cas ci-dessus : servie pendant un tour, confirmée par le relais, jamais prise en charge. */
export const stuckInTurn = (i: { served_in_turn: number | null; acked_at: number | null; taken_at: number | null }) =>
  i.served_in_turn === 1 && i.acked_at !== null && i.taken_at === null;

/**
 * Sort d'une consigne remise au relais mais que la session n'a pas prise en charge (aucun prompt n'a porté sa balise).
 * Une session qui travaille la lira à la fin du tour ; une session à l'arrêt la lit aussitôt, ou ne la recevra jamais.
 */
export function describeUntaken(s: SessionRow, deliveredAt: number, now: number, inTurn = false): string {
  if (s.state === "en_cours") return inTurn ? IN_TURN : "en file, lue à la fin du tour";
  if (s.state === "fermee") return "session fermée avant de l'avoir lue";
  const stoppedAt = (s.state === "arret" || s.state === "repos" || s.state === "fond") && s.stopped_at !== null ? s.stopped_at : s.updated_at;
  return now - Math.max(deliveredAt, stoppedAt) > TAKE_GRACE_MS
    ? inTurn ? `probablement perdue : ${IN_TURN}` : "probablement perdue (session lancée sans le canal ?)"
    : "pas encore prise en charge";
}

/**
 * Origine de la dernière demande. « consigne distante » n'est affirmé que pour une consigne remise à cette session
 * et datée par ce prompt ; une balise seule ne prouve rien.
 */
export function describeOrigin(promptText: string, taken: number[]): string {
  // Une consigne réellement prise en charge passe avant tout.
  if (taken.length) return `consigne${taken.length > 1 ? "s" : ""} distante${taken.length > 1 ? "s" : ""} n° ${taken.join(", ")}`;
  // Ne se voit que si la session n'avait aucune demande connue : un prompt technique ne remplace pas la dernière.
  // Avant la balise non vérifiée : un retour de sous-agent qui cite une balise reste un retour de sous-agent.
  const technical = technicalPrompt(promptText);
  if (technical) return technical;
  const tagged = taggedInstructions(promptText);
  if (tagged.length) return `balise de consigne n° ${tagged.join(", ")} non vérifiée`;
  return "prompt tapé";
}

export interface PendingRow { id: number; request_id: string; tool_name: string; description: string; input_preview: string; created_at: number }

export const oneLine = (v: string, max: number) => v.replace(/\s+/g, " ").trim().slice(0, max);

/** Demandes d'autorisation sans réponse et encore valables pour une session (ou, à défaut d'id, pour son projet). */
export async function pendingFor(env: Env, s: { project: string; session_id: string }, now: number) {
  const r = await env.DB
    .prepare(
      `SELECT id, request_id, tool_name, description, input_preview, created_at FROM permission_requests
       WHERE behavior IS NULL AND created_at > ?3 AND (session_id = ?2 OR (session_id IS NULL AND project = ?1))
       ORDER BY id`,
    )
    .bind(projectKey(s.project), s.session_id, now - INSTRUCTION_TTL_MS)
    .all();
  return r.results as unknown as PendingRow[];
}

