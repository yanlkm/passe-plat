// Les preuves : des faits relevés par la machine à la fin du tour (git, journal des commandes), pas écrits par le modèle.
// Le hook les joint au Stop qui clôt le tour ; le Worker en vérifie la forme, les range avec l'issue et les rend.
import { LINE_BREAK, cited, inline, quote, span } from "./format.ts";

export const LEVELS = ["light", "normal", "strict"] as const;
export type Level = (typeof LEVELS)[number];
export const asLevel = (v: unknown): Level => (LEVELS as readonly unknown[]).includes(v) ? (v as Level) : "light";

/** Plafonds côté Worker : le plugin coupe déjà, ceci borne ce qu'un autre émetteur pourrait envoyer. */
const MAX_DIFF_CHARS = 160_000;
const MAX_FILES = 1000;
const MAX_COMMANDS = 300;
/** Une valeur D1 tient dans 2 Mo : au-delà de cette taille, le détail est écarté et l'issue le dit. */
const MAX_STORED_BYTES = 1_000_000;
const MAX_COMMAND_CHARS = 4000;
/** Au-delà, le diff ne tient pas dans l'issue : elle donne la liste des fichiers, et l'outil evidence lit un fichier. */
export const INLINE_DIFF_CHARS = 20_000;

interface FileFact { path: string; added?: number; deleted?: number; binary?: true; secret?: true; test?: true }
interface CommandFact { command: string; exit: number | null; interrupted?: true }
export interface Evidence {
  v: 1; instructions: number[]; requested: Level; ceiling: Level; applied: Level;
  git: "ok" | "no-git" | "not-a-repo" | "error"; git_note?: string; branch?: string;
  head_before: string | null; head_after: string | null; commits: number;
  files_changed: number; insertions: number; deletions: number; turn_ms: number | null;
  commands: number; commands_failed: number; checks_run: boolean; timed_out?: true;
  /** Point de départ resté celui de l'injection : ce qui a changé entre l'injection et le début du tour est compris. */
  baseline?: "injection";
  /** Détail écarté par le Worker : relevé trop volumineux, ou relevé pour une autre consigne du même tour. */
  dropped?: "size" | "level";
  withheld?: { secret: number; binary: number; tests: number };
  files?: FileFact[]; diff?: string; diff_chars?: number; diff_cut?: number; command_list?: CommandFact[];
}

const int = (v: unknown, max = 1e9) => (typeof v === "number" && Number.isFinite(v) ? Math.max(0, Math.min(max, Math.trunc(v))) : 0);
const sha = (v: unknown) => (typeof v === "string" && /^[0-9a-f]{7,64}$/.test(v) ? v : null);
const obj = (v: unknown): Record<string, unknown> | null => (v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null);

/**
 * Ce que le hook a envoyé, ramené à la forme connue : tout champ inconnu ou mal typé tombe. Rien n'est cru sur
 * parole au-delà de sa forme. Un niveau appliqué « light » ne garde ni nom de fichier ni commande, quoi qu'il arrive.
 * Rend le JSON à ranger, ou null si ce n'est pas un relevé de preuves.
 */
