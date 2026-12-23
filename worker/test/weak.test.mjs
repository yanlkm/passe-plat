// Troisième instance locale (voir run-all.sh) : des secrets trop courts, et un cron que l'on peut déclencher.
//   wrangler dev --local --port 8789 --persist-to .wrangler/state-weak --env-file test/weak.vars --test-scheduled
// Sa base n'est utilisée par aucune autre suite : les lignes y sont écrites directement, par `wrangler d1 execute`.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";
import { localUrl } from "./helpers.mjs";

const BASE = localUrl("WEAK_URL", "http://localhost:8789");
const LOG = process.env.WEAK_LOG ?? ".wrangler/dev-8789.log";
const HOOK = "test-hook-token-trop-court-0123"; // 31 caractères : celui de test/weak.vars
const OWNER = "secret-court-15"; // 15 caractères : celui de test/weak.vars
const mark = `w${Date.now().toString(36)}`;
const DAY = 24 * 60 * 60 * 1000;

const sql = (command) =>
  JSON.parse(execFileSync("npx", ["wrangler", "d1", "execute", "passe-plat", "--local", "--persist-to", ".wrangler/state-weak", "--json", "--command", command], { stdio: "pipe" }).toString());
const post = (path, body, token) =>
  fetch(BASE + path, { method: "POST", headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: JSON.stringify(body) });

/**
 * Déclenche le cron et rend les lignes « purge: » qu'il a écrites dans le journal de l'instance (sans les
 * couleurs du terminal). `status` : 200 quand le cron aboutit, 500 quand il lève.
 */
