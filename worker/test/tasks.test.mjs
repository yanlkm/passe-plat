// Extension MCP Tasks (io.modelcontextprotocol/tasks, révision 2026-07-28) : l'outil task_probe de bout en bout.
//   RELAY_URL=http://127.0.0.1:8787 MCP_TOKEN=... node --test test/tasks.test.mjs
// BACKDATE=1 (local seulement) : active le test d'expiration, qui vieillit une ligne via `wrangler d1 execute --local`.
import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { setTimeout as sleep } from "node:timers/promises";
import { DECLARES_TASKS, TASKS_EXTENSION, TOOLS, rpc, rpc2026, toolNames } from "./mcp-client.mjs";
import { URL_ } from "./helpers.mjs";

const MCP = process.env.MCP_TOKEN ?? "test-mcp-token";

const probe = (args, caps) => rpc2026(URL_, MCP, "tools/call", { name: "task_probe", arguments: args }, caps, "task_probe");
const get = (taskId, caps) => rpc2026(URL_, MCP, "tasks/get", { taskId }, caps, taskId);
const update = (taskId, inputResponses, caps) => rpc2026(URL_, MCP, "tasks/update", { taskId, inputResponses }, caps, taskId);
const cancel = (taskId, caps) => rpc2026(URL_, MCP, "tasks/cancel", { taskId }, caps, taskId);

/** Crée une tâche et vérifie la forme de l'annonce : c'est le résultat de tools/call lui-même, à plat. */
async function create(args) {
  const { http, result, error } = await probe(args);
  assert.equal(http, 200);
  assert.equal(error, undefined);
  assert.equal(result.resultType, "task");
  assert.match(result.taskId, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  assert.equal(result.ttlMs, 600000);
  assert.equal(result.pollIntervalMs, 5000);
  assert.ok(!Number.isNaN(Date.parse(result.createdAt)) && !Number.isNaN(Date.parse(result.lastUpdatedAt)));
  assert.equal(result.isError, undefined);
  // Ajouté par le SDK à tout résultat de tools/call sans contenu : hors spécification, toléré par les schémas officiels.
  assert.deepEqual(result.content, []);
  return result;
}
/** tasks/get réussi : toujours `resultType: "complete"`, quel que soit le statut de la tâche. */
async function view(taskId) {
  const { http, result, error } = await get(taskId);
  assert.equal(error, undefined, JSON.stringify(error));
  assert.equal(http, 200);
  assert.equal(result.resultType, "complete");
  assert.equal(result.taskId, taskId);
  return result;
}
const ack = (r) => {
  assert.equal(r.error, undefined, JSON.stringify(r.error));
  assert.equal(r.result.resultType, "complete");
  assert.equal(r.result.taskId, undefined, "un accusé ne porte pas la tâche");
};
const notFound = (r) => {
  assert.equal(r.result, undefined);
  assert.equal(r.error.code, -32602);
  assert.match(r.error.message, /Task not found/);
};
const missingCapability = (r) => {
  assert.equal(r.result, undefined);
  assert.equal(r.error.code, -32021);
  assert.deepEqual(r.error.data, { requiredCapabilities: { extensions: { [TASKS_EXTENSION]: {} } } });
};
const duration = (text) => Number(/Durée réelle[^:]*: (\d+,\d) s/.exec(text)[1].replace(",", "."));

test("découverte : l'extension est annoncée par server/discover et par initialize", async () => {
  const d = await rpc2026(URL_, MCP, "server/discover", {}, {});
  assert.equal(d.http, 200);
  assert.deepEqual(d.result.supportedVersions, ["2026-07-28"]);
  assert.deepEqual(d.result.capabilities.extensions, { [TASKS_EXTENSION]: {} });
  assert.equal(d.result.resultType, "complete");
  const i = await rpc(URL_, MCP, "initialize", { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "test", version: "0" } });
  assert.deepEqual(i.capabilities.extensions, { [TASKS_EXTENSION]: {} });
});

test("la liste des outils garde les quatre d'origine, avec task_probe en plus, dans les deux révisions", async () => {
  assert.deepEqual(await toolNames(URL_, MCP), TOOLS);
  const modern = await rpc2026(URL_, MCP, "tools/list", {}, {});
  assert.deepEqual(modern.result.tools.map((t) => t.name).sort(), TOOLS);
  const tool = modern.result.tools.find((t) => t.name === "task_probe");
  assert.deepEqual(Object.keys(tool.inputSchema.properties).sort(), ["ask", "seconds"]);
  assert.equal(tool.execution, undefined, "la révision 2026-07-28 n'a pas de déclaration de tâche par outil");
});

