-- Ciblage par session : une consigne peut viser une session précise, et chaque
-- canal annonce la session qu'il sert (quand il la connaît).

ALTER TABLE instructions ADD COLUMN session_id TEXT;  -- NULL : n'importe quel canal du projet
CREATE INDEX instructions_session ON instructions (session_id, delivered_at, created_at);

-- Signes de vie : données éphémères (60 s), la table est recréée.
DROP TABLE channel_seen;
CREATE TABLE channel_seen (
  id          TEXT PRIMARY KEY,     -- session_id, ou 'p:' + projet pour un canal qui ignore sa session
  project     TEXT NOT NULL,        -- clé de projet (minuscule)
  session_id  TEXT,
  seen_at     INTEGER NOT NULL
);
CREATE INDEX channel_seen_project ON channel_seen (project, seen_at);

-- Relais d'autorisation : demandes transmises par le canal, verdict donné depuis claude.ai.
CREATE TABLE permission_requests (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  request_id    TEXT NOT NULL,      -- identifiant émis par Claude Code (5 lettres)
  project       TEXT NOT NULL,      -- clé de projet (minuscule)
  session_id    TEXT,               -- NULL si le canal ignore sa session
  tool_name     TEXT NOT NULL,
  description   TEXT NOT NULL,
  input_preview TEXT NOT NULL,
  created_at    INTEGER NOT NULL,
  behavior      TEXT,               -- allow | deny, NULL tant que sans réponse
  answered_at   INTEGER,
  delivered_at  INTEGER
);
CREATE INDEX permission_requests_lookup ON permission_requests (request_id, created_at);
CREATE INDEX permission_requests_session ON permission_requests (session_id, created_at);
