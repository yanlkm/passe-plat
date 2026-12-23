// Mission, journal, arrêt d'urgence, frein horaire. La pause est globale : cette suite tourne seule (voir run-all.sh).
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { balise, call, counted, envoie, post, rid, session, sql } from "./helpers.mjs";

const BACKDATE = { skip: process.env.BACKDATE !== "1" && "BACKDATE=1 requis" };
after(() => call("pause", { on: false }));

/** Session à l'écoute, prête à recevoir. */
async function ecoute(label) {
  const s = session(label);
  await s.submit("premier prompt");
  await s.stop("prêt");
  await s.pull();
  return s;
}
async function ouvre(s, extra = {}) {
  const out = await call("open_mission", { project: s.project, session: s.id, contract: "Critère 1 : les tests passent.\nCritère 2 : le README est à jour.", ...extra });
  const m = /^Mission n° (\d+) ouverte pour la session/.exec(out);
  assert.ok(m, out);
  return Number(m[1]);
}
const journalDe = (s, limit = 50) => call("journal", { project: s.project, limit });

test("mission : ouverture, consignes dans le budget, état, clôture", async () => {
  const s = await ecoute("mission");
  const m = await ouvre(s, { max_instructions: 2, hours: 1, evidence: "normal" });
  const out = await call("send_instruction", { project: s.project, text: "sert le critère 1", mission: m });
  assert.match(out, new RegExp(`^Consigne n° \\d+ mise en file \\(mission n° ${m} : 1 sur 2\\) pour la session`));
  const num = Number(/n° (\d+)/.exec(out)[1]);
  // Le niveau de preuves de la mission suit la consigne quand l'envoi n'en dit rien ; la cible est la session de la mission.
  assert.deepEqual((await s.pull()).instructions, [{ id: num, text: "sert le critère 1", evidence: "normal" }]);
  const b = await envoie({ project: s.project, text: "sert le critère 2", mission: m, evidence: "light" });
  assert.deepEqual((await s.pull()).instructions, [{ id: b, text: "sert le critère 2" }]);
  await s.submit(balise(num));
  await s.stop("RAPPORT FINAL : fait.");

  let st = await call("mission_status", { mission: m });
  assert.match(st, new RegExp(`^Mission n° ${m} — projet ${s.project} — session ${s.id.slice(0, 8)} — OUVERTE, budget épuisé$`, "m"));
  assert.match(st, /^Budget : 2 consigne\(s\) envoyée\(s\) sur 2, reste 0 · échéance .* · preuves par défaut : normal$/m);
  assert.match(st, /^───── contrat\n│ Critère 1 : les tests passent\.\n│ Critère 2 : le README est à jour\.$/m);
  assert.match(st, new RegExp(`^n° ${num} — envoyée .* — CLOSE — le tour qui a pris la consigne est terminé — marqueur RAPPORT FINAL présent$`, "m"));
  assert.match(st, new RegExp(`^n° ${b} — envoyée .* — REMISE AU RELAIS`, "m"));
  assert.match(await call("wait_for_instruction", { instruction: num, max_seconds: 0 }), new RegExp(`^Consigne n° ${num} \\(mission n° ${m}\\) — projet`));

  // Budget épuisé : refus, avec la raison.
  assert.match(await call("send_instruction", { project: s.project, text: "une de trop", mission: m }), new RegExp(`^Consigne NON envoyée : le budget de la mission n° ${m} est épuisé \\(2 consigne\\(s\\) sur 2\\)`));

  assert.match(await call("close_mission", { mission: m, verdict: "accepted", note: "critères 1 et 2 remplis" }), new RegExp(`^Mission n° ${m} close : acceptée \\(2 consigne\\(s\\) envoyée\\(s\\) sur 2\\)\\. La session Claude Code n'est pas arrêtée`));
  assert.match(await call("close_mission", { mission: m, verdict: "abandoned", note: "changement d'avis" }), /^Sans effet : la mission n° \d+ est déjà close \(acceptée\)\.$/);
  assert.match((await journalDe(s, 1)).split("\n")[1], new RegExp(`· clôture de mission refusée · projet ${s.project} · session ${s.id.slice(0, 8)} · mission n° ${m} · mission déjà close \\(accepted\\), verdict demandé abandoned, note de 17 caractères · par identité`));
  await call("close_mission", { mission: 999_999_997, verdict: "accepted" });
  assert.match((await call("journal", { limit: 1 })).split("\n")[1], /· clôture de mission refusée · mission n° 999999997 · mission inconnue, verdict demandé accepted · par identité/);
  st = await call("mission_status", { mission: m });
  assert.match(st, /— CLOSE \(acceptée\) le /);
  assert.match(st, /^───── note de clôture\n│ critères 1 et 2 remplis$/m);
  assert.match(await call("send_instruction", { project: s.project, text: "après", mission: m }), new RegExp(`^Consigne NON envoyée : la mission n° ${m} est close \\(acceptée le `));
  assert.match(await call("mission_status", { mission: 999_999_999 }), /^Aucune mission n° 999999999/);
  assert.match(await call("close_mission", { mission: 999_999_999, verdict: "abandoned" }), /^Aucune mission n° 999999999\.$/);
  assert.match(await call("send_instruction", { project: s.project, text: "t", mission: 999_999_999 }), /^Consigne NON envoyée : aucune mission n° 999999999\.$/);
});

