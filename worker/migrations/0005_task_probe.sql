-- Tâches MCP (extension io.modelcontextprotocol/tasks, révision 2026-07-28) créées par l'outil task_probe.
-- L'état n'est jamais gardé en mémoire : chaque requête (tasks/get, tasks/update, tasks/cancel) relit cette ligne.
-- Le statut se déduit des dates : annulée si cancelled_at ; question en attente si ask = 1 sans answered_at ;
-- terminée si completed_at ; sinon en cours.
CREATE TABLE IF NOT EXISTS mcp_tasks (
  task_id      TEXT PRIMARY KEY,           -- UUID aléatoire : sert de jeton, il n'existe pas de tasks/list
  created_at   INTEGER NOT NULL,
  updated_at   INTEGER NOT NULL,
  due_at       INTEGER NOT NULL,           -- échéance demandée (created_at + seconds)
  expires_at   INTEGER NOT NULL,           -- created_at + ttl : au-delà, la tâche est inconnue
  seconds      INTEGER NOT NULL,
  ask          INTEGER NOT NULL DEFAULT 0, -- 1 : une question oui/non est posée avant la fin
  note         TEXT,                       -- remarque portée par le résultat (question demandée mais non posée)
  answer       TEXT,                       -- réponse reçue par tasks/update, telle qu'elle sera citée
  answered_at  INTEGER,
  completed_at INTEGER,                    -- daté par la première requête qui constate la fin
  cancelled_at INTEGER
);
CREATE INDEX IF NOT EXISTS mcp_tasks_expires ON mcp_tasks (expires_at);
