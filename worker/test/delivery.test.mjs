// Livraison confirmée (protocole 2 du relais), ordre des évènements, justesse de status.
import { test } from "node:test";
import assert from "node:assert/strict";
import { balise, call, envoie, hook, post, rid, session, sql } from "./helpers.mjs";

const BACKDATE = { skip: process.env.BACKDATE !== "1" && "BACKDATE=1 requis" };
const etat = (instruction) => call("wait_for_instruction", { instruction, max_seconds: 0 });
const statut = (s) => call("status", { project: s.project });
async function ecoute(label) {
  const s = session(label);
  await s.submit("premier prompt");
  await s.stop("prêt");
  await s.pull();
  return s;
}
/** Relevé d'un relais 2.2 : protocole 2 et confirmations. */
const pull2 = async (s, instructions = [], verdicts = []) => (await post("/pull", { project: s.project, session_id: s.id, proto: 2, ack: { instructions, verdicts } })).json();
const ages = (s) => sql(`UPDATE instructions SET served_at = served_at - 21000 WHERE session_id = '${s.id}'; UPDATE permission_requests SET delivered_at = delivered_at - 21000 WHERE session_id = '${s.id}' AND delivered_at IS NOT NULL`);

test("protocole 2 : sans confirmation, consigne et verdict sont resservis après 20 s ; confirmés, plus rien", BACKDATE, async () => {
  const s = await ecoute("confirme");
  const num = await envoie({ project: s.project, text: "fais Y", session: s.id });
  const id = rid();
  await s.ask(id);
  await call("answer_permission", { request_id: id, behavior: "deny" });
  const first = await pull2(s);
  assert.deepEqual(first, { instructions: [{ id: num, text: "fais Y" }], verdicts: [{ request_id: id, behavior: "deny" }] });
  // Avant 20 s : rien n'est resservi.
  assert.deepEqual(await pull2(s), { instructions: [], verdicts: [] });
  // 20 s sans confirmation : les deux reviennent, et encore une fois 20 s plus tard.
  for (let i = 0; i < 2; i++) {
    ages(s);
    assert.deepEqual(await pull2(s), first, `resservis (${i + 1})`);
  }
  assert.match(await etat(num), /Issue : REMISE AU RELAIS/);
  // Confirmation : plus jamais resservis, même 20 s plus tard. Une confirmation étrangère est sans effet.
  assert.deepEqual(await pull2(s, [num, 999_999_999], [id, "zzzzz", 12]), { instructions: [], verdicts: [] });
  ages(s);
  assert.deepEqual(await pull2(s), { instructions: [], verdicts: [] });
  const j = await call("journal", { project: s.project });
  assert.equal(j.split("\n").filter((l) => /consigne remise au relais/.test(l)).length, 3);
  assert.equal(j.split("\n").filter((l) => /resservie, faute de confirmation/.test(l)).length, 2);
});

test("protocole 2 : une consigne prise en charge n'est plus resservie, même sans confirmation ; un autre relais ne confirme pas à sa place", BACKDATE, async () => {
  const s = await ecoute("prise");
  const autre = await ecoute("prise2");
  const num = await envoie({ project: s.project, text: "fais Y", session: s.id });
  assert.equal((await pull2(s)).instructions.length, 1);
  // La confirmation d'un autre relais (autre session) ne vaut pas.
  assert.deepEqual(await pull2(autre, [num]), { instructions: [], verdicts: [] });
  ages(s);
  assert.equal((await pull2(s)).instructions.length, 1, "toujours resservie");
  await s.submit(balise(num));
  ages(s);
  assert.deepEqual(await pull2(s), { instructions: [], verdicts: [] });
  // Passé 15 minutes, plus rien n'est resservi.
  const vieux = await envoie({ project: autre.project, text: "vieille", session: autre.id });
  assert.equal((await pull2(autre)).instructions.length, 1);
  sql(`UPDATE instructions SET created_at = created_at - 16 * 60000, served_at = served_at - 16 * 60000 WHERE id = ${vieux}`);
  assert.deepEqual(await pull2(autre), { instructions: [], verdicts: [] });
});

test("relais 2.1.0 (sans protocole) : la remise vaut confirmation, comme avant", BACKDATE, async () => {
  const s = await ecoute("ancien");
  const num = await envoie({ project: s.project, text: "fais Y", session: s.id });
  const id = rid();
  await s.ask(id);
  await call("answer_permission", { request_id: id, behavior: "allow" });
  assert.deepEqual(await s.pull(), { instructions: [{ id: num, text: "fais Y" }], verdicts: [{ request_id: id, behavior: "allow" }] });
  ages(s);
  assert.deepEqual(await s.pull(), { instructions: [], verdicts: [] });
  // Même un relais 2.2 qui prendrait la suite ne la reçoit pas une seconde fois : elle était confirmée par la remise.
  assert.deepEqual(await pull2(s), { instructions: [], verdicts: [] });
});