export function cleanEvidence(raw: unknown): string | null {
  const e = obj(raw);
  if (!e || e.v !== 1) return null;
  const git = e.git === "ok" || e.git === "no-git" || e.git === "not-a-repo" || e.git === "error" ? e.git : "error";
  const out: Evidence = {
    v: 1,
    instructions: Array.isArray(e.instructions) ? e.instructions.filter((n): n is number => Number.isInteger(n) && n > 0).slice(0, 50) : [],
    requested: asLevel(e.requested), ceiling: asLevel(e.ceiling), applied: asLevel(e.applied),
    git,
    head_before: sha(e.head_before), head_after: sha(e.head_after), commits: int(e.commits),
    files_changed: int(e.files_changed), insertions: int(e.insertions), deletions: int(e.deletions),
    turn_ms: typeof e.turn_ms === "number" && Number.isFinite(e.turn_ms) ? int(e.turn_ms) : null,
    commands: int(e.commands), commands_failed: int(e.commands_failed), checks_run: e.checks_run === true,
  };
  if (typeof e.git_note === "string" && e.git_note.trim()) out.git_note = inline(e.git_note).slice(0, 200);
  if (typeof e.branch === "string" && e.branch.trim()) out.branch = inline(e.branch).slice(0, 200);
  if (e.timed_out === true) out.timed_out = true;
  if (e.baseline === "injection") out.baseline = "injection";
  // Le niveau appliqué ne dépasse jamais ce que la machine a plafonné, ni ce qui a été demandé.
  if (LEVELS.indexOf(out.applied) > Math.min(LEVELS.indexOf(out.requested), LEVELS.indexOf(out.ceiling))) out.applied = "light";
  if (out.applied === "light") return JSON.stringify(out);

  const w = obj(e.withheld);
  out.withheld = { secret: int(w?.secret), binary: int(w?.binary), tests: int(w?.tests) };
  if (Array.isArray(e.files)) {
    out.files = e.files.slice(0, MAX_FILES).flatMap((f): FileFact[] => {
      const o = obj(f);
      if (!o || typeof o.path !== "string" || !o.path.trim()) return [];
      const fact: FileFact = { path: inline(o.path).slice(0, 400) };
      if (typeof o.added === "number") fact.added = int(o.added);
      if (typeof o.deleted === "number") fact.deleted = int(o.deleted);
      if (o.binary === true) fact.binary = true;
      if (o.secret === true) fact.secret = true;
      if (o.test === true) fact.test = true;
      return [fact];
    });
  }
  if (typeof e.diff === "string" && e.diff) {
    const over = e.diff.length - MAX_DIFF_CHARS;
    out.diff = over > 0 ? e.diff.slice(0, MAX_DIFF_CHARS) : e.diff;
    out.diff_chars = Math.max(int(e.diff_chars), e.diff.length);
    const cut = int(e.diff_cut) + Math.max(0, over);
    if (cut) out.diff_cut = cut;
  }
  if (Array.isArray(e.command_list)) {
    out.command_list = e.command_list.slice(0, MAX_COMMANDS).flatMap((c): CommandFact[] => {
      const o = obj(c);
      if (!o || typeof o.command !== "string") return [];
      const fact: CommandFact = {
        command: o.command.length > MAX_COMMAND_CHARS ? `${o.command.slice(0, MAX_COMMAND_CHARS)} […coupée par le Worker à ${MAX_COMMAND_CHARS} caractères]` : o.command,
        exit: typeof o.exit === "number" && Number.isInteger(o.exit) ? o.exit : null,
      };
      if (o.interrupted === true) fact.interrupted = true;
      return [fact];
    });
  }
  const json = JSON.stringify(out);
  return new TextEncoder().encode(json).length > MAX_STORED_BYTES ? JSON.stringify(lower(out, "light", "size")) : json;
}

/** Le même relevé, ramené à un niveau plus bas : ce qui dépasse ce niveau tombe, et l'issue dit pourquoi. */
function lower(ev: Evidence, to: Level, why: "size" | "level"): Evidence {
  const { files, diff, diff_chars, diff_cut, command_list, withheld, ...rest } = ev;
  if (to === "light") return { ...rest, applied: to, dropped: why };
  // De strict à normal : les noms et les commandes raccourcies restent, le diff (qui contient les tests) tombe.
  return { ...rest, applied: to, dropped: why, withheld, files, command_list: command_list?.map((c) => ({ ...c, command: c.command.slice(0, 200) })) };
}

/**
 * Le relevé tel qu'une consigne peut le lire. Un tour qui a pris plusieurs consignes n'a qu'un relevé, fait au
 * niveau le plus haut demandé : une consigne qui demandait moins ne voit pas plus que ce qu'elle demandait.
 */
export function viewFor(ev: Evidence | null, requested: Level): Evidence | null {
  if (!ev) return null;
  return LEVELS.indexOf(ev.applied) > LEVELS.indexOf(requested) ? lower(ev, requested, "level") : ev;
}

export function parseEvidence(stored: string | null): Evidence | null {
  if (!stored) return null;
  try {
    return JSON.parse(stored) as Evidence;
  } catch {
    return null;
  }
}

/** Une proposition : entre deux ponctuations. « Tests pass, no regression » affirme ; « ils ne passent pas » nie. */
const CLAUSES = /[;,!?\n—–]|\.(?=\s|$)/;
const NEGATED = /(\brien\b|\bne\b|\bn'|\bnothing\b|\bnone\b|\bpas\b|\bnot\b|n't\b|\bnon\b|\baucun|\bsans\b|\bnever\b|\bjamais\b|\bno\b|\bwithout\b|(^|\s)à faire\b|\btodo\b|\breste\b)/i;
const CLAIMS_TESTS =
  /((tests?|typecheck|type-check|typage|v[ée]rifications?|verify(\.sh)?|suites?|checks?)\b[^.\n]{0,80}(\bpass(e|ent|ed|es|ing)?\b|\bverte?s?\b|\bgreen\b|\bok\b|\br[ée]ussi\w*|\bsucc[èe]s\b|\bsucceed\w*|\bexits? 0\b|\bcode 0\b)|\b\d+\s*\/\s*\d+\s+(tests?\s+)?(pass\w*|r[ée]ussi\w*|ok\b|verts?\b)|\b(all|tous les|toutes les)\s+(\d+\s+)?(tests?|suites?)\b)/i;