async function purge(status = 200) {
  const before = readFileSync(LOG, "utf8").length;
  assert.equal((await fetch(`${BASE}/__scheduled?cron=17+3+*+*+*`)).status, status);
  const written = () => readFileSync(LOG, "utf8").slice(before).replace(/\x1b\[[0-9;]*m/g, "").split("\n").filter((l) => l.includes("purge: ")).map((l) => l.slice(l.indexOf("purge: ")).trim());
  for (let i = 0; i < 50; i++) {
    if (written().some((l) => /^purge: .*owner_tries=/.test(l))) {
      await sleep(300); // le temps que les lignes voisines soient écrites
      return written();
    }
    await sleep(100);
  }
  assert.fail(`aucune ligne de purge complète dans ${LOG} : ${readFileSync(LOG, "utf8").slice(before)}`);
}

test("HOOK_TOKEN de moins de 32 caractères : refusé sur toutes les routes, comme un secret absent", async () => {
  assert.equal(HOOK.length, 31);
  for (const path of ["/hook", "/hook/idle", "/hook/permission", "/pull", "/permission-request"]) {
    const r = await post(path, { session_id: `${mark}-s`, cwd: `/home/u/work/${mark}`, hook_event_name: "UserPromptSubmit", prompt: "p", project: mark, request_id: "abcde" }, HOOK);
    assert.equal(r.status, 401, path);
    assert.match(r.headers.get("www-authenticate") ?? "", /^Bearer /);
  }
  assert.equal((await post("/hook", {}, null)).status, 401);
  // Rien n'a été écrit.
  assert.equal(sql(`SELECT count(*) AS n FROM sessions WHERE session_id = '${mark}-s'`)[0].results[0].n, 0);
  // Le refus ne dit rien de la longueur du jeton reçu ni de celle du secret.
  const log = readFileSync(LOG, "utf8");
  assert.match(log, /401 \/hook auth=présent/);
  assert.doesNotMatch(log, /_len=|longueur/);
});

test("OWNER_SECRET de moins de 16 caractères : ignoré, aucune connexion possible", async () => {
  assert.equal(OWNER.length, 15);
  const page = await fetch(`${BASE}/authorize?response_type=code&client_id=x&redirect_uri=https%3A%2F%2Fclient.example%2Fcallback`, { redirect: "manual" });
  assert.equal(page.status, 503);
  assert.match(await page.text(), /Aucun moyen de connexion n'est configuré/);
  const tried = await fetch(`${BASE}/authorize`, {
    method: "POST", redirect: "manual",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ handle: "x", decision: "approve", secret: OWNER }),
  });
  assert.equal(tried.status, 503, "le secret trop court n'est pas comparé");
  assert.equal(tried.headers.get("location"), null);
  for (const token of [OWNER, HOOK]) {
    const r = await fetch(`${BASE}/mcp`, { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json", accept: "application/json, text/event-stream" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }) });
    assert.equal(r.status, 401);
  }
});

const TABLES = ["sessions", "reports", "instructions", "channel_seen", "permission_requests", "mcp_tasks", "journal", "missions", "owner_tries"];
/** Une ligne par table, datée de `at` ; `live` : la ligne n'a pas atteint son terme. */
const rows = (tag, at, live) => {
  const now = Date.now();
  return [
    `INSERT INTO sessions (session_id, project, state, started_at, updated_at) VALUES ('${tag}', '${mark}', 'repos', ${at}, ${at})`,
    `INSERT INTO reports (session_id, project, created_at, final, text) VALUES ('${tag}', '${mark}', ${at}, 1, 'RAPPORT FINAL')`,
    `INSERT INTO instructions (project, session_id, text, created_at) VALUES ('${mark}', '${tag}', 't', ${at})`,
    `INSERT INTO channel_seen (id, project, session_id, seen_at) VALUES ('${tag}', '${mark}', '${tag}', ${at})`,
    // Demandes d'autorisation : un jour au plus. Tâches et essais du secret : jusqu'à leur terme.
    `INSERT INTO permission_requests (request_id, project, session_id, tool_name, description, input_preview, created_at) VALUES ('abcde', '${mark}', '${tag}', 'Bash', 'd', '{}', ${live ? now : now - 2 * DAY})`,
    `INSERT INTO mcp_tasks (task_id, created_at, updated_at, due_at, expires_at, seconds) VALUES ('${tag}', ${at}, ${at}, ${at}, ${live ? now + DAY : now - 1000}, 1)`,
    `INSERT INTO journal (at, action, project) VALUES (${at}, 'essai-${tag}', '${mark}')`,
    `INSERT INTO missions (project, session_id, contract, max_instructions, created_at, expires_at) VALUES ('${mark}', '${tag}', 'c', 1, ${at}, ${at})`,
    `INSERT INTO owner_tries (key, n, until) VALUES ('${tag}', 3, ${live ? now + DAY : now - 1000})`,
  ].join("; ");
};
const WHERE = { sessions: "session_id", reports: "session_id", instructions: "session_id", channel_seen: "id", permission_requests: "session_id", mcp_tasks: "task_id", journal: "action", missions: "session_id", owner_tries: "key" };
const left = (tag) =>
  Object.fromEntries(
    sql(TABLES.map((t) => `SELECT count(*) AS n FROM ${t} WHERE ${WHERE[t]} = '${t === "journal" ? `essai-${tag}` : tag}'`).join("; ")).map((r, i) => [TABLES[i], r.results[0].n]),
  );
const clean = (...tags) => sql(tags.flatMap((tag) => TABLES.map((t) => `DELETE FROM ${t} WHERE ${WHERE[t]} = '${t === "journal" ? `essai-${tag}` : tag}'`)).join("; "));
const each = (n) => Object.fromEntries(TABLES.map((t) => [t, n]));

test("purge quotidienne : ce qui a dépassé la conservation est supprimé et compté, journal et missions compris", async () => {
  const [old, recent] = [`${mark}-vieux`, `${mark}-neuf`];
  try {
    await purge(); // ce que d'anciennes exécutions auraient laissé
    sql(rows(old, Date.now() - 40 * DAY, false));
    sql(rows(recent, Date.now(), true));
    assert.deepEqual(left(old), each(1));
    const lines = await purge();
    assert.deepEqual(lines, ["purge: sessions=1 reports=1 instructions=1 channel_seen=1 permission_requests=1 mcp_tasks=1 journal=1 missions=1 owner_tries=1"]);
    assert.deepEqual(left(old), each(0), "tout ce qui est ancien est supprimé");
    assert.deepEqual(left(recent), each(1), "rien de récent n'est touché");
    assert.deepEqual(await purge(), ["purge: sessions=0 reports=0 instructions=0 channel_seen=0 permission_requests=0 mcp_tasks=0 journal=0 missions=0 owner_tries=0"]);
  } finally {
    clean(old, recent);
  }
});

test("purge : un échec est écrit dans le journal du Worker, et le reste est purgé quand même", async () => {
  const old = `${mark}-echec`;
  const trigger = `essai_purge_${mark}`;
  try {
    await purge();
    sql(rows(old, Date.now() - 40 * DAY, false));
    sql(`CREATE TRIGGER ${trigger} BEFORE DELETE ON journal WHEN OLD.action = 'essai-${old}' BEGIN SELECT RAISE(ABORT, 'essai : suppression refusée'); END`);
    // Le cron lève après avoir tout tenté : son invocation est en erreur, pas réussie en silence.
    const lines = await purge(500);
    assert.match(lines[0], /^purge: échec \(journal, missions\) : .*essai : suppression refusée/, lines.join("\n"));
    assert.equal(lines[1], "purge: sessions=1 reports=1 instructions=1 channel_seen=1 permission_requests=1 mcp_tasks=1 journal=? missions=? owner_tries=1");
    assert.ok(lines.slice(2).some((l) => /purge: 1 échec\(s\)/.test(l)), lines.join("\n"));
    assert.deepEqual(left(old), { ...each(0), journal: 1, missions: 1 });
    // Le déclencheur retiré, la purge suivante finit le travail.
    sql(`DROP TRIGGER IF EXISTS ${trigger}`);
    assert.deepEqual(await purge(), ["purge: sessions=0 reports=0 instructions=0 channel_seen=0 permission_requests=0 mcp_tasks=0 journal=1 missions=1 owner_tries=0"]);
  } finally {
    sql(`DROP TRIGGER IF EXISTS ${trigger}`);
    clean(old);
  }
});
