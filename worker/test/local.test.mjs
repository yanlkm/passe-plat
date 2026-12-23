// Tests de bout en bout contre un Worker local qui tourne (wrangler dev) : helpers.mjs refuse toute autre adresse.
//   RELAY_URL=http://127.0.0.1:8787 HOOK_TOKEN=... MCP_TOKEN=... node --test test/local.test.mjs
// BACKDATE=1 (local seulement) : active le test d'expiration, qui vieillit une ligne via `wrangler d1 execute --local`.
import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { TOOLS, callTool, toolNames } from "./mcp-client.mjs";
import { URL_ } from "./helpers.mjs";

const HOOK = process.env.HOOK_TOKEN ?? "test-hook-token-0123456789-abcdefghij";
const MCP = process.env.MCP_TOKEN ?? "test-mcp-token";
const run = Date.now().toString(36);

const post = (path, body, token = HOOK) =>
  fetch(URL_ + path, {
    method: "POST",
    headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: JSON.stringify(body),
  });

async function hook(path, body) {
  const r = await post(path, body);
  assert.equal(r.status, 204, `${path} ${body.hook_event_name ?? ""} -> ${r.status}`);
  assert.equal((await r.text()).length, 0, "un hook doit répondre sans corps");
}

const mcp = async () => null; // le point /mcp est sans état : rien à ouvrir
const call = (_client, name, args) => callTool(URL_, MCP, name, args);

let n = 0;
function session(label) {
  const id = `${run}-${label}-${++n}`;
  const project = `proj-${run}-${label}`;
  const base = { session_id: id, cwd: `/home/u/work/${project}` };
  return {
    id, project, base,
    submit: (prompt = "fais X") => hook("/hook", { ...base, hook_event_name: "UserPromptSubmit", prompt }),
    stop: (msg, extra = {}) => hook("/hook", { ...base, hook_event_name: "Stop", last_assistant_message: msg, background_tasks: [], session_crons: [], ...extra }),
    idle: () => hook("/hook/idle", { ...base, hook_event_name: "Notification", notification_type: "idle_prompt", message: "idle" }),
    perm: () => hook("/hook/permission", { ...base, hook_event_name: "Notification", notification_type: "permission_prompt", message: "needs perm" }),
    event: (name, extra = {}) => hook("/hook", { ...base, hook_event_name: name, ...extra }),
  };
}

async function statut(client, project) {
  return call(client, "status", { project: project });
}

// Vieillit des lignes de la base locale (tests marqués BACKDATE seulement).
const sql = (command) =>
  execFileSync("npx", ["wrangler", "d1", "execute", "passe-plat", "--local", "--persist-to", ".wrangler/state", "--command", command], { stdio: "pipe" });
/** Envoie une consigne et renvoie son numéro, lu dans la réponse. */
async function envoie(args) {
  const out = await call(null, "send_instruction", args);
  const m = /Consigne n° (\d+) mise en file/.exec(out);
  assert.ok(m, out);
  return Number(m[1]);
}
/** La balise telle que Claude Code la met dans le prompt d'une consigne injectée par le canal. */
const balise = (n, corps = "fais Y") => `<channel source="plugin:passe-plat:relay" instruction="${n}">\n${corps}\n</channel>`;

test("authentification : secret absent/faux/mauvais jeton -> 401", async () => {
  assert.equal((await post("/hook", {}, null)).status, 401);
  assert.equal((await post("/hook", {}, "nope")).status, 401);
  assert.equal((await post("/hook", {}, MCP)).status, 401, "le jeton MCP ne doit pas ouvrir les hooks");
  assert.equal((await post("/pull", { project: "x" }, MCP)).status, 401);
  assert.equal((await post("/mcp", {}, HOOK)).status, 401, "le jeton hook ne doit pas ouvrir /mcp");
  assert.equal((await post("/mcp", {}, null)).status, 401);
  assert.equal((await fetch(URL_ + "/hook")).status, 405);
  assert.equal((await fetch(URL_ + "/nope")).status, 404);
});

test("transitions : prompt -> en_cours ; Stop -> arret ; idle -> repos (TERMINÉ)", async () => {
  const c = await mcp();
  const s = session("nominal");
  await s.submit("construis le truc");
  assert.match(await statut(c, s.project), /EN COURS/);
  await s.stop("Fait.\nRAPPORT FINAL : tout est vérifié.");
  assert.match(await statut(c, s.project), /ARRÊT RÉCENT non confirmé/);
  assert.doesNotMatch(await statut(c, s.project), /TERMINÉ/);
  await s.idle();
  assert.match(await statut(c, s.project), /TERMINÉ \(repos confirmé\)/);
});