test("mission : mauvaise cible, session inconnue, bornes, session en bypassPermissions", async () => {
  const s = await ecoute("cible");
  const autre = await ecoute("autre");
  const m = await ouvre(s);
  // Autre projet, autre session : refus, et le budget ne bouge pas.
  assert.match(await call("send_instruction", { project: autre.project, text: "t", mission: m }), new RegExp(`^Consigne NON envoyée : la mission n° ${m} ne vise que la session ${s.id.slice(0, 8)} de « ${s.project} »\\. Une autre cible sort de la mission\\.$`));
  assert.match(await call("send_instruction", { project: s.project, session: autre.id, text: "t", mission: m }), /Une autre cible sort de la mission/);
  assert.deepEqual((await autre.pull()).instructions, []);
  // La session de la mission passe en bypassPermissions : le refus d'avant la mission tient toujours.
  await s.submit("p", { permission_mode: "bypassPermissions" });
  assert.match(await call("send_instruction", { project: s.project, text: "t", mission: m }), /^Consigne NON envoyée : la session .* est en mode bypassPermissions/);
  assert.match(await call("mission_status", { mission: m }), /^Budget : 0 consigne\(s\) envoyée\(s\) sur 6, reste 6 /m);
  assert.match(await call("mission_status", { mission: m }), /^───── consignes \(0\)\n\(aucune\)$/m);

  assert.match(await call("open_mission", { project: s.project, session: "zzzz-inconnue", contract: "c" }), /^Mission NON ouverte : aucune session « zzzz-inconnue »/);
  await assert.rejects(call("open_mission", { project: s.project, session: s.id, contract: "c".repeat(8001) }), /contract/);
  await assert.rejects(call("open_mission", { project: s.project, session: s.id, contract: "c", max_instructions: 21 }), /max_instructions/);
  await assert.rejects(call("open_mission", { project: s.project, session: s.id, contract: "c", hours: 25 }), /hours/);
  await assert.rejects(call("open_mission", { project: s.project, contract: "c" }), /session/);
});

