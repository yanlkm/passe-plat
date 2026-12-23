// Le plafond de requêtes D1 de wait_for_instruction, prouvé sur l'attente la plus longue (45 s).
// L'offre gratuite de D1 accepte 50 requêtes par invocation : une lecture toutes les 3 s, une requête par lecture.
import test from "node:test";
import assert from "node:assert/strict";
import { counted, enCours } from "./helpers.mjs";

test("wait_for_instruction, 45 s sur une consigne en cours : 16 lectures au plus, 16 requêtes D1 au plus", { timeout: 70_000 }, async () => {
  const { num } = await enCours("budget");
  const t0 = Date.now();
  const { text, queries } = await counted("wait_for_instruction", { instruction: num, max_seconds: 45 });
  const waited = (Date.now() - t0) / 1000;
  assert.match(text, /Issue : EN COURS depuis/);
  assert.match(text, /Toujours en cours après 45 s d'attente/);
  assert.ok(waited >= 45 && waited < 50, `attente de ${waited} s`);
  assert.equal(typeof queries, "number", "l'instance de test doit tourner avec COUNT_QUERIES=1");
  // Session en cours : chaque lecture fait une seule requête (la consigne et les demandes d'autorisation ensemble).
  assert.ok(queries >= 15 && queries <= 16, `${queries} requêtes D1`);
});