const CLAIMS_COMMIT =
  /(\bcommit(ée?s?|ted)(?![a-zà-ÿ])|\bcommit\s*:?\s*`?[0-9a-f]{7,40}\b|\bcommits?\b[^.\n]{0,30}(\bfait|\bcréé|\bdone\b|\bcreated\b|\bpoussé|\bpushed\b)|(\bcreated\b|\bmade\b|\bpushed\b|\bcréé|\bfait\b|\bpoussé)[^.\n]{0,20}\bcommits?\b)/i;
/** Une proposition du message qui affirme, sans négation dans la même proposition. */
const claims = (message: string, what: RegExp) => message.split(CLAUSES).some((c) => what.test(c) && !NEGATED.test(c));

/**
 * « Affirmation sans trace » : le message de fin de tour dit une chose que les faits relevés ne montrent pas.
 * Une lecture par mots : elle signale, elle ne prouve rien, et l'issue le dit.
 */
export function unbacked(ev: Evidence | null, message: string | null): string[] {
  if (!ev || !message) return [];
  const flags: string[] = [];
  if (!ev.checks_run && claims(message, CLAIMS_TESTS)) {
    flags.push(`⚠ AFFIRMATION SANS TRACE : le message parle de tests ou de vérifications qui passent, mais aucune commande de test ou de typage n'a été relevée pendant le tour (${ev.commands} commande(s) shell).`);
  }
  if (ev.git === "ok" && ev.commits === 0 && ev.head_before !== null && ev.head_before === ev.head_after && claims(message, CLAIMS_COMMIT)) {
    flags.push("⚠ AFFIRMATION SANS TRACE : le message parle d'un commit, mais le commit courant n'a pas bougé pendant le tour.");
  }
  return flags;
}

const GIT_STATE = { "no-git": "git absent de la machine", "not-a-repo": "le dossier n'est pas un dépôt git", error: "git a échoué" } as const;

/** Les faits, en quelques lignes, avant le message de fin de tour. Aucun contenu reçu n'y commence une ligne. */
export function facts(ev: Evidence | null, requested: Level): string[] {
  const head = "───── preuves relevées par la machine (pas écrites par le modèle)";
  if (!ev) return [head, `Niveau demandé : ${requested}. Aucune preuve reçue : relais ou hooks d'avant la version 2.2, ou collecte impossible.`];
  const lines = [head, `Niveau : demandé ${requested} · plafond de la machine ${ev.ceiling} · appliqué ${ev.applied}`];
  if (ev.git === "ok") {
    const h = (v: string | null) => (v ? v.slice(0, 10) : "aucun");
    lines.push(`Git : branche ${ev.branch ? cited(ev.branch, 200) : "inconnue"} · commit avant ${h(ev.head_before)} · après ${h(ev.head_after)} · ${ev.commits} commit(s) pendant le tour`);
    lines.push(`Fichiers changés par le tour : ${ev.files_changed} · lignes +${ev.insertions} −${ev.deletions}`);
  } else {
    lines.push(`Git : ${GIT_STATE[ev.git]}${ev.git_note ? ` (${ev.git_note})` : ""} — aucun fait sur les fichiers`);
  }
  lines.push(`Commandes shell : ${ev.commands}, dont ${ev.commands_failed} en erreur · commande de test ou de typage lancée : ${ev.checks_run ? "oui" : "non"}`);
  if (ev.turn_ms !== null) lines.push(`Durée du tour mesurée par la machine : ${span(0, ev.turn_ms)}`);
  if (ev.timed_out) lines.push("⚠ collecte arrêtée à la limite de temps : ces preuves sont partielles");
  if (ev.baseline === "injection") lines.push("⚠ point de départ pris à l'injection de la consigne, pas au début du tour : ce qui a changé entre les deux est compris");
  if (ev.dropped === "size") lines.push("⚠ relevé trop volumineux : le Worker n'en a gardé que les compteurs");
  if (ev.dropped === "level") lines.push("⚠ relevé fait à un niveau plus haut pour une autre consigne du même tour : ramené ici au niveau demandé par celle-ci");
  const w = ev.withheld;
  if (w && w.secret + w.binary + w.tests > 0) {
    lines.push(`⚠ hors diff : ${w.secret} fichier(s) d'allure secrète, ${w.binary} binaire(s)${ev.applied === "normal" ? `, ${w.tests} fichier(s) de test (niveau normal)` : ""} — comptés, jamais transmis`);
  }
  return lines;
}