test("client qui déclare l'extension : création, sondage « working », puis « completed » avec la durée réelle", async () => {
  const t = await create({ seconds: 2 });
  assert.equal(t.status, "working");
  const early = await view(t.taskId);
  assert.equal(early.status, "working");
  assert.equal(early.result, undefined);
  assert.equal(early.inputRequests, undefined);
  assert.equal(early.createdAt, t.createdAt);
  await sleep(2200);
  const done = await view(t.taskId);
  assert.equal(done.status, "completed");
  assert.equal(done.result.isError, false);
  assert.equal(done.result.content.length, 1);
  const text = done.result.content[0].text;
  assert.match(text, /Durée demandée : 2 s\./);
  assert.ok(duration(text) >= 2 && duration(text) < 10, text);
  assert.doesNotMatch(text, /Réponse à la question/);
  assert.ok(Date.parse(done.lastUpdatedAt) > Date.parse(done.createdAt));
  // La fin n'est datée qu'une fois : un sondage ultérieur rend le même résultat.
  await sleep(300);
  assert.deepEqual((await view(t.taskId)).result, done.result);
});

test("ask : « input_required » avec une question oui/non, fin seulement après la réponse reçue par tasks/update", async () => {
  const t = await create({ seconds: 1, ask: true });
  assert.equal(t.status, "input_required");
  assert.equal(t.inputRequests, undefined, "l'annonce ne porte pas la question : elle se lit par tasks/get");
  const asked = await view(t.taskId);
  assert.equal(asked.status, "input_required");
  assert.deepEqual(Object.keys(asked.inputRequests), ["confirm"]);
  const q = asked.inputRequests.confirm;
  assert.equal(q.method, "elicitation/create");
  assert.equal(q.params.mode, "form");
  assert.ok(q.params.message.length > 0);
  assert.deepEqual(q.params.requestedSchema, {
    type: "object",
    properties: { confirm: { type: "boolean", title: "Confirmer", description: "true : oui ; false : non." } },
    required: ["confirm"],
  });

  // L'échéance passe sans réponse : la tâche ne se termine pas.
  await sleep(1300);
  assert.equal((await view(t.taskId)).status, "input_required");
  // Clé jamais émise, puis réponse inexploitable : accusées, sans effet.
  ack(await update(t.taskId, { autre: { action: "accept", content: { confirm: true } } }));
  ack(await update(t.taskId, { confirm: { action: "accept", content: { confirm: "oui" } } }));
  ack(await update(t.taskId, { confirm: { action: "accept" } }));
  assert.equal((await view(t.taskId)).status, "input_required");

  ack(await update(t.taskId, { confirm: { action: "accept", content: { confirm: false } } }));
  // Une seconde réponse à la même question est ignorée.
  ack(await update(t.taskId, { confirm: { action: "accept", content: { confirm: true } } }));
  const done = await view(t.taskId);
  assert.equal(done.status, "completed");
  assert.equal(done.inputRequests, undefined);
  assert.match(done.result.content[0].text, /Réponse à la question : non \(reçue \d+,\d s après la création\)/);
  assert.ok(duration(done.result.content[0].text) >= 1.3);
});

test("ask : après une réponse rapide, la tâche reste « working » jusqu'à l'échéance ; « oui » et un refus sont cités", async () => {
  const t = await create({ seconds: 2, ask: true });
  ack(await update(t.taskId, { confirm: { action: "accept", content: { confirm: true } } }));
  const mid = await view(t.taskId);
  assert.equal(mid.status, "working");
  assert.equal(mid.inputRequests, undefined);
  await sleep(2200);
  assert.match((await view(t.taskId)).result.content[0].text, /Réponse à la question : oui/);

  const d = await create({ seconds: 0, ask: true });
  ack(await update(d.taskId, { confirm: { action: "decline" } }));
  assert.match((await view(d.taskId)).result.content[0].text, /Réponse à la question : question déclinée/);
  const c = await create({ seconds: 0, ask: true });
  ack(await update(c.taskId, { confirm: { action: "cancel" } }));
  assert.match((await view(c.taskId)).result.content[0].text, /Réponse à la question : question abandonnée/);
});

