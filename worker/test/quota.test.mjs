// Quota : le signe de vie des relais n'est écrit que s'il a vieilli, et status tient dans un nombre constant de requêtes.
import { test } from "node:test";
import assert from "node:assert/strict";
import { balise, call, counted, post, rid, session } from "./helpers.mjs";

const beat = async (s, extra = {}) => (await post("/pull", { project: s.project, session_id: s.id, ...extra })).headers.get("x-passe-plat-heartbeat");

test("dix relevés en 60 s écrivent le signe de vie au plus trois fois ; un changement d'état s'écrit aussitôt", { timeout: 90_000 }, async () => {
  const s = session("quota");
  await s.submit("p");
  const seen = [];
  for (let i = 0; i < 10; i++) {
    seen.push(await beat(s, { proto: 2, ack: { instructions: [], verdicts: [] } }));
    if (i < 9) await new Promise((r) => setTimeout(r, 6000));
  }
  assert.equal(seen[0], "written", "le premier relevé crée la ligne");
  assert.ok(seen.filter((v) => v === "written").length <= 3, seen.join(","));
  assert.ok(seen.every((v) => v === "written" || v === "kept"), seen.join(","));
  // Le relais se met à retenir : c'est écrit tout de suite, sans attendre 25 s ; puis plus rien tant que rien ne change.
  assert.equal(await beat(s, { hold: true }), "written");
  assert.equal(await beat(s, { hold: true }), "kept");
  assert.equal(await beat(s), "written");
  assert.equal(await beat(s), "kept");
  // Le canal reste « à l'écoute » pour status entre deux écritures.
  assert.match((await counted("status", { project: s.project })).text, /canal à l'écoute pour cette session/);
});

test("status : nombre de requêtes D1 constant, 12 sessions listées puis « + N autres »", async () => {
  const mark = `q${Date.now().toString(36)}`;
  const count = async (n) => {
    const project = `${mark}-${n}`;
    for (let i = 0; i < n; i++) {
      const base = { session_id: `${mark}-${n}-${i}`, cwd: `/home/u/work/${project}` };
      await post("/hook", { ...base, hook_event_name: "UserPromptSubmit", prompt: `demande ${i}`, permission_mode: "default" });
      await post("/pull", { project, session_id: base.session_id });
      if (i % 2) await post("/permission-request", { project, session_id: base.session_id, request_id: "abcde", tool_name: "Bash", description: "d", input_preview: "{}" });
    }
    return { project, ...(await counted("status", { project })) };
  };
  const one = await count(1);
  const twenty = await count(20);
  assert.ok(one.queries <= 8, `1 session : ${one.queries}`);
  assert.ok(twenty.queries <= 8, `20 sessions : ${twenty.queries}`);
  assert.ok(twenty.queries - one.queries <= 1, "une requête de plus au-delà de douze sessions, pas une par session");
  const lines = twenty.text.split("\n");
  // Douze sessions listées ; les huit autres sont comptées, et les quatre d'entre elles qui ont une demande
  // d'autorisation en attente la montrent quand même.
  assert.equal(lines.filter((l) => /^• .* — (EN COURS|ARRÊT|TERMINÉ)/.test(l)).length, 12, twenty.text);
  assert.equal(lines.filter((l) => /^\+ 8 autres sessions plus anciennes dans les dernières 24 h/.test(l)).length, 1, twenty.text);
  assert.equal(lines.filter((l) => /^• .* — session non listée ci-dessus : 1 demande d'autorisation en attente$/.test(l)).length, 4, twenty.text);
  assert.equal(lines.filter((l) => /⏳ autorisation \[abcde\]/.test(l)).length, 10, twenty.text);
  // Les relais des sessions non listées ne deviennent pas des « relais sans ligne de session ».
  assert.doesNotMatch(twenty.text, /sans ligne de session/);
  // Les plus récentes d'abord.
  assert.match(lines[0], new RegExp(`\\[${`${mark}-20-19`.slice(0, 8)}`));
  // Tous projets confondus : même plafond.
  assert.ok((await counted("status", {})).queries <= 8);
});

test("status : 15 sessions, la treizième a une demande d'autorisation en attente : elle est affichée, en entier", async () => {
  const mark = `h${Date.now().toString(36)}`;
  const project = `${mark}-quinze`;
  const ids = [];
  // Créées de la plus ancienne à la plus récente : la troisième créée est la treizième de la liste, donc non listée.
  for (let i = 0; i < 15; i++) {
    const id = `${String(i).padStart(2, "0")}${mark}`;
    ids.push(id);
    await post("/hook", { session_id: id, cwd: `/home/u/work/${project}`, hook_event_name: "UserPromptSubmit", prompt: `demande ${i}`, permission_mode: "default" });
    await new Promise((r) => setTimeout(r, 5));
  }
  const treizieme = ids[2];
  const id = rid();
  const commande = `{"command":"rm -rf build && echo ${"x".repeat(300)} fin-de-commande"}`;
  await post("/permission-request", { project, session_id: treizieme, request_id: id, tool_name: "Bash", description: "Nettoie\nle dossier", input_preview: commande });
  // Une demande sans session, pour un projet dont aucune session n'a de ligne : affichée aussi.
  const seule = rid();
  await post("/permission-request", { project: `${mark}-sans-session`, request_id: seule, tool_name: "Write", description: "d", input_preview: "{}" });

  for (const args of [{ project }, {}]) {
    const out = await counted("status", args);
    assert.ok(out.queries <= 8, `${out.queries} requêtes`);
    const block = new RegExp(`^• ${project} \\[${treizieme.slice(0, 8)}\\] — session non listée ci-dessus : 1 demande d'autorisation en attente\\n    ⏳ autorisation \\[${id}\\] Bash \\(il y a \\d+ s\\)\\n      description :\\n      │ Nettoie\\n      │ le dossier\\n      arguments :\\n      │ (.*)$`, "m");
    const m = block.exec(out.text);
    assert.ok(m, out.text);
    assert.equal(m[1], commande, "les arguments en entier");
    // La session n'a pas de ligne d'état : elle n'est pas listée, seulement sa demande.
    assert.doesNotMatch(out.text, new RegExp(`\\[${treizieme.slice(0, 8)}\\] — EN COURS`));
  }
  const filtre = (await counted("status", { project })).text;
  assert.equal(filtre.split("\n").filter((l) => / — EN COURS /.test(l)).length, 12, filtre);
  assert.match(filtre, /^\+ 3 autres sessions plus anciennes/m);
  assert.doesNotMatch(filtre, new RegExp(seule), "le filtre par projet tient aussi pour ces demandes");
  assert.match((await counted("status", {})).text, new RegExp(`^• ${mark}-sans-session \\[session non identifiée\\] — session non listée ci-dessus : 1 demande d'autorisation en attente\\n    ⏳ autorisation \\[${seule}\\] Write`, "m"));
  // Répondue, elle n'attend plus : elle disparaît de status.
  await call("answer_permission", { request_id: id, behavior: "deny" });
  assert.doesNotMatch((await counted("status", { project })).text, new RegExp(id));
});

test("plafond de requêtes D1 de chaque outil : 12 au plus, hors l'attente de wait_for_instruction", async () => {
  const s = session("plafond");
  await s.submit("premier prompt");
  await s.stop("RAPPORT FINAL : prêt");
  await s.pull();
  const q = async (name, args) => {
    const r = await counted(name, args);
    assert.ok(r.queries <= 12, `${name} : ${r.queries} requêtes`);
    return r;
  };
  const sent = await q("send_instruction", { project: s.project, text: "fais Y", session: s.id, evidence: "normal" });
  const num = Number(/n° (\d+)/.exec(sent.text)[1]);
  await post("/pull", { project: s.project, session_id: s.id, proto: 2, ack: { instructions: [], verdicts: [] } });
  await s.submit(balise(num));
  const id = rid();
  await s.ask(id);
  await q("status", {});
  await q("status", { project: s.project });
  await q("wait_for_instruction", { instruction: num, max_seconds: 0 });
  await q("answer_permission", { request_id: id, behavior: "deny" });
  await s.stop("RAPPORT FINAL : fait.");
  await q("wait_for_instruction", { instruction: num, max_seconds: 0 });
  await q("last_report", { project: s.project });
  await q("evidence", { instruction: num });
  const m = Number(/n° (\d+)/.exec((await q("open_mission", { project: s.project, session: s.id, contract: "c" })).text)[1]);
  await q("send_instruction", { project: s.project, text: "suite", mission: m });
  await q("mission_status", { mission: m });
  await q("close_mission", { mission: m, verdict: "abandoned" });
  await q("journal", { project: s.project });
  await q("task_probe", { seconds: 1 });
});