const fileLine = (f: FileFact) =>
  `${f.path}${f.binary ? " (binaire, hors diff)" : ` +${f.added ?? 0} −${f.deleted ?? 0}`}${f.secret ? " (allure secrète, hors diff)" : ""}${f.test ? " (test)" : ""}`;
const commandLines = (c: CommandFact) => {
  const [first, ...rest] = c.command.split(LINE_BREAK);
  const code = c.interrupted ? "interrompue" : c.exit === null ? "code inconnu" : `code ${c.exit}`;
  return [`│ [${code}] ${first}`, ...rest.map((l) => `│ ┆ ${l}`)].join("\n");
};
const cutNote = (ev: Evidence) => `${ev.diff_chars ?? ev.diff?.length ?? 0} caractères${ev.diff_cut ? `, dont ${ev.diff_cut} coupés au milieu` : ""}`;

/** Le détail (niveaux normal et strict), après le message de fin de tour : fichiers, commandes, diff s'il tient. */
export function details(ev: Evidence | null, instruction: number): string[] {
  if (!ev || ev.applied === "light") return [];
  const lines: string[] = [];
  if (ev.files?.length) lines.push(`───── fichiers changés par le tour (${ev.files.length})`, quote(ev.files.map(fileLine).join("\n")));
  if (ev.command_list?.length) {
    // L'ordre est celui du registre du plugin : chaque commande y est notée quand elle se termine, pas quand elle est lancée.
    lines.push(`───── commandes shell du tour (${ev.command_list.length}, dans l'ordre où elles se sont terminées${ev.applied === "normal" ? ", 200 caractères par commande" : ""})`, ev.command_list.map(commandLines).join("\n"));
  }
  if (ev.diff) {
    if (ev.diff.length <= INLINE_DIFF_CHARS) lines.push(`───── diff du tour (${cutNote(ev)})`, quote(ev.diff.replace(/\n$/, "")));
    else lines.push(`───── diff du tour : ${cutNote(ev)}, trop long pour cette issue. Lire le diff d'un fichier avec evidence (instruction : ${instruction}, file : son chemin).`);
  }
  return lines;
}

/** Le diff d'un seul fichier, découpé dans le diff rangé. null : ce fichier n'y est pas. */
export function fileDiff(ev: Evidence, file: string): string | null {
  if (!ev.diff) return null;
  const chunks = ev.diff.split(/^(?=diff --git )/m);
  const want = file.trim();
  const hit = chunks.filter((c) => {
    const first = c.slice(0, c.indexOf("\n") === -1 ? c.length : c.indexOf("\n"));
    return first.endsWith(` b/${want}`) || first.endsWith(` "b/${want}"`) || first.includes(` a/${want} `);
  });
  return hit.length ? hit.join("") : null;
}

/** La réponse de l'outil evidence. */
export function evidenceText(ev: Evidence | null, requested: Level, instruction: number, file: string | undefined): string {
  const head = `Preuves de la consigne n° ${instruction}`;
  if (!ev) return `${head} : aucune reçue (tour non clos, relais ou hooks d'avant la version 2.2, ou collecte impossible). Niveau demandé : ${requested}.`;
  if (ev.applied === "light") {
    return [`${head} — niveau appliqué light : ni nom de fichier, ni commande, ni diff n'ont quitté la machine.`, ...facts(ev, requested).slice(1)].join("\n");
  }
  if (file === undefined) return [head, ...facts(ev, requested).slice(1), ...details(ev, instruction)].join("\n");
  const known = ev.files?.find((f) => f.path === file.trim());
  const d = fileDiff(ev, file);
  if (d === null) {
    const why = !known
      ? "ce fichier n'est pas dans la liste des fichiers changés par le tour"
      : known.binary ? "fichier binaire : jamais transmis"
      : known.secret ? "fichier d'allure secrète : jamais transmis"
      : known.test && ev.applied === "normal" ? "fichier de test : hors diff au niveau normal"
      : ev.diff_cut ? "il est tombé dans la partie coupée du diff" : "aucun diff pour ce fichier";
    return `${head} — pas de diff pour ce fichier : ${why}.`;
  }
  return [`${head} — diff d'un fichier (diff entier : ${cutNote(ev)})`, quote(d.replace(/\n$/, ""))].join("\n");
}