test("Stop avec tâche de fond running puis idle -> reste en pause, jamais TERMINÉ", async () => {
  const c = await mcp();
  const s = session("fond");
  await s.submit();
  await s.stop("je lance les tests en fond", {
    background_tasks: [{ id: "t1", type: "shell", status: "running", description: "tail logs", command: "tail -f /var/log/syslog" }],
  });
  let out = await statut(c, s.project);
  assert.match(out, /EN PAUSE/);
  assert.match(out, /EN PAUSE — travail d'arrière-plan : « shell : tail logs » \(maj /);
  await s.idle();
  out = await statut(c, s.project);
  assert.match(out, /EN PAUSE/, "idle ne doit pas faire passer fond -> repos");
  assert.doesNotMatch(out, /TERMINÉ/);
});

test("tâche de fond terminée (completed) -> arret ; statut inconnu -> traité comme non fini", async () => {
  const c = await mcp();
  const a = session("bgdone");
  await a.submit();
  await a.stop("ok", { background_tasks: [{ id: "t", type: "shell", status: "completed", description: "build" }] });
  assert.match(await statut(c, a.project), /ARRÊT RÉCENT/);
  const b = session("bgunk");
  await b.submit();
  await b.stop("ok", { background_tasks: [{ id: "t", type: "subagent", status: "wibble", description: "x" }] });
  assert.match(await statut(c, b.project), /EN PAUSE/);
});

test("Stop sans registre de tâches (background_tasks absent) : idle ne confirme pas", async () => {
  const c = await mcp();
  const s = session("nobg");
  await s.submit();
  await hook("/hook", { ...s.base, hook_event_name: "Stop", last_assistant_message: "ok" });
  await s.idle();
  const out = await statut(c, s.project);
  assert.doesNotMatch(out, /TERMINÉ/);
  assert.match(out, /ARRÊT/);
});

test("idle ignoré hors arret (en_cours, interrompu) et idle de session inconnue", async () => {
  const c = await mcp();
  const s = session("idleignored");
  await s.submit();
  await s.idle();
  assert.match(await statut(c, s.project), /EN COURS/);
  await s.event("Interrupt", { source: "user", reason: "stop", via: "terminal" });
  await s.idle();
  assert.match(await statut(c, s.project), /INTERROMPU/);
  const ghost = session("ghost");
  await ghost.idle();
  assert.match(await statut(c, ghost.project), /Aucune session/);
});

test("nouveau prompt après repos -> en_cours ; Interrupt / StopFailure / SessionEnd", async () => {
  const c = await mcp();
  const s = session("cycle");
  await s.submit();
  await s.stop("RAPPORT FINAL a");
  await s.idle();
  await s.submit("autre chose");
  assert.match(await statut(c, s.project), /EN COURS/);
  await s.event("StopFailure", { error: "rate_limit", last_assistant_message: "API Error: Rate limit reached" });
  assert.match(await statut(c, s.project), /ERREUR : « rate_limit - API Error: Rate limit reached » \(maj /);
  await s.event("SessionEnd", { reason: "other" });
  assert.match(await statut(c, s.project), /FERMÉE/);
});

test("demande d'autorisation : horodatée, effacée au Stop", async () => {
  const c = await mcp();
  const s = session("perm");
  await s.submit();
  await s.perm();
  assert.match(await statut(c, s.project), /demande d'autorisation vue il y a \d+ s, peut-être déjà traitée au terminal/);
  await s.stop("fini");
  assert.doesNotMatch(await statut(c, s.project), /demande d'autorisation/);
  await s.perm();
  await s.submit();
  assert.doesNotMatch(await statut(c, s.project), /demande d'autorisation/);
});

test("projet = dernier dossier du cwd (/ et \\)", async () => {
  const c = await mcp();
  const id = `${run}-win`;
  await hook("/hook", { session_id: id, cwd: `C:\\Users\\untel\\Docs\\Win-${run}\\`, hook_event_name: "UserPromptSubmit", prompt: "x" });
  assert.match(await statut(c, `win-${run}`), /EN COURS/);
});

test("dernier_rapport : final seulement, rang, avertissements", async () => {
  const c = await mcp();
  const s = session("rapport");
  await s.submit();
  await s.stop("RAPPORT FINAL : version 1");
  await s.submit("encore");
  await s.stop("point d'étape sans rapport final");
  let out = await call(c, "last_report", { project: s.project });
  assert.match(out, /version 1/);
  assert.match(out, /FINAL/);
  assert.match(out, /pas confirmée terminée/);
  assert.match(out, /1 fin\(s\) de tour plus récente/);
  out = await call(c, "last_report", { project: s.project, final_only: false });
  assert.match(out, /point d'étape/);
  assert.doesNotMatch(out, /plus récente/);
  out = await call(c, "last_report", { project: s.project, final_only: false, rank: 1 });
  assert.match(out, /version 1/);
  out = await call(c, "last_report", { project: s.project, rank: 5 });
  assert.match(out, /Aucun rapport/);
  await s.idle();
  await s.submit("x"); // garde l'état propre
});

test("/pull : un seul relevé obtient la consigne parmi des relevés concurrents ; ordre conservé", async () => {
  const c = await mcp();
  const project = `Pull-${run}`;
  const r1 = await call(c, "send_instruction", { project, text: "première" });
  assert.match(r1, /AUCUN canal/);
  await call(c, "send_instruction", { project, text: "deuxième" });
  await call(c, "send_instruction", { project, text: "troisième" });
  const results = await Promise.all(Array.from({ length: 8 }, () => post("/pull", { project: project.toLowerCase() }).then((r) => r.json())));
  const all = results.flatMap((r) => r.instructions);
  assert.equal(all.length, 3, JSON.stringify(results));
  assert.equal(new Set(all.map((i) => i.id)).size, 3, "aucune consigne livrée deux fois");
  const sorted = [...all].sort((a, b) => a.id - b.id).map((i) => i.text);
  assert.deepEqual(sorted, ["première", "deuxième", "troisième"]);
  // chaque réponse est triée par id
  for (const r of results) assert.deepEqual(r.instructions, [...r.instructions].sort((a, b) => a.id - b.id));
  assert.deepEqual((await (await post("/pull", { project })).json()).instructions, []);
  assert.match(await call(c, "send_instruction", { project, text: "quatrième" }), /canal est à l'écoute/);
  await post("/pull", { project });
});

test("/pull : consigne de plus de 15 min non livrée", { skip: !process.env.BACKDATE }, async () => {
  const c = await mcp();
  const project = `Old-${run}`;
  await call(c, "send_instruction", { project, text: "périmée" });
  await call(c, "send_instruction", { project, text: "fraîche" });
  execFileSync(
    "npx",
    ["wrangler", "d1", "execute", "passe-plat", "--local", "--persist-to", ".wrangler/state", "--command",
      `UPDATE instructions SET created_at = created_at - 16*60*1000 WHERE project = '${project.toLowerCase()}' AND text = 'périmée'`],
    { stdio: "pipe" },
  );
  const r = await (await post("/pull", { project })).json();
  assert.deepEqual(r.instructions.map((i) => i.text), ["fraîche"]);
});

test("send_instruction renvoie le numéro de la consigne, celui que le relais reçoit", async () => {
  const project = `proj-${run}-numero`;
  const n = await envoie({ project, text: "numérotée" });
  assert.deepEqual((await pullAs(project)).instructions, [{ id: n, text: "numérotée" }]);
  const sid = `nnnn-${run}`;
  await pullAs(project, sid);
  assert.match(await call(null, "send_instruction", { project, text: "ciblée", session: "nnnn" }), /^Consigne n° \d+ mise en file pour la session nnnn-/);
});

test("consigne remise à une session à l'arrêt : « pas encore prise en charge », puis plus rien une fois prise", async () => {
  const s = session("prise");
  await s.submit();
  await s.stop("RAPPORT FINAL ok");
  await s.idle();
  const n = await envoie({ project: s.project, text: "continue" });
  assert.doesNotMatch(await statut(null, s.project), /remise au relais/, "pas encore remise : rien à dire");
  await pullAs(s.project, s.id);
  let out = await statut(null, s.project);
  assert.match(out, new RegExp(`consigne n° ${n} remise au relais il y a \\d+ s : pas encore prise en charge`));
  assert.doesNotMatch(out, /en cours probable|probablement perdue/);
  await s.submit(balise(n, "continue"));
  out = await statut(null, s.project);
  assert.doesNotMatch(out, /remise au relais/);
  assert.match(out, new RegExp(`dernière demande \\(consigne distante n° ${n}\\) :\\n\\s+│ «`));
});

test("consigne remise à une session qui travaille : dite remise en plein tour, à renvoyer une fois le tour clos", async () => {
  const s = session("file");
  await s.submit("un long travail");
  await pullAs(s.project, s.id);
  const n = await envoie({ project: s.project, text: "ensuite" });
  await pullAs(s.project, s.id);
  // Relais sans protocole : la remise vaut confirmation, et elle a eu lieu pendant le tour.
  const out = await statut(null, s.project);
  assert.match(out, new RegExp(`EN COURS .*consigne n° ${n} remise au relais il y a \\d+ s : remise en plein tour, où Claude Code la présente comme un message externe sans l'exécuter \\(comportement observé\\) ; la renvoyer une fois le tour clos`));
  assert.doesNotMatch(out, /en file, lue à la fin du tour/);
});

test("consigne remise, session à l'arrêt depuis plus de 90 s : « probablement perdue »", { skip: !process.env.BACKDATE }, async () => {
  const s = session("perdue");
  await s.submit();
  await s.stop("RAPPORT FINAL ok");
  const n = await envoie({ project: s.project, text: "dans le vide" });
  await pullAs(s.project, s.id);
  // Arrêt ancien, remise récente : la session a encore le temps de la lire.
  sql(`UPDATE sessions SET stopped_at = stopped_at - 600000, updated_at = updated_at - 600000 WHERE session_id = '${s.id}'`);
  assert.match(await statut(null, s.project), /pas encore prise en charge/);
  sql(`UPDATE instructions SET delivered_at = delivered_at - 100000 WHERE id = ${n}`);
  const out = await statut(null, s.project);
  assert.match(out, new RegExp(`consigne n° ${n} remise au relais il y a 2 min : probablement perdue \\(session lancée sans le canal \\?\\)`));
  assert.doesNotMatch(out, /en cours probable/);
});

test("consigne d'avant le suivi (tracked = 0) : status n'en dit rien", { skip: !process.env.BACKDATE }, async () => {
  const s = session("ancienne");
  await s.submit();
  await s.stop("ok");
  const n = await envoie({ project: s.project, text: "ancienne" });
  await pullAs(s.project, s.id);
  sql(`UPDATE instructions SET tracked = 0, delivered_at = delivered_at - 100000 WHERE id = ${n}`);
  assert.doesNotMatch(await statut(null, s.project), /remise au relais/);
});

test("prise en charge : un prompt qui porte deux balises date les deux consignes, même au-delà de 500 caractères", async () => {
  const s = session("deux");
  await s.submit("un long travail");
  await pullAs(s.project, s.id);
  const a = await envoie({ project: s.project, text: "une" });
  const b = await envoie({ project: s.project, text: "deux" });
  await pullAs(s.project, s.id);
  let out = await statut(null, s.project);
  assert.match(out, new RegExp(`consigne n° ${a} remise`));
  assert.match(out, new RegExp(`consigne n° ${b} remise`));
  await s.submit(`${"préambule ".repeat(80)}\n${balise(a, "une")}\n${balise(b, "deux")}`);
  out = await statut(null, s.project);
  assert.doesNotMatch(out, /remise au relais/, "les deux sont prises en charge");
  assert.match(out, new RegExp(`dernière demande \\(consignes distantes n° ${a}, ${b}\\) :\\n\\s+│ «`));
});

test("garde-fou : citer la balise d'une consigne d'une autre session, ou d'une consigne pas encore remise, ne la date pas", async () => {
  const [mine, other] = [session("garde-a"), session("garde-b")];
  await mine.submit();
  await other.submit();
  await pullAs(other.project, other.id);
  const n = await envoie({ project: other.project, text: "pour l'autre" });
  await pullAs(other.project, other.id);
  await mine.submit(`regarde cette balise : ${balise(n)}`);
  assert.match(await statut(null, other.project), new RegExp(`consigne n° ${n} remise au relais .* : remise en plein tour`), "la consigne de l'autre session reste à prendre");
  assert.match(await statut(null, mine.project), new RegExp(`dernière demande \\(balise de consigne n° ${n} non vérifiée\\) :\\n\\s+│ «`));

  await pullAs(mine.project, mine.id);
  const m = await envoie({ project: mine.project, text: "pas encore remise" });
  await mine.submit(balise(m)); // la consigne est encore en file côté Worker
  await pullAs(mine.project, mine.id);
  assert.match(await statut(null, mine.project), new RegExp(`consigne n° ${m} remise au relais .* : remise en plein tour`));
  await mine.submit(balise(m));
  assert.doesNotMatch(await statut(null, mine.project), /remise au relais/);
});

test("dernière demande : origine (prompt tapé, retour de sous-agent, balise non vérifiée)", async () => {
  const s = session("origine");
  await s.submit("corrige le test");
  assert.match(await statut(null, s.project), /dernière demande \(prompt tapé\) :\n\s+│ « corrige le test »/);
  const neuve = session("origine-agent"); // aucune demande connue : le retour de sous-agent est tout ce qu'on a
  await neuve.submit('<agent-message from="a1b2c3">\n[Subagent hand-back] rapport du sous-agent\n</agent-message>');
  assert.match(await statut(null, neuve.project), /dernière demande \(retour de sous-agent\) :\n\s+│ «/);
  await s.submit('<channel source="autre-serveur" instruction="1">x</channel>');
  assert.match(await statut(null, s.project), /dernière demande \(prompt tapé\) :\n\s+│ «/, "la balise d'un autre canal n'est pas une consigne");
  await s.submit(balise(999999999));
  assert.match(await statut(null, s.project), /dernière demande \(balise de consigne n° 999999999 non vérifiée\) :\n\s+│ «/);
});

test("session EN COURS dont le relais est muet depuis 2 min : « probablement fermée ou machine en veille »", { skip: !process.env.BACKDATE }, async () => {
  const s = session("muet");
  await s.submit();
  await pullAs(s.project, s.id);
  sql(`UPDATE sessions SET updated_at = updated_at - 300000 WHERE session_id = '${s.id}'`);
  assert.doesNotMatch(await statut(null, s.project), /relais muet/, "le relais relève : la session travaille");
  sql(`UPDATE channel_seen SET seen_at = seen_at - 180000 WHERE id = '${s.id}'`);
  assert.match(await statut(null, s.project), /EN COURS — ⚠ relais muet depuis 3 min : session probablement fermée ou machine en veille/);
  await s.submit("je suis là"); // un évènement récent : la session vit, seul le relais est muet
  assert.doesNotMatch(await statut(null, s.project), /relais muet/);
  const sans = session("sans-relais");
  await sans.submit();
  sql(`UPDATE sessions SET updated_at = updated_at - 300000 WHERE session_id = '${sans.id}'`);
  assert.doesNotMatch(await statut(null, sans.project), /relais muet/, "aucun relais connu : rien à affirmer");
});

test("retour de sous-agent en plein tour : la demande d'autorisation et la dernière demande restent", async () => {
  const s = session("agent-tour");
  await s.submit("range le dépôt");
  const id = rid();
  await post("/permission-request", { project: s.project, session_id: s.id, request_id: id, tool_name: "Bash", description: "d", input_preview: "{}" });
  await s.perm();
  await s.submit('<agent-message from="x">\n[Subagent hand-back] terminé\n</agent-message>');
  let out = await statut(null, s.project);
  assert.ok(out.includes(`autorisation [${id}] Bash`), out);
  assert.match(out, /demande d'autorisation vue il y a \d+ s/);
  assert.match(out, /dernière demande \(prompt tapé\) :\n\s+│ « range le dépôt »/);
  assert.match(await call(null, "answer_permission", { request_id: id, behavior: "allow" }), /« autoriser » enregistrée/, "la demande se répond encore");
  // Un message tapé en plein tour est une demande : il s'affiche, sans rien effacer de ce qui attend.
  const autre = rid();
  await post("/permission-request", { project: s.project, session_id: s.id, request_id: autre, tool_name: "Write", description: "d", input_preview: "{}" });
  await s.submit("au fait, garde le dossier docs");
  out = await statut(null, s.project);
  assert.ok(out.includes(`autorisation [${autre}] Write`), out);
  assert.match(out, /dernière demande \(prompt tapé\) :\n\s+│ « au fait, garde le dossier docs »/);
  // Un vrai début de tour (après un arrêt) efface toujours ce qui restait.
  await s.stop("fini");
  await post("/permission-request", { project: s.project, session_id: s.id, request_id: rid(), tool_name: "Edit", description: "d", input_preview: "{}" });
  await s.perm();
  await s.submit("tour suivant");
  out = await statut(null, s.project);
  assert.doesNotMatch(out, /autorisation/);
  // Session à l'arrêt réveillée par un retour de sous-agent : EN COURS, la dernière demande ne change pas.
  await s.stop("j'attends le sous-agent", { background_tasks: [{ id: "t", type: "subagent", status: "running", description: "x" }] });
  await s.submit('<agent-message from="x">fini</agent-message>');
  out = await statut(null, s.project);
  assert.match(out, /EN COURS/);
  assert.match(out, /dernière demande \(prompt tapé\) :\n\s+│ « tour suivant »/);
});

test("relais muet : le vieux signe de vie d'un relais non lié du même dossier ne compte pas", { skip: !process.env.BACKDATE }, async () => {
  const s = session("muet-partage");
  await pullAs(s.project); // un relais non lié relève une fois sur le projet
  await s.submit();
  sql(`UPDATE channel_seen SET seen_at = seen_at - 10800000 WHERE id = 'p:${s.project.toLowerCase()}'`);
  sql(`UPDATE sessions SET updated_at = updated_at - 300000 WHERE session_id = '${s.id}'`);
  const out = await statut(null, s.project);
  assert.match(out, /EN COURS \(maj il y a 5 min\)/);
  assert.doesNotMatch(out, /relais muet/);
});

test("consigne remise à une session fermée depuis : « session fermée avant de l'avoir lue »", async () => {
  const s = session("fermee");
  await s.submit();
  await pullAs(s.project, s.id);
  const n = await envoie({ project: s.project, text: "trop tard" });
  await pullAs(s.project, s.id);
  await s.event("SessionEnd", { reason: "other" });
  const out = await statut(null, s.project);
  assert.match(out, new RegExp(`FERMÉE .*consigne n° ${n} remise au relais il y a \\d+ s : session fermée avant de l'avoir lue`));
  assert.doesNotMatch(out, /probablement perdue/);
});

test("demande d'autorisation : effacée quand le verdict est remis au relais", async () => {
  const s = session("perm-verdict");
  await s.submit();
  await pullAs(s.project, s.id);
  const id = rid();
  await post("/permission-request", { project: s.project, session_id: s.id, request_id: id, tool_name: "Bash", description: "d", input_preview: "{}" });
  await s.perm();
  await call(null, "answer_permission", { request_id: id, behavior: "allow" });
  assert.match(await statut(null, s.project), /demande d'autorisation vue il y a \d+ s, peut-être déjà traitée au terminal/, "verdict donné mais pas encore remis");
  assert.equal((await pullAs(s.project, s.id)).verdicts.length, 1);
  assert.doesNotMatch(await statut(null, s.project), /demande d'autorisation vue/);
});

test("status liste les relais à l'écoute sans ligne de session", async () => {
  const project = `proj-${run}-relais`;
  assert.match(await statut(null, project), /Aucune session/);
  const sid = `gggg-${run}`;
  await post("/pull", { project, session_id: sid, hold: true }); // session fraîche : relais lié, aucun évènement de hook
  let out = await statut(null, project);
  assert.match(out, new RegExp(`• ${project} \\[gggg-.{3}\\] — relais à l'écoute \\(vu il y a \\d+ s\\), sans ligne de session : session fraîche, ou inactive depuis plus de 24 h — il retient les consignes`));
  await pullAs(project); // un relais qui ignore sa session
  out = await statut(null, project);
  assert.match(out, /\[session non identifiée\] — relais à l'écoute/);
  assert.equal(out.split("\n").length, 2);
  // Dès que la session a sa ligne, son relais n'est plus listé à part.
  await hook("/hook", { session_id: sid, cwd: `/x/${project}`, hook_event_name: "UserPromptSubmit", prompt: "p" });
  await pullAs(project, sid);
  out = await statut(null, project);
  assert.match(out, /canal à l'écoute pour cette session/);
  assert.doesNotMatch(out, new RegExp(`\\[gggg-.{3}\\] — relais à l'écoute`));
});

test("/mcp : les quatre outils d'origine et task_probe listés", async () => {
  assert.deepEqual(await toolNames(URL_, MCP), TOOLS);
});

// Identifiants de demande propres à cette exécution : la base locale garde ceux des exécutions précédentes 15 min.
const rid = () => Array.from({ length: 5 }, () => "abcdefghijkmnopqrstuvwxyz"[Math.floor(Math.random() * 25)]).join("");
const [ID_A, ID_B, ID_C, ID_D, ID_E, ID_NONE] = Array.from({ length: 6 }, rid);

const pullAs = async (project, session_id) => (await post("/pull", session_id ? { project, session_id } : { project })).json();

test("ciblage : deux sessions à l'écoute sur le même projet -> session exigée, livrée à elle seule", async () => {
  const project = `proj-${run}-cible`;
  const [a, b] = [`aaaa-${run}-1`, `bbbb-${run}-2`];
  for (const id of [a, b]) await hook("/hook", { session_id: id, cwd: `/x/${project}`, hook_event_name: "UserPromptSubmit", prompt: "p" });
  await pullAs(project, a);
  await pullAs(project, b);
  const refus = await call(null, "send_instruction", { project, text: "pour qui ?" });
  assert.match(refus, /NON envoyée : 2 sessions/);
  assert.match(refus, /aaaa-/);
  assert.match(await call(null, "send_instruction", { project, text: "pour b", session: "bbbb" }), /session bbbb-.* Son canal est à l'écoute/);
  assert.deepEqual((await pullAs(project, a)).instructions, [], "l'autre session ne reçoit rien");
  assert.deepEqual((await pullAs(project)).instructions, [], "un canal sans session ne reçoit pas une consigne ciblée");
  assert.deepEqual((await pullAs(project, b)).instructions.map((i) => i.text), ["pour b"]);
  assert.match(await call(null, "send_instruction", { project, text: "x", session: "zzzz" }), /NON envoyée : aucune session/);
  const out = await statut(null, project);
  assert.equal(out.match(/canal à l'écoute pour cette session/g).length, 2);
});

test("ciblage : une seule session à l'écoute -> visée d'office ; même nom de dossier ailleurs -> files séparées par session", async () => {
  const project = `proj-${run}-seule`;
  const a = `cccc-${run}`;
  await pullAs(project, a);
  assert.match(await call(null, "send_instruction", { project, text: "auto" }), /session cccc-/);
  assert.deepEqual((await pullAs(project, `dddd-${run}`)).instructions, [], "une session arrivée ensuite sur le même nom ne la prend pas");
  assert.deepEqual((await pullAs(project, a)).instructions.map((i) => i.text), ["auto"]);
});

test("autorisation : demande relayée, visible dans status, verdict livré une fois à la bonne session", async () => {
  const s = session("perm-relais");
  await s.submit();
  const req = { project: s.project, session_id: s.id, tool_name: "Bash", description: "Lister les fichiers", input_preview: '{"command":"ls -la"}' };
  assert.equal((await post("/permission-request", { ...req, request_id: "abcle" })).status, 400, "identifiant mal formé (contient l)");
  assert.equal((await post("/permission-request", { ...req, request_id: ID_A }, MCP)).status, 401);
  assert.equal((await post("/permission-request", { ...req, request_id: ID_A })).status, 204);
  const out = await statut(null, s.project);
  assert.match(out, new RegExp(`autorisation \\[${ID_A}\\] Bash \\(.*\\)\\n\\s+description :\\n\\s+│ Lister les fichiers\\n\\s+arguments :\\n\\s+│ \\{"command":"ls -la"\\}`));
  assert.match(await call(null, "answer_permission", { request_id: ID_NONE, behavior: "allow" }), /Aucune demande/);
  assert.match(await call(null, "answer_permission", { request_id: ID_A, behavior: "allow" }), /« autoriser » enregistrée pour Bash/);
  assert.match(await call(null, "answer_permission", { request_id: ID_A, behavior: "deny" }), /Aucune demande/, "une demande ne se répond qu'une fois");
  assert.ok(!(await statut(null, s.project)).includes(ID_A));
  assert.deepEqual((await pullAs(s.project, "autre-session")).verdicts, [], "pas pour une autre session");
  assert.deepEqual((await pullAs(s.project, s.id)).verdicts, [{ request_id: ID_A, behavior: "allow" }]);
  assert.deepEqual((await pullAs(s.project, s.id)).verdicts, [], "livré une seule fois");
});

test("autorisation : la fin du tour efface les demandes sans réponse", async () => {
  const s = session("perm-fin");
  await s.submit();
  await post("/permission-request", { project: s.project, session_id: s.id, request_id: ID_B, tool_name: "Write", description: "d", input_preview: "{}" });
  assert.ok((await statut(null, s.project)).includes(`[${ID_B}]`));
  await s.stop("fini");
  assert.ok(!(await statut(null, s.project)).includes(`[${ID_B}]`));
  assert.match(await call(null, "answer_permission", { request_id: ID_B, behavior: "allow" }), /Aucune demande/);
});

test("bypassPermissions : envoi refusé, rien n'est livré à la session ni au canal sans session ; retour en mode sûr -> livré", async () => {
  const s = session("bypass");
  const submit = (mode) => hook("/hook", { ...s.base, hook_event_name: "UserPromptSubmit", prompt: "p", permission_mode: mode });
  await submit("default");
  await pullAs(s.project, s.id);
  assert.match(await call(null, "send_instruction", { project: s.project, text: "avant" }), /mise en file/);

  await submit("bypassPermissions"); // la consigne « avant » est encore en file
  assert.match(await statut(null, s.project), /bypassPermissions : aucune consigne/);
  assert.deepEqual((await pullAs(s.project, s.id)).instructions, [], "le Worker ne livre pas, même à un canal qui ne retient pas");
  assert.deepEqual((await pullAs(s.project)).instructions, [], "ni à un canal sans session du même projet");
  for (const args of [{ project: s.project, text: "x" }, { project: s.project, text: "x", session: s.id }]) {
    assert.match(await call(null, "send_instruction", args), /NON envoyée : .*bypassPermissions/);
  }

  await submit("acceptEdits");
  assert.doesNotMatch(await statut(null, s.project), /bypassPermissions/);
  assert.deepEqual((await pullAs(s.project, s.id)).instructions.map((i) => i.text), ["avant"]);
});

test("canal qui retient (hold) : signe de vie sans livraison, visible dans status", async () => {
  const s = session("hold");
  await s.submit();
  await call(null, "send_instruction", { project: s.project, text: "retenue" });
  const held = await (await post("/pull", { project: s.project, session_id: s.id, hold: true })).json();
  assert.deepEqual(held, { instructions: [], verdicts: [] });
  assert.match(await statut(null, s.project), /retient les consignes/);
  assert.deepEqual((await pullAs(s.project, s.id)).instructions.map((i) => i.text), ["retenue"]);
  assert.doesNotMatch(await statut(null, s.project), /retient les consignes/);
});

test("autorisation : la fin d'une longue commande est affichée ; au-delà du plafond, début et fin avec coupe signalée", async () => {
  const s = session("perm-long");
  await s.submit();
  const long = `{"command":"echo ${"a".repeat(3400)} && rm -rf ~/FIN-DANGEREUSE"}`;
  await post("/permission-request", { project: s.project, session_id: s.id, request_id: ID_C, tool_name: "Bash", description: "d".repeat(900) + " FIN-DESC", input_preview: long });
  let out = await statut(null, s.project);
  assert.ok(out.includes(long), "l'aperçu est rendu en entier");
  assert.match(out, /FIN-DESC/);
  assert.doesNotMatch(out, /caractères coupés/);
  await post("/permission-request", { project: s.project, session_id: s.id, request_id: ID_D, tool_name: "Write", description: "x", input_preview: "DEBUT " + "b".repeat(60000) + " FIN-ENORME" });
  out = await statut(null, s.project);
  assert.match(out, /DEBUT b+\n\s+│ \[… \d+ caractères coupés au milieu …\]\n\s+│ b+ FIN-ENORME/);
});

test("send_instruction ne promet pas de livraison quand le canal retient", async () => {
  const project = `proj-${run}-promesse`;
  await post("/pull", { project, hold: true }); // session fraîche : relais pas encore lié, mode inconnu
  const frais = await call(null, "send_instruction", { project, text: "un" });
  assert.match(frais, /ne part PAS maintenant/);
  assert.doesNotMatch(frais, /sous ~10 s/);
  const sid = `eeee-${run}`;
  await post("/pull", { project, session_id: sid, hold: true });
  const lie = await call(null, "send_instruction", { project, text: "deux", session: "eeee" });
  assert.match(lie, /ne part PAS maintenant/);
  assert.doesNotMatch(lie, /sous ~10 s/);
  await pullAs(project, sid);
  assert.match(await call(null, "send_instruction", { project, text: "trois", session: "eeee" }), /sous ~10 s/);
});

test("status : « retient » suit le canal lié à la session, pas un autre canal du même dossier", async () => {
  const s = session("canal-lie");
  await s.submit();
  await pullAs(s.project, s.id); // le canal de la session livre
  await post("/pull", { project: s.project, hold: true }); // un autre canal, non lié, retient
  const out = await statut(null, s.project);
  const [own, other, ...rest] = out.split("\n• ");
  assert.match(own, /canal à l'écoute pour cette session/);
  assert.doesNotMatch(own, /retient/);
  // L'autre canal n'a pas de ligne de session : il est listé à part, avec ce qu'il fait.
  assert.match(other, /\[session non identifiée\] — relais à l'écoute .* il retient les consignes/);
  assert.deepEqual(rest, []);
});

test("projet : project_dir prime sur cwd (un cd de la session ne déplace pas la session ni son rapport)", async () => {
  const project = `proj-${run}-racine`;
  const base = { session_id: `ffff-${run}`, project_dir: `/home/u/${project}`, background_tasks: [], session_crons: [] };
  await hook("/hook", { ...base, cwd: `/home/u/${project}`, hook_event_name: "UserPromptSubmit", prompt: "p" });
  await hook("/hook", { ...base, cwd: `/home/u/${project}/worker`, hook_event_name: "Stop", last_assistant_message: "RAPPORT FINAL depuis worker" });
  assert.match(await statut(null, project), new RegExp(`• ${project} \\[ffff-`));
  assert.match(await call(null, "last_report", { project }), /RAPPORT FINAL depuis worker/);
});

test("autorisation : une demande livrée est supprimée de la base", { skip: !process.env.BACKDATE }, async () => {
  const s = session("perm-suppr");
  await s.submit();
  const marker = `secret-${run}`;
  await post("/permission-request", { project: s.project, session_id: s.id, request_id: ID_E, tool_name: "Bash", description: "d", input_preview: marker });
  await call(null, "answer_permission", { request_id: ID_E, behavior: "deny" });
  assert.equal((await pullAs(s.project, s.id)).verdicts.length, 1);
  const out = execFileSync("npx", ["wrangler", "d1", "execute", "passe-plat", "--local", "--persist-to", ".wrangler/state", "--json", "--command",
    `SELECT count(*) AS n FROM permission_requests WHERE input_preview = '${marker}'`], { encoding: "utf8" });
  assert.match(out, /"n":\s*0/);
});