test("ask sans elicitation déclarée : la tâche est créée sans question, et le résultat le dit", async () => {
  const caps = { extensions: { [TASKS_EXTENSION]: {} } };
  const { result } = await probe({ seconds: 0, ask: true }, caps);
  assert.equal(result.resultType, "task");
  assert.equal(result.status, "working");
  const done = await view(result.taskId);
  assert.equal(done.status, "completed");
  assert.match(done.result.content[0].text, /Question demandée mais non posée/);
  // Un client qui ne déclare que l'elicitation par URL ne reçoit pas de formulaire non plus.
  const url = await probe({ seconds: 0, ask: true }, { ...caps, elicitation: { url: {} } });
  assert.equal(url.result.status, "working");
  const both = await probe({ seconds: 0, ask: true }, { ...caps, elicitation: { form: {}, url: {} } });
  assert.equal(both.result.status, "input_required");
  await cancel(both.result.taskId);
});

test("tasks/cancel : annule une tâche en cours ou en attente de réponse, sans effet sur une tâche terminée", async () => {
  const t = await create({ seconds: 60 });
  ack(await cancel(t.taskId));
  const gone = await view(t.taskId);
  assert.equal(gone.status, "cancelled");
  assert.equal(gone.result, undefined);
  ack(await cancel(t.taskId)); // deux fois : même accusé
  await sleep(50);
  assert.equal((await view(t.taskId)).lastUpdatedAt, gone.lastUpdatedAt);

  const a = await create({ seconds: 0, ask: true });
  ack(await cancel(a.taskId));
  assert.equal((await view(a.taskId)).status, "cancelled");
  // Une réponse arrivée après l'annulation ne ranime pas la tâche.
  ack(await update(a.taskId, { confirm: { action: "accept", content: { confirm: true } } }));
  const still = await view(a.taskId);
  assert.equal(still.status, "cancelled");
  assert.equal(still.inputRequests, undefined);

  const d = await create({ seconds: 0 });
  assert.equal((await view(d.taskId)).status, "completed");
  ack(await cancel(d.taskId));
  assert.equal((await view(d.taskId)).status, "completed");
});

test("requêtes concurrentes : une seule issue, que tous les sondages suivants confirment", async () => {
  // Fin et annulation en même temps sur une tâche échue : l'une des deux l'emporte, pas les deux.
  const t = await create({ seconds: 0 });
  await Promise.all([get(t.taskId), cancel(t.taskId), get(t.taskId), cancel(t.taskId)]);
  const first = await view(t.taskId);
  assert.ok(["completed", "cancelled"].includes(first.status), first.status);
  assert.deepEqual(await view(t.taskId), first);
  // Deux réponses en même temps : une seule est retenue.
  const a = await create({ seconds: 0, ask: true });
  await Promise.all([
    update(a.taskId, { confirm: { action: "accept", content: { confirm: true } } }),
    update(a.taskId, { confirm: { action: "accept", content: { confirm: false } } }),
  ]);
  const done = await view(a.taskId);
  assert.equal(done.status, "completed");
  assert.match(done.result.content[0].text, /Réponse à la question : (oui|non) /);
  assert.deepEqual((await view(a.taskId)).result, done.result);
  // Réponse emballée ({result: …}) : le SDK l'écarte, la question reste posée.
  const w = await create({ seconds: 0, ask: true });
  ack(await update(w.taskId, { confirm: { result: { action: "accept", content: { confirm: true } } } }));
  assert.equal((await view(w.taskId)).status, "input_required");
  await cancel(w.taskId);
});

test("tâche inconnue : -32602 pour tasks/get, tasks/update et tasks/cancel ; paramètres invalides refusés", async () => {
  const id = "00000000-0000-4000-8000-000000000000";
  notFound(await get(id));
  notFound(await update(id, { confirm: { action: "accept", content: { confirm: true } } }));
  notFound(await cancel(id));
  assert.equal((await rpc2026(URL_, MCP, "tasks/get", {})).error.code, -32602);
  const t = await create({ seconds: 60 });
  const noInput = await rpc2026(URL_, MCP, "tasks/update", { taskId: t.taskId }, DECLARES_TASKS, t.taskId);
  assert.equal(noInput.error.code, -32602);
  assert.match(noInput.error.message, /inputResponses/);
  // Arguments hors bornes : erreur d'outil ordinaire, aucune tâche.
  for (const args of [{ seconds: 301 }, { seconds: -1 }, { seconds: 1.5 }, { seconds: 1, ask: "oui" }]) {
    const bad = await probe(args);
    assert.equal(bad.result.isError, true, JSON.stringify(args));
    assert.notEqual(bad.result.resultType, "task");
  }
  await cancel(t.taskId);
});