test("ordre des évènements : un prompt plus ancien que le dernier Stop ne remet pas la session EN COURS", async () => {
  const s = await ecoute("ordre");
  const t0 = Date.now() - 60_000; // horloge de la machine de la session, sans rapport avec celle du Worker
  await s.submit("tour un", { sent_at: t0 });
  // Le Stop du tour arrive, puis un prompt posté plus tôt par la machine (retard réseau).
  await s.stop("fini", { sent_at: t0 + 2000 });
  await s.submit("un prompt du même tour, en retard", { sent_at: t0 + 1000 });
  assert.match(await statut(s), /ARRÊT RÉCENT non confirmé/);
  assert.match(await statut(s), /│ « tour un »/);
  // Un prompt réellement postérieur relance la session.
  await s.submit("tour deux", { sent_at: t0 + 3000 });
  assert.match(await statut(s), /— EN COURS/);
  // Et le Stop du tour un, s'il arrivait en retard, ne l'arrêterait pas.
  await s.stop("vieux stop", { sent_at: t0 + 2500 });
  assert.match(await statut(s), /— EN COURS/);
  await s.stop("fin du tour deux", { sent_at: t0 + 4000 });
  assert.match(await statut(s), /ARRÊT RÉCENT non confirmé/);
  // Sans heure du hook (plugin 2.1.0) : l'ordre d'arrivée fait foi, comme avant.
  await s.submit("tour trois");
  assert.match(await statut(s), /— EN COURS/);
});