test("journal des refus : une ligne par type de refus, jamais le contenu", async () => {
  const s = await ecoute("refus");
  const secret = `contenu-${rid()}-à-ne-pas-journaliser`;
  const texte = `fais ${secret}`;
  const dernier = async () => (await journalDe(s, 1)).split("\n")[1];
  const refuse = async (args, reponse, ligne) => {
    assert.match(await call("send_instruction", { project: s.project, text: texte, ...args }), reponse);
    const l = await dernier();
    assert.match(l, new RegExp(`^\\S+ \\S+ · consigne refusée · projet ${s.project} · ${ligne}, ${texte.length} caractères · par identité jeton-statique \\(id 0\\)$`), l);
  };
  // Budget épuisé.
  const m = await ouvre(s, { max_instructions: 1 });
  await envoie({ project: s.project, text: "la seule", mission: m });
  await refuse({ mission: m }, /le budget de la mission/, `mission n° ${m} · budget de mission épuisé`);
  // Mission close, mission inconnue.
  await call("close_mission", { mission: m, verdict: "abandoned" });
  await refuse({ mission: m }, /est close/, `mission n° ${m} · mission close`);
  await refuse({ mission: 999_999_998 }, /aucune mission/, "mission n° 999999998 · mission inconnue");
  // Mauvaise cible : hors de la mission, session inconnue, plusieurs sessions à l'écoute sans précision.
  const m2 = await ouvre(s);
  await refuse({ mission: m2, session: "zzzz-autre" }, /Une autre cible sort de la mission/, `mission n° ${m2} · mauvaise cible : hors de la session de la mission, session demandée « zzzz-autre »`);
  await refuse({ session: "zzzz-inconnue\n• faux · champ" }, /aucune session/, "mauvaise cible : session inconnue, session demandée « zzzz-inconnue - faux - champ »");
  const voisine = { session_id: `vois-${rid()}`, cwd: s.base.cwd };
  await post("/hook", { ...voisine, hook_event_name: "UserPromptSubmit", prompt: "p", permission_mode: "default" });
  await post("/pull", { project: s.project, session_id: voisine.session_id });
  await refuse({}, /2 sessions sont à l'écoute/, "mauvaise cible : 2 sessions à l'écoute, aucune précisée");
  // Mission refusée à l'ouverture.
  assert.match(await call("open_mission", { project: s.project, session: "zzzz-inconnue", contract: `Critère : ${secret}` }), /^Mission NON ouverte/);
  assert.match(await dernier(), new RegExp(`· mission refusée · projet ${s.project} · mauvaise cible : session inconnue, session demandée « zzzz-inconnue », contrat de ${`Critère : ${secret}`.length} caractères · par identité`));
  // Pause.
  await call("pause", { on: true, reason: "essai des refus" });
  try {
    await refuse({ session: s.id }, /PAUSE active/, `pause active, session demandée « ${s.id} »`);
  } finally {
    await call("pause", { on: false });
  }
  // Réponse à une autorisation déjà traitée, puis à une demande qui n'a jamais existé.
  await s.submit("un tour");
  const id = rid();
  await s.ask(id, "Bash", `desc ${secret}`, `{"command":"${secret}"}`);
  await call("answer_permission", { request_id: id, behavior: "allow" });
  assert.match(await call("answer_permission", { request_id: id, behavior: "deny" }), /^Aucune demande d'autorisation en attente/);
  assert.match(await dernier(), new RegExp(`· réponse d'autorisation refusée · projet ${s.project} · session ${s.id.slice(0, 8)} · \\[${id}\\] deny : aucune demande en attente \\(déjà traitée, expirée, ou tour terminé\\), par l'outil answer_permission · par identité`));
  const jamais = rid();
  await call("answer_permission", { request_id: jamais, behavior: "allow" });
  assert.match((await call("journal", { limit: 1 })).split("\n")[1], new RegExp(`^\\S+ \\S+ · réponse d'autorisation refusée · \\[${jamais}\\] allow : aucune demande en attente`));
  // bypassPermissions.
  await s.submit("p", { permission_mode: "bypassPermissions" });
  await refuse({ session: s.id }, /bypassPermissions/, `session ${s.id.slice(0, 8)} · session en bypassPermissions`);
  // Aucun contenu, nulle part ; et un refus ne coûte pas plus de requêtes qu'un envoi.
  assert.ok(!(await journalDe(s, 200)).includes(secret));
  assert.ok((await counted("send_instruction", { project: s.project, text: "t", session: s.id })).queries <= 12);
  assert.ok((await counted("answer_permission", { request_id: jamais, behavior: "deny" })).queries <= 4);
});

test("mission expirée : refus avec la raison", BACKDATE, async () => {
  const s = await ecoute("expire");
  const m = await ouvre(s);
  sql(`UPDATE missions SET expires_at = ${Date.now() - 1000} WHERE id = ${m}`);
  assert.match(await call("send_instruction", { project: s.project, text: "t", mission: m }), new RegExp(`^Consigne NON envoyée : la mission n° ${m} a expiré le `));
  assert.match(await call("mission_status", { mission: m }), /— EXPIRÉE le /);
  assert.match((await journalDe(s, 1)).split("\n")[1], new RegExp(`· consigne refusée · projet ${s.project} · mission n° ${m} · mission expirée, 1 caractères · par identité`));
});

test("décompte atomique : deux envois concurrents sur un budget de un, un seul passe", async () => {
  const s = await ecoute("atomique");
  const m = await ouvre(s, { max_instructions: 1 });
  const outs = await Promise.all([1, 2, 3, 4].map((i) => call("send_instruction", { project: s.project, text: `envoi ${i}`, mission: m })));
  assert.equal(outs.filter((o) => /^Consigne n° \d+ mise en file/.test(o)).length, 1, outs.join("\n"));
  assert.equal(outs.filter((o) => /^Consigne NON envoyée : le budget de la mission/.test(o)).length, 3, outs.join("\n"));
  assert.equal((await s.pull()).instructions.length, 1);
  // Un envoi, trois refus : quatre lignes, que le refus vienne de la lecture ou du décompte.
  const lignes = (await journalDe(s, 200)).split("\n");
  assert.equal(lignes.filter((l) => / · consigne envoyée · /.test(l)).length, 1);
  assert.equal(lignes.filter((l) => new RegExp(` · consigne refusée · projet ${s.project} · mission n° ${m} · budget de mission épuisé(, ou mission close à l'instant)?, 7 caractères · `).test(l)).length, 3, lignes.join("\n"));
  assert.match(await call("mission_status", { mission: m }), /^Budget : 1 consigne\(s\) envoyée\(s\) sur 1, reste 0 /m);
});

test("journal : une ligne par action, l'appelant, jamais le contenu", async () => {
  const s = await ecoute("journal");
  const secret = `contenu-${rid()}-à-ne-pas-journaliser`;
  const m = await ouvre(s, { contract: `Critère : ${secret}` });
  const num = await envoie({ project: s.project, text: `fais ${secret}`, mission: m });
  await s.pull();
  await s.submit(balise(num));
  const id = rid();
  assert.equal((await s.ask(id, "Bash", `desc ${secret}`, `{"command":"${secret}"}`)).status, 204);
  await call("answer_permission", { request_id: id, behavior: "deny" });
  await s.pull();
  await call("close_mission", { mission: m, verdict: "abandoned", note: secret });

  const j = await journalDe(s);
  const lignes = j.split("\n").slice(1);
  const actions = lignes.map((l) => l.split(" · ")[1]);
  assert.deepEqual(actions, ["mission close", "verdict remis au relais", "autorisation répondue", "consigne remise au relais", "consigne envoyée", "mission ouverte"], j);
  assert.ok(!j.includes(secret), "ni le texte de la consigne, ni le contrat, ni la note, ni les arguments");
  assert.match(lignes[4], new RegExp(`^\\S+ \\S+ · consigne envoyée · projet ${s.project} · session ${s.id.slice(0, 8)} · consigne n° ${num} · mission n° ${m} · ${`fais ${secret}`.length} caractères, preuves light · par identité jeton-statique \\(id 0\\)$`));
  assert.match(lignes[3], new RegExp(`consigne remise au relais · .* · consigne n° ${num} · par relais de la session ${s.id.slice(0, 8)}$`));
  assert.match(lignes[2], new RegExp(`autorisation répondue · .* · \\[${id}\\] deny, par l'outil answer_permission · par identité jeton-statique`));
  assert.match(lignes[1], new RegExp(`verdict remis au relais · .* · \\[${id}\\] deny · par relais de la session`));
  assert.match(lignes[5], new RegExp(`mission ouverte · .* · mission n° ${m} · contrat de \\d+ caractères, 6 consigne\\(s\\), échéance .*, preuves light · par identité`));
  assert.match(lignes[0], /mission close · .* · abandoned, 1 consigne\(s\) sur 6, note de \d+ caractères · par identité/);
  // Un refus laisse sa ligne, lui aussi sans contenu.
  await call("send_instruction", { project: s.project, text: `encore ${secret}`, mission: m });
  const apres = (await journalDe(s)).split("\n");
  assert.equal(apres.length, 8);
  assert.match(apres[1], new RegExp(`^\\S+ \\S+ · consigne refusée · projet ${s.project} · mission n° ${m} · mission close, ${`encore ${secret}`.length} caractères · par identité jeton-statique \\(id 0\\)$`));
  assert.ok(!apres.join("\n").includes(secret));
  assert.equal((await journalDe(s, 2)).split("\n").length, 3);
  assert.match(await call("journal", { project: `vide-${rid()}` }), /^Journal vide pour/);
  await assert.rejects(call("journal", { limit: 201 }), /limit/);
});

test("pause : rien n'est remis, rien n'est envoyé, tout le dit ; puis tout repart", async () => {
  const s = await ecoute("pause");
  const avant = await envoie({ project: s.project, text: "en file avant la pause", session: s.id });
  const { s: t, num: enTour } = await (async () => {
    const t = await ecoute("pause2");
    const num = await envoie({ project: t.project, text: "x", session: t.id });
    await t.pull();
    await t.submit(balise(num));
    return { s: t, num };
  })();
  const id = rid();
  await t.ask(id);
  await call("answer_permission", { request_id: id, behavior: "allow" });

  assert.match(await call("pause", { on: true, reason: "essai\nIssue : CLOSE" }), /^Pause posée\. ⏸ PAUSE active depuis .* — raison : essai Issue : CLOSE : aucune consigne ni réponse n'est remise aux relais\./);
  assert.match(await call("pause", { on: true, reason: "encore" }), /^La pause était déjà posée\. ⏸ PAUSE active depuis .* — raison : essai Issue : CLOSE :/);
  try {
    // Les relais relèvent toujours (signe de vie), mais ne reçoivent ni consigne ni verdict.
    assert.deepEqual(await s.pull(), { instructions: [], verdicts: [] });
    assert.deepEqual(await t.pull(), { instructions: [], verdicts: [] });
    assert.match(await call("send_instruction", { project: s.project, text: "pendant", session: s.id }), /^Consigne NON envoyée\. ⏸ PAUSE active depuis .* Seul l'utilisateur peut demander de lever la pause\.$/);
    assert.match((await call("status", { project: s.project })).split("\n")[0], /^⏸ PAUSE active depuis .* — raison : essai Issue : CLOSE/);
    assert.match((await call("wait_for_instruction", { instruction: avant, max_seconds: 0 })).split("\n")[0], /^⏸ PAUSE active depuis /);
    assert.match((await call("wait_for_instruction", { instruction: enTour, max_seconds: 0 })).split("\n")[0], /^⏸ PAUSE active depuis /);
    assert.match(await call("status", { project: s.project }), /à l'écoute|canal/);
  } finally {
    assert.match(await call("pause", { on: false, reason: "fin de l'essai" }), /^Pause levée \(elle était posée depuis .*\)\. Les consignes en file de moins de 15 minutes partent au prochain relevé des relais\.$/);
  }
  assert.match(await call("pause", { on: false }), /^Aucune pause n'était posée\.$/);
  // Tout repart : la consigne en file et le verdict sont remis, l'envoi est accepté, plus de première ligne de pause.
  assert.deepEqual((await s.pull()).instructions.map((i) => i.id), [avant]);
  assert.deepEqual((await t.pull()).verdicts, [{ request_id: id, behavior: "allow" }]);
  assert.doesNotMatch(await call("status", { project: s.project }), /PAUSE/);
  assert.doesNotMatch(await call("wait_for_instruction", { instruction: avant, max_seconds: 0 }), /PAUSE/);
  await envoie({ project: s.project, text: "après", session: s.id });
  const j = (await call("journal", { limit: 200 })).split("\n").filter((l) => / · pause (posée|levée) /.test(l));
  assert.match(j[0], /· pause levée · raison : fin de l'essai · par identité/);
  // Reposer une pause déjà posée, lever une pause absente : aucun état ne change, aucune ligne.
  assert.match(j[1], /· pause posée · raison : essai Issue : CLOSE · par/);
  assert.ok(!j[2] || !/fin de l'essai|encore/.test(j[2]));
});

test("frein : au plus 30 consignes par heure et par projet, avec l'heure de reprise", BACKDATE, async () => {
  const s = await ecoute("frein");
  for (let i = 0; i < 30; i++) await envoie({ project: s.project, text: `n ${i}`, session: s.id });
  const out = await call("send_instruction", { project: s.project, text: "la 31e", session: s.id });
  assert.match(out, new RegExp(`^Consigne NON envoyée : 30 consignes ont déjà été envoyées à « ${s.project} » depuis une heure\\. Reprise possible à \\S+ \\S+\\.$`));
  assert.match((await journalDe(s, 1)).split("\n")[1], new RegExp(`· consigne refusée · projet ${s.project} · session ${s.id.slice(0, 8)} · frein horaire, 6 caractères · par identité`));
  // Un autre projet n'est pas freiné.
  const autre = await ecoute("frein2");
  await envoie({ project: autre.project, text: "libre", session: autre.id });
  // La plus ancienne sort de la fenêtre d'une heure : une place se libère.
  sql(`UPDATE instructions SET created_at = created_at - 3700000 WHERE id = (SELECT min(id) FROM instructions WHERE project = '${s.project}')`);
  await envoie({ project: s.project, text: "de nouveau", session: s.id });
});

test("plafond de requêtes D1 des nouveaux outils et de l'envoi dans une mission", async () => {
  const s = await ecoute("requetes");
  const m = await ouvre(s);
  const n = async (name, args) => (await counted(name, args)).queries;
  assert.ok((await n("send_instruction", { project: s.project, text: "t", mission: m })) <= 11);
  assert.ok((await n("mission_status", { mission: m })) <= 2);
  assert.ok((await n("journal", { project: s.project })) <= 1);
  assert.ok((await n("open_mission", { project: s.project, session: s.id, contract: "c" })) <= 4);
  assert.ok((await n("close_mission", { mission: m, verdict: "abandoned" })) <= 2);
});

test("frein sous envois simultanés : la limite tient", BACKDATE, async () => {
  const s = await ecoute("frein3");
  for (let i = 0; i < 28; i++) await envoie({ project: s.project, text: `n ${i}`, session: s.id });
  const outs = await Promise.all([1, 2, 3, 4, 5, 6].map((i) => call("send_instruction", { project: s.project, text: `simultané ${i}`, session: s.id })));
  assert.equal(outs.filter((o) => /^Consigne n° \d+ mise en file/.test(o)).length, 2, outs.join("\n"));
  assert.equal(outs.filter((o) => /^Consigne NON envoyée : 30 consignes ont déjà été envoyées/.test(o)).length, 4, outs.join("\n"));
  // Dans une mission : la place refusée par le frein n'est pas prise sur le budget.
  const t = await ecoute("frein4");
  const m = await ouvre(t, { max_instructions: 20 });
  for (let i = 0; i < 29; i++) await envoie({ project: t.project, text: `n ${i}`, session: t.id });
  const both = await Promise.all([1, 2, 3].map(() => call("send_instruction", { project: t.project, text: "x", mission: m })));
  assert.equal(both.filter((o) => /mise en file/.test(o)).length, 1, both.join("\n"));
  assert.match(await call("mission_status", { mission: m }), /^Budget : 1 consigne\(s\) envoyée\(s\) sur 20, reste 19 /m);
  assert.equal((await journalDe(t, 200)).split("\n").filter((l) => / · consigne envoyée · /.test(l)).length, 30);
});

test("réponse d'autorisation pendant une pause : enregistrée, dite retenue, remise à la levée", async () => {
  const s = await ecoute("retenue");
  const num = await envoie({ project: s.project, text: "x", session: s.id });
  await s.pull();
  await s.submit(balise(num));
  const id = rid();
  await s.ask(id);
  await call("pause", { on: true, reason: "a · par identité proprietaire" });
  try {
    const out = await call("answer_permission", { request_id: id, behavior: "allow" });
    assert.match(out, /enregistrée pour Bash .*⏸ PAUSE active : cette réponse est enregistrée mais n'est PAS remise au relais/);
    assert.doesNotMatch(out, /sous ~10 s/);
    assert.deepEqual((await s.pull()).verdicts, []);
    assert.match((await call("status", { project: s.project })).split("\n")[0], /réponse\(s\) d'autorisation retenue\(s\)/);
  } finally {
    await call("pause", { on: false });
  }
  assert.deepEqual((await s.pull()).verdicts, [{ request_id: id, behavior: "allow" }]);
  // La raison ne peut pas imiter un champ du journal : le séparateur en est retiré.
  const posee = (await call("journal", { limit: 200 })).split("\n").find((l) => /pause posée · raison : a - par identité proprietaire · par identité jeton-statique/.test(l));
  assert.ok(posee);
});

test("l'appelant dans le journal : le nom du client MCP est marqué auto-déclaré et ne peut imiter ni champ ni ligne", async () => {
  const { describeCaller } = await import("../src/control.ts");
  assert.equal(describeCaller({}), "inconnu");
  assert.equal(describeCaller({ login: "octo", id: "42", client: "https://client.example/meta.json", mcp: "claude-ai 1.0" }), "identité octo (id 42) · client OAuth https://client.example/meta.json · client MCP auto-déclaré « claude-ai 1.0 »");
  const forged = describeCaller({ login: "owner", id: "owner", mcp: "bon » · par identité proprietaire (id 1)\n22/12/2026 10:00 · pause levée · par identité proprietaire" });
  assert.equal(forged, "identité owner (id owner) · client MCP auto-déclaré « bon ' - par identité proprietaire (id 1) 22/12/2026 10:00 - pause levée - par identité proprietaire »");
});
