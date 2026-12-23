// Corrections de revue, lot 1 : les cas qui vieillissent des lignes ou posent un déclencheur SQL dans la base
// locale (`wrangler d1 execute`). Seconde passe de run-all.sh : un fichier à la fois.
import { test } from "node:test";
import assert from "node:assert/strict";
import { call, envoie, post, run, session, sql } from "./helpers.mjs";

const BACKDATE = { skip: process.env.BACKDATE !== "1" && "BACKDATE=1 requis" };
const etat = (instruction) => call("wait_for_instruction", { instruction, max_seconds: 0 });
const statut = (s) => call("status", { project: s.project });
const pull2 = async (s, instructions = [], verdicts = []) => (await post("/pull", { project: s.project, session_id: s.id, proto: 2, ack: { instructions, verdicts } })).json();
const IN_TURN = "remise en plein tour, où Claude Code la présente comme un message externe sans l'exécuter \\(comportement observé\\) ; la renvoyer une fois le tour clos";

test("consigne confirmée pendant un tour, jamais prise en charge : après le Stop, la raison donnée est la bonne", BACKDATE, async () => {
  const s = session("tourclos");
  await s.submit("un long travail");
  await pull2(s);
  const num = await envoie({ project: s.project, text: "ensuite", session: s.id });
  assert.deepEqual((await pull2(s)).instructions.map((i) => i.id), [num]);
  await pull2(s, [num]);
  await s.stop("fin du long travail");
  // Dans les 90 s qui suivent le Stop : le libellé d'avant.
  assert.match(await etat(num), /^Issue : REMISE AU RELAIS il y a \d+ s, pas encore prise en charge$/m);
  const old = Date.now() - 100_000;
  sql(`UPDATE instructions SET delivered_at = ${old} WHERE id = ${num}; UPDATE sessions SET stopped_at = ${old}, updated_at = ${old} WHERE session_id = '${s.id}'`);
  const out = await etat(num);
  assert.match(out, new RegExp(`^Issue : PROBABLEMENT PERDUE — remise au relais il y a 2 min, jamais prise en charge : ${IN_TURN}$`, "m"));
  assert.doesNotMatch(out, /session lancée sans le canal/);
  const st = await statut(s);
  assert.match(st, new RegExp(`consigne n° ${num} remise au relais il y a 2 min : probablement perdue : ${IN_TURN} — `));
  assert.doesNotMatch(st, /session lancée sans le canal/);

  // Hors de ce cas (remise à une session à l'arrêt, confirmée, jamais prise) : les deux libellés d'avant, mot pour mot.
  const r = session("arretee");
  await r.submit("p");
  await r.stop("ok");
  await pull2(r);
  const n2 = await envoie({ project: r.project, text: "t", session: r.id });
  await pull2(r);
  await pull2(r, [n2]);
  sql(`UPDATE instructions SET delivered_at = ${old} WHERE id = ${n2}; UPDATE sessions SET stopped_at = ${old}, updated_at = ${old} WHERE session_id = '${r.id}'`);
  assert.match(await etat(n2), /^Issue : PROBABLEMENT PERDUE — remise au relais il y a 2 min, jamais prise en charge \(session lancée sans le canal \?\)$/m);
  assert.match(await statut(r), new RegExp(`consigne n° ${n2} remise au relais il y a 2 min : probablement perdue \\(session lancée sans le canal \\?\\) — `));
  // Un tour commence ensuite sans la prendre : « elle la lira à la fin du tour », comme avant.
  await r.submit("un tour en cours");
  assert.match(await etat(n2), /^Issue : REMISE AU RELAIS il y a 2 min, pas encore prise en charge : la session travaille, elle la lira à la fin du tour$/m);
  assert.match(await statut(r), new RegExp(`consigne n° ${n2} remise au relais il y a 2 min : en file, lue à la fin du tour`));
});

test("mission : si l'insertion de la consigne échoue, le budget est rendu", BACKDATE, async () => {
  const s = session("rendu");
  await s.submit("premier prompt");
  await s.stop("prêt");
  await s.pull();
  const opened = await call("open_mission", { project: s.project, session: s.id, contract: "Critère : les tests passent.", max_instructions: 2 });
  const m = Number(/^Mission n° (\d+) ouverte/.exec(opened)[1]);
  // Le journal est dans le même lot que la consigne : son refus annule l'insertion. Le déclencheur ne vise que ce projet.
  const trigger = `essai_rendu_${run}`;
  sql(`CREATE TRIGGER ${trigger} BEFORE INSERT ON journal WHEN NEW.project = '${s.project}' AND NEW.action = 'consigne envoyée' BEGIN SELECT RAISE(ABORT, 'essai : journal refusé'); END`);
  try {
    await assert.rejects(call("send_instruction", { project: s.project, text: "sert le critère", mission: m }));
    assert.match(await call("mission_status", { mission: m }), /^Budget : 0 consigne\(s\) envoyée\(s\) sur 2, reste 2 /m);
    assert.match(await call("mission_status", { mission: m }), /^───── consignes \(0\)$/m);
  } finally {
    sql(`DROP TRIGGER IF EXISTS ${trigger}`);
  }
  assert.match(await call("send_instruction", { project: s.project, text: "sert le critère", mission: m }), new RegExp(`^Consigne n° \\d+ mise en file \\(mission n° ${m} : 1 sur 2\\)`));
});