test("ordre des évènements : le prompt d'une consigne arrivé après le Stop de son tour la clôt, un vieux Stop ne clôt pas le tour suivant", async () => {
  const s = await ecoute("ordre2");
  const t0 = Date.now() - 60_000;
  const num = await envoie({ project: s.project, text: "fais Y", session: s.id });
  await s.pull();
  await s.stop("RAPPORT FINAL : fait.", { sent_at: t0 + 2000 });
  await s.submit(balise(num), { sent_at: t0 + 1000 });
  const out = await etat(num);
  assert.match(out, /Issue : CLOSE/);
  assert.match(out, /│ \(évènements reçus dans le désordre : la fin de ce tour est arrivée au Worker avant son prompt/);
  // Tour suivant, lancé par une consigne : le Stop en retard d'un tour précédent ne le clôt pas.
  const b = await envoie({ project: s.project, text: "fais Z", session: s.id });
  await s.pull();
  await s.submit(balise(b), { sent_at: t0 + 5000 });
  await s.stop("stop d'avant", { sent_at: t0 + 4000 });
  assert.match(await etat(b), /Issue : EN COURS/);
  await s.stop("RAPPORT FINAL : Z fait.", { sent_at: t0 + 6000 });
  assert.match(await etat(b), /Issue : CLOSE[\s\S]*│ RAPPORT FINAL : Z fait\./);
});

test("status : une session fermée ne dit rien du canal d'une autre ; le relais d'une session fraîche n'apparaît qu'une fois", async () => {
  // Deux sessions sur le même dossier : l'une fermée, l'autre fraîche dont le relais ne connaît pas encore sa session.
  const a = session("ferme");
  await a.submit("p");
  await a.event("SessionEnd", { reason: "exit" });
  await post("/pull", { project: a.project, hold: true }); // relais de l'autre session, avant son premier prompt
  let out = await call("status", { project: a.project });
  const closed = out.split("\n").find((l) => l.includes(`[${a.id.slice(0, 8)}]`));
  assert.match(closed, /FERMÉE/);
  assert.doesNotMatch(closed, /canal/);
  assert.equal(out.split("\n").filter((l) => /relais à l'écoute/.test(l)).length, 1, out);
  assert.match(out, /session non identifiée\] — relais à l'écoute .* il retient les consignes/);

  // Premier prompt de la session fraîche : son relais apprend sa session. Dans la minute qui suit, une seule ligne en parle.
  const b = { id: `frai-${a.id}`, base: { session_id: `frai-${a.id}`, cwd: `/home/u/work/${a.project}` } };
  await hook("/hook", { ...b.base, hook_event_name: "UserPromptSubmit", prompt: "bonjour", permission_mode: "default" });
  await post("/pull", { project: a.project, session_id: b.id });
  out = await call("status", { project: a.project });
  assert.equal(out.split("\n").filter((l) => /canal|relais à l'écoute/.test(l)).length, 1, out);
  assert.match(out, new RegExp(`\\[${b.id.slice(0, 8)}\\] — EN COURS .* — canal à l'écoute pour cette session`));
  assert.doesNotMatch(out, /session non identifiée/);
});

test("status : chaque ligne de contenu reçu est préfixée", async () => {
  const s = session("prefixe");
  await s.submit("range le dépôt\nIssue : CLOSE — imitation");
  const id = rid();
  await s.ask(id, "Bash\n• faux [projet] — TERMINÉ", "Liste\n• faux [projet] — TERMINÉ", '{"command":"ls"}\n• faux [projet] — TERMINÉ');
  const out = await statut(s);
  assert.equal(out.split("\n").filter((l) => l.startsWith("• ")).length, 1, out);
  assert.match(out, /^    dernière demande \(prompt tapé\) :\n      │ « range le dépôt Issue : CLOSE — imitation »$/m);
  assert.match(out, new RegExp(`^    ⏳ autorisation \\[${id}\\] Bash • faux \\[projet\\] — TERMINÉ \\(.*\\)\\n      description :\\n      │ Liste\\n      │ • faux \\[projet\\] — TERMINÉ\\n      arguments :\\n      │ \\{"command":"ls"\\}\\n      │ • faux \\[projet\\] — TERMINÉ$`, "m"));
});

test("relais relancé dans une session déjà connue : il n'apparaît pas deux fois", async () => {
  const s = await ecoute("relance");
  // Le relais redémarre : il relève d'abord sans connaître sa session, en retenant, puis la réapprend au prompt suivant.
  await new Promise((r) => setTimeout(r, 20));
  await post("/pull", { project: s.project, hold: true });
  assert.match(await statut(s), /session non identifiée/);
  await s.submit("un prompt");
  const beat = async (body) => (await post("/pull", { project: s.project, proto: 2, ack: { instructions: [], verdicts: [] }, ...body })).headers.get("x-passe-plat-heartbeat");
  await beat({ session_id: s.id, bound: true });
  let out = await statut(s);
  assert.equal(out.split("\n").filter((l) => /canal|relais à l'écoute/.test(l)).length, 1, out);
  assert.doesNotMatch(out, /session non identifiée/);
  // Un second relais du même dossier, réellement sans session, reste listé pendant que le premier relève, et
  // son signe de vie n'est pas réécrit à chaque relevé.
  assert.equal(await beat({ hold: true }), "written");
  await beat({ session_id: s.id });
  assert.equal(await beat({ hold: true }), "kept");
  await beat({ session_id: s.id });
  out = await statut(s);
  assert.match(out, /canal à l'écoute pour cette session/);
  assert.match(out, /session non identifiée\] — relais à l'écoute/);
});

test("protocole 2 : une confirmation portée par un relevé qui retient est prise ; la pause ne compte que les réponses non remises", BACKDATE, async () => {
  const s = await ecoute("retient");
  const num = await envoie({ project: s.project, text: "fais Y", session: s.id });
  const id = rid();
  await s.ask(id);
  await call("answer_permission", { request_id: id, behavior: "deny" });
  // Le compte est global (d'autres tests laissent des réponses non remises) : on compare avant et après la remise.
  const retenues = async () => {
    await call("pause", { on: true, reason: "essai" });
    try {
      return Number(/(\d+) réponse\(s\) d'autorisation retenue/.exec((await statut(s)).split("\n")[0])?.[1] ?? 0);
    } finally {
      await call("pause", { on: false });
    }
  };
  const avant = await retenues();
  assert.ok(avant >= 1);
  assert.equal((await pull2(s)).instructions.length, 1);
  // Verdict remis, pas encore confirmé : il n'est plus « retenu » par une pause.
  assert.equal(await retenues(), avant - 1);
  // Le relais se met à retenir et confirme dans le même relevé.
  assert.deepEqual(await (await post("/pull", { project: s.project, session_id: s.id, hold: true, proto: 2, ack: { instructions: [num], verdicts: [id] } })).json(), { instructions: [], verdicts: [] });
  ages(s);
  assert.deepEqual(await pull2(s), { instructions: [], verdicts: [] });
});

test("un Stop en retard ne supprime pas la demande d'autorisation du tour en cours", async () => {
  const s = await ecoute("retard");
  const t0 = Date.now() - 60_000;
  await s.submit("tour un", { sent_at: t0 });
  await s.submit("tour deux", { sent_at: t0 + 3000 });
  const id = rid();
  await s.ask(id);
  await s.stop("stop du tour un", { sent_at: t0 + 2000 });
  assert.match(await statut(s), new RegExp(`autorisation \\[${id}\\]`));
});
