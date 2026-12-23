// Essai de l'extension MCP Tasks (io.modelcontextprotocol/tasks, révision 2026-07-28 du protocole) :
// un outil de diagnostic, task_probe, et les trois méthodes tasks/get, tasks/update, tasks/cancel.
// Format des messages : https://modelcontextprotocol.github.io/ext-tasks/specification/2026-07-28/tasks.html
// Aucun état en mémoire : une tâche est une ligne de mcp_tasks, relue à chaque requête.
import { MissingRequiredClientCapabilityError, ProtocolError, ProtocolErrorCode, type McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { answerPermission, type Env } from "./hooks.ts";
import { HELD_ANSWER } from "./control.ts";
import { CANCEL_NOTE, FOLLOW_PREFIX, FOLLOW_TTL_MS, PERMISSION_KEY, isSettled, taskView, track } from "./outcome.ts";

export const TASKS_EXTENSION = "io.modelcontextprotocol/tasks";
/** Durée de vie d'une tâche, choisie par le serveur. Passé ce délai elle est inconnue. */
export const TASK_TTL_MS = 10 * 60 * 1000;
/** Intervalle de sondage proposé au client. */
export const TASK_POLL_MS = 5000;
export const MAX_PROBE_SECONDS = 300;
/** Clé de l'unique question d'une tâche. Jamais réutilisée : une tâche pose au plus une question. */
export const ASK_KEY = "confirm";

interface TaskRow {
  task_id: string; created_at: number; updated_at: number; due_at: number; expires_at: number; seconds: number;
  ask: number; note: string | null; answer: string | null; answered_at: number | null; completed_at: number | null; cancelled_at: number | null;
}

export type Caps = Record<string, unknown> | undefined;
export interface Ctx { mcpReq: { envelope?: { [key: string]: unknown }; inputResponses?: Record<string, unknown> } }

const PROTOCOL_KEY = "io.modelcontextprotocol/protocolVersion";
const CAPS_KEY = "io.modelcontextprotocol/clientCapabilities";

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/** Capacités déclarées par CETTE requête (enveloppe `_meta` de la révision 2026-07-28). Une requête 2025 n'en porte pas. */
export function declared(ctx: Ctx): { protocol: string | null; caps: Caps } {
  const env = ctx.mcpReq.envelope;
  const caps = env?.[CAPS_KEY];
  const protocol = env?.[PROTOCOL_KEY];
  return { protocol: typeof protocol === "string" ? protocol : null, caps: isObject(caps) ? caps : undefined };
}

export const declaresTasks = (caps: Caps) => isObject(caps?.extensions) && isObject(caps.extensions[TASKS_EXTENSION]);

/** Une question par formulaire n'est posée qu'à un client qui déclare l'elicitation (`{}` vaut « form »). */
export function declaresFormElicitation(caps: Caps) {
  const e = caps?.elicitation;
  if (!isObject(e)) return false;
  return isObject(e.form) || !isObject(e.url);
}

function requireTasks(ctx: Ctx) {
  if (!declaresTasks(declared(ctx).caps)) {
    throw new MissingRequiredClientCapabilityError({ requiredCapabilities: { extensions: { [TASKS_EXTENSION]: {} } } }, "Missing required client capability");
  }
}

const iso = (ms: number) => new Date(ms).toISOString();
const secs = (ms: number) => (ms / 1000).toFixed(1).replace(".", ",");

const QUESTION = "task_probe : confirmer la fin de la tâche d'essai ?";

function status(t: TaskRow): "working" | "input_required" | "completed" | "cancelled" {
  if (t.cancelled_at !== null) return "cancelled";
  if (t.completed_at !== null) return "completed";
  if (t.ask && t.answered_at === null) return "input_required";
  return "working";
}

function statusMessage(t: TaskRow): string {
  switch (status(t)) {
    case "cancelled": return "Tâche d'essai annulée.";
    case "completed": return "Tâche d'essai terminée.";
    case "input_required": return "En attente de la réponse à la question oui/non.";
    default: return `En cours : échéance ${iso(t.due_at)}.`;
  }
}

/** Les champs communs à toute vue d'une tâche. */
function base(t: TaskRow) {
  return {
    taskId: t.task_id,
    status: status(t),
    statusMessage: statusMessage(t),
    createdAt: iso(t.created_at),
    lastUpdatedAt: iso(t.updated_at),
    ttlMs: t.expires_at - t.created_at,
    pollIntervalMs: TASK_POLL_MS,
  };
}

function resultText(t: TaskRow): string {
  const done = t.completed_at ?? t.updated_at;
  let out = `task_probe terminé. Durée demandée : ${t.seconds} s. Durée réelle, de la création à la première requête qui a constaté la fin : ${secs(done - t.created_at)} s.`;
  if (t.ask) out += ` Réponse à la question : ${t.answer ?? "aucune"} (reçue ${secs((t.answered_at ?? done) - t.created_at)} s après la création).`;
  if (t.note) out += ` ${t.note}`;
  return out;
}

/** La vue détaillée, telle que tasks/get la renvoie pour le statut courant. */
function detailed(t: TaskRow) {
  const s = status(t);
  if (s === "input_required") {
    return {
      ...base(t),
      inputRequests: {
        [ASK_KEY]: {
          method: "elicitation/create",
          params: {
            mode: "form",
            message: QUESTION,
            requestedSchema: {
              type: "object",
              properties: { [ASK_KEY]: { type: "boolean", title: "Confirmer", description: "true : oui ; false : non." } },
              required: [ASK_KEY],
            },
          },
        },
      },
    };
  }
  if (s === "completed") return { ...base(t), result: { content: [{ type: "text", text: resultText(t) }], isError: false } };
  return base(t);
}

const notFound = () => new ProtocolError(ProtocolErrorCode.InvalidParams, "Failed to retrieve task: Task not found");

/** Lit une tâche encore en vie. Une tâche expirée est inconnue, comme une tâche purgée. */
async function load(env: Env, taskId: string, now: number): Promise<TaskRow> {
  const t = await env.DB.prepare(`SELECT * FROM mcp_tasks WHERE task_id = ?1 AND expires_at > ?2`).bind(taskId, now).first<TaskRow>();
  if (!t) throw notFound();
  return t;
}

/**
 * Date la fin si l'échéance est passée (et la réponse reçue, quand une question est posée).
 * Une seule instruction conditionnelle : deux requêtes concurrentes ne datent pas deux fois.
 */
async function settle(env: Env, t: TaskRow, now: number): Promise<TaskRow> {
  if (status(t) !== "working" || now < t.due_at) return t;
  const row = await env.DB
    .prepare(`UPDATE mcp_tasks SET completed_at = ?2, updated_at = ?2 WHERE task_id = ?1 AND completed_at IS NULL AND cancelled_at IS NULL RETURNING *`)
    .bind(t.task_id, now)
    .first<TaskRow>();
  return row ?? (await load(env, t.task_id, now));
}

/** Ce que la réponse à la question devient dans le résultat. `null` : réponse inexploitable, la question reste posée. */
function readAnswer(v: unknown): string | null {
  if (!isObject(v)) return null;
  if (v.action === "decline") return "question déclinée";
  if (v.action === "cancel") return "question abandonnée";
  if (v.action !== "accept" || !isObject(v.content) || typeof v.content[ASK_KEY] !== "boolean") return null;
  return v.content[ASK_KEY] ? "oui" : "non";
}

const taskIdParams = z.object({ taskId: z.string().min(1).max(200) });

/** Ajoute à un résultat ce que le mode test demande (compteur de requêtes D1). Identité en production. */
export type Stamp = <T extends object>(result: T) => T;
const NOTE_META = "passe-plat/note";
/** Au plus quatre réponses d'autorisation par tasks/update : le nombre de requêtes D1 reste borné. */
const MAX_ANSWERS = 4;

/** Écrit une ligne de journal au nom de l'appelant de la requête. */
export type Log = (ctx: unknown, now: number, e: { action: string; project?: string | null; session?: string | null; detail?: string | null }) => Promise<unknown>;

export function registerTaskProbe(mcp: McpServer, env: Env, stamp: Stamp = (r) => r, log: Log = async () => {}) {
  const server = mcp.server;
  const tz = env.TZ_DISPLAY || "Europe/Paris";

  mcp.registerTool(
    "task_probe",
    {
      description:
        "Diagnostic tool for the MCP Tasks extension (io.modelcontextprotocol/tasks, protocol revision 2026-07-28). It does nothing but wait: when the calling request declares the extension, the call returns a task at once, tasks/get reports it working until `seconds` have passed, then completed with the real duration. With `ask`, the task first requires an answer to a yes/no question (elicitation), given through tasks/update. When the request does not declare the extension, it answers at once with an ordinary result that says so and lists what the request did declare. It touches no Claude Code session.",
      inputSchema: z.object({
        seconds: z.number().int().min(0).max(MAX_PROBE_SECONDS).default(10).describe("How long the task stays working, in seconds."),
        ask: z.boolean().default(false).describe("true: the task first asks a yes/no question and only finishes after the answer."),
      }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    async ({ seconds, ask }, ctx) => {
      const { protocol, caps } = declared(ctx as Ctx);
      if (!declaresTasks(caps)) {
        return {
          content: [{
            type: "text" as const,
            text:
              `task_probe : réponse immédiate ordinaire, aucune tâche créée. La requête ne déclare pas l'extension ${TASKS_EXTENSION} ` +
              `(attendu : params._meta["${CAPS_KEY}"].extensions["${TASKS_EXTENSION}"] = {}). ` +
              `Révision du protocole portée par la requête : ${protocol ?? "aucune (requête sans enveloppe, ère 2025)"}. ` +
              `Capacités déclarées par la requête : ${caps ? JSON.stringify(caps) : "aucune"}. Demandé : seconds=${seconds}, ask=${ask}.`,
          }],
        };
      }
      const now = Date.now();
      const asks = ask && declaresFormElicitation(caps);
      const t: TaskRow = {
        task_id: crypto.randomUUID(), created_at: now, updated_at: now, due_at: now + seconds * 1000, expires_at: now + TASK_TTL_MS,
        seconds, ask: asks ? 1 : 0,
        note: ask && !asks ? "Question demandée mais non posée : la requête ne déclare pas l'elicitation par formulaire." : null,
        answer: null, answered_at: null, completed_at: null, cancelled_at: null,
      };
      // La tâche est écrite avant d'être annoncée : tasks/get sur cet identifiant répond dès le retour de l'appel.
      await env.DB
        .prepare(`INSERT INTO mcp_tasks (task_id, created_at, updated_at, due_at, expires_at, seconds, ask, note) VALUES (?1, ?2, ?2, ?3, ?4, ?5, ?6, ?7)`)
        .bind(t.task_id, now, t.due_at, t.expires_at, seconds, t.ask, t.note)
        .run();
      // Le SDK laisse passer tel quel un resultType fourni par le gestionnaire de tools/call.
      return { resultType: "task", ...base(t) } as never;
    },
  );

  server.setRequestHandler("tasks/get", { params: taskIdParams }, async ({ taskId }, ctx) => {
    requireTasks(ctx as Ctx);
    const now = Date.now();
    if (taskId.startsWith(FOLLOW_PREFIX)) {
      // Suivi d'une consigne : l'état se calcule depuis la base (une requête D1), rien n'est gardé en mémoire.
      const t = await track(env, { taskId }, now);
      if (!t) throw notFound();
      return stamp(taskView(t, now, tz, declaresFormElicitation(declared(ctx as Ctx).caps)));
    }
    return stamp(detailed(await settle(env, await load(env, taskId, now), now)));
  });

  server.setRequestHandler(
    "tasks/update",
    { params: z.object({ taskId: z.string().min(1).max(200), inputResponses: z.record(z.string(), z.unknown()).optional() }) },
    async ({ taskId, inputResponses: inParams }, ctx) => {
      requireTasks(ctx as Ctx);
      // Le SDK retire `inputResponses` des paramètres (mécanisme commun aux requêtes à plusieurs allers-retours)
      // et le range dans le contexte ; une entrée qui n'a pas la forme d'une réponse n'y figure pas.
      const inputResponses = (ctx as Ctx).mcpReq.inputResponses ?? inParams;
      if (!inputResponses) throw new ProtocolError(ProtocolErrorCode.InvalidParams, "Invalid params for tasks/update: inputResponses is required");
      const now = Date.now();
      if (taskId.startsWith(FOLLOW_PREFIX)) {
        const t = await track(env, { taskId }, now);
        if (!t) throw notFound();
        // Une réponse par demande d'autorisation, par le même code que answer_permission : la première l'emporte.
        const notes: string[] = [];
        let answered = 0;
        // Les décisions données mais écartées avant toute lecture de la demande : une seule ligne de journal pour toutes.
        const dropped: string[] = [];
        const drop = (key: string, decision: string, why: string, note: string) => {
          dropped.push(`${key} ${decision} (${why})`);
          notes.push(note);
        };
        for (const [key, value] of Object.entries(inputResponses)) {
          const m = PERMISSION_KEY.exec(key);
          const decision = isObject(value) && value.action === "accept" && isObject(value.content) ? value.content.decision : undefined;
          if (!m) notes.push(`${key} : clé inconnue, ignorée`);
          else if (decision !== "allow" && decision !== "deny") notes.push(`${key} : aucune décision (question déclinée ou réponse inexploitable), la demande attend toujours`);
          else if (t.row.track_cancelled_at !== null) drop(key, decision, "suivi arrêté", `${key} : suivi arrêté, réponse ignorée`);
          else if (!t.session) drop(key, decision, "session inconnue", `${key} : session inconnue, réponse ignorée`);
          else if (answered >= MAX_ANSWERS) drop(key, decision, "au-delà du nombre de réponses par requête", `${key} : non traitée (au plus ${MAX_ANSWERS} réponses par requête), à renvoyer`);
          else {
            answered++;
            const row = await answerPermission(env, { rowId: Number(m[1]), sessionId: t.session.session_id, project: t.session.project }, decision, now);
            if (row) await log(ctx, now, { action: "autorisation répondue", project: row.project.toLowerCase(), session: row.session_id, detail: `[${row.request_id}] ${decision}, par la question d'une tâche` });
            // Un refus compte autant : la réponse est arrivée après une autre, après l'expiration ou après la fin du tour.
            else await log(ctx, now, { action: "réponse d'autorisation refusée", project: t.session.project.toLowerCase(), session: t.session.session_id, detail: `${key} ${decision} : aucune demande en attente (déjà traitée, expirée, ou tour terminé), par la question d'une tâche` });
            notes.push(
              row
                ? `${key} : réponse « ${decision === "allow" ? "autoriser" : "refuser"} » enregistrée pour ${row.tool_name} [${row.request_id}]${t.row.pause_at !== null ? `. ${HELD_ANSWER}` : ""}`
                : `${key} : sans effet, cette demande est déjà traitée, expirée, ou le tour est terminé`,
            );
          }
        }
        if (dropped.length) {
          await log(ctx, now, {
            action: "réponse d'autorisation refusée", project: (t.session?.project ?? t.row.project).toLowerCase(), session: t.session?.session_id ?? null,
            detail: `${dropped.length} réponse(s) écartée(s), par la question d'une tâche : ${dropped.slice(0, 8).join(", ")}${dropped.length > 8 ? ", …" : ""}`,
          });
        }
        return stamp({ _meta: { [NOTE_META]: notes.join(" ; ") } });
      }
      const t = await load(env, taskId, now);
      // Clé jamais émise, réponse déjà reçue ou inexploitable : ignorée, l'accusé reste le même.
      const answer = status(t) === "input_required" ? readAnswer(inputResponses[ASK_KEY]) : null;
      if (answer !== null) {
        await env.DB
          .prepare(`UPDATE mcp_tasks SET answer = ?2, answered_at = ?3, updated_at = ?3 WHERE task_id = ?1 AND answered_at IS NULL AND cancelled_at IS NULL`)
          .bind(taskId, answer, now)
          .run();
      }
      return stamp({});
    },
  );

  server.setRequestHandler("tasks/cancel", { params: taskIdParams }, async ({ taskId }, ctx) => {
    requireTasks(ctx as Ctx);
    const now = Date.now();
    if (taskId.startsWith(FOLLOW_PREFIX)) {
      // Arrête le suivi, jamais la session : une consigne déjà close garde son issue.
      const row = await env.DB
        .prepare(`UPDATE instructions SET track_cancelled_at = ?2 WHERE task_id = ?1 AND created_at > ?3 AND closed_at IS NULL AND track_cancelled_at IS NULL RETURNING id`)
        .bind(taskId, now, now - FOLLOW_TTL_MS)
        .first<{ id: number }>();
      if (row) return stamp({ _meta: { [NOTE_META]: CANCEL_NOTE } });
      const t = await track(env, { taskId }, now);
      if (!t) throw notFound();
      return stamp({
        _meta: { [NOTE_META]: t.row.track_cancelled_at !== null ? CANCEL_NOTE : isSettled(t.phase) ? "Sans effet : la consigne a déjà son issue." : CANCEL_NOTE },
      });
    }
    await load(env, taskId, now);
    // Sans effet sur une tâche déjà terminée ou déjà annulée.
    await env.DB
      .prepare(`UPDATE mcp_tasks SET cancelled_at = ?2, updated_at = ?2 WHERE task_id = ?1 AND completed_at IS NULL AND cancelled_at IS NULL`)
      .bind(taskId, now)
      .run();
    return stamp({});
  });

  server.registerCapabilities({ extensions: { [TASKS_EXTENSION]: {} } });
}