test("client qui ne déclare pas l'extension : réponse ordinaire immédiate qui le dit, et -32021 sur les méthodes de tâche", async () => {
  // Révision 2026-07-28, capacités sans l'extension.
  const modern = await probe({ seconds: 30, ask: true }, { elicitation: {} });
  assert.equal(modern.http, 200);
  assert.equal(modern.result.resultType, "complete");
  assert.equal(modern.result.taskId, undefined);
  assert.match(modern.result.content[0].text, /réponse immédiate ordinaire, aucune tâche créée/);
  assert.match(modern.result.content[0].text, /Révision du protocole portée par la requête : 2026-07-28/);
  assert.match(modern.result.content[0].text, /Capacités déclarées par la requête : \{"elicitation":\{\}\}/);
  // Révision 2025 : aucune enveloppe, donc rien de déclaré ; le résultat n'a aucun champ nouveau.
  const legacy = await rpc(URL_, MCP, "tools/call", { name: "task_probe", arguments: { seconds: 30 } });
  assert.deepEqual(Object.keys(legacy).filter((k) => k !== "_meta"), ["content"]);
  assert.match(legacy.content[0].text, /aucune tâche créée/);
  assert.match(legacy.content[0].text, /aucune \(requête sans enveloppe, ère 2025\)/);
  // Une autre extension, ou l'ancienne capacité `tasks` de la révision 2025, ne valent pas déclaration.
  for (const caps of [{ extensions: {} }, { extensions: { "example.test/autre": {} } }, { tasks: {} }]) {
    assert.equal((await probe({ seconds: 1 }, caps)).result.resultType, "complete", JSON.stringify(caps));
  }
  // Une extension déclarée autrement que par un objet : jamais de tâche (le SDK refuse l'enveloppe avant l'outil).
  const malformed = await probe({ seconds: 1 }, { extensions: { [TASKS_EXTENSION]: true } });
  assert.notEqual(malformed.result?.resultType, "task");

  const t = await create({ seconds: 60 });
  for (const call of [get, cancel]) {
    const r = await call(t.taskId, {});
    assert.equal(r.http, 400);
    missingCapability(r);
  }
  missingCapability(await update(t.taskId, { confirm: { action: "accept", content: { confirm: true } } }, {}));
  await assert.rejects(rpc(URL_, MCP, "tasks/get", { taskId: t.taskId }), /Missing required client capability/);
  // Le refus n'a rien changé à la tâche.
  assert.equal((await view(t.taskId)).status, "working");
  await cancel(t.taskId);
});

test("les méthodes de tâche exigent le jeton d'accès", async () => {
  const t = await create({ seconds: 60 });
  for (const token of ["jeton-bidon", process.env.HOOK_TOKEN ?? "test-hook-token-0123456789-abcdefghij"]) {
    assert.equal((await fetch(`${URL_}/mcp`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${token}`, "mcp-protocol-version": "2026-07-28", "mcp-method": "tasks/get", "mcp-name": t.taskId },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tasks/get", params: { taskId: t.taskId } }),
    })).status, 401);
  }
  await cancel(t.taskId);
});

test("expiration : passé sa durée de vie, une tâche est inconnue", { skip: !process.env.BACKDATE }, async () => {
  const t = await create({ seconds: 60 });
  assert.equal((await view(t.taskId)).status, "working");
  execFileSync(
    "npx",
    ["wrangler", "d1", "execute", "passe-plat", "--local", "--persist-to", ".wrangler/state", "--command", `UPDATE mcp_tasks SET expires_at = ${Date.now() - 1000} WHERE task_id = '${t.taskId}'`],
    { stdio: "pipe" },
  );
  notFound(await get(t.taskId));
  notFound(await cancel(t.taskId));
  notFound(await update(t.taskId, { confirm: { action: "accept", content: { confirm: true } } }));
});
