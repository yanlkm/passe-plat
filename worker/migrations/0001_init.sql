-- Horodatages : millisecondes epoch (UTC).

CREATE TABLE sessions (
  session_id    TEXT PRIMARY KEY,
  project       TEXT NOT NULL,
  cwd           TEXT,
  state         TEXT NOT NULL,       -- en_cours | fond | arret | repos | interrompu | erreur | fermee
  prompt_at     INTEGER,             -- dernier UserPromptSubmit
  prompt_text   TEXT,                -- 500 premiers caractères
  stopped_at    INTEGER,             -- dernier Stop
  bg_summary    TEXT,                -- tâches d'arrière-plan non finies (état fond)
  bg_known      INTEGER NOT NULL DEFAULT 0,  -- 1 si le Stop portait background_tasks
  crons         INTEGER NOT NULL DEFAULT 0,  -- nombre de session_crons au dernier Stop
  permission_at INTEGER,             -- demande d'autorisation en attente
  error_text    TEXT,
  started_at    INTEGER NOT NULL,
  updated_at    INTEGER NOT NULL
);
CREATE INDEX sessions_updated ON sessions (updated_at);
CREATE INDEX sessions_project ON sessions (project);

CREATE TABLE reports (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  session_id  TEXT NOT NULL,
  project     TEXT NOT NULL,
  created_at  INTEGER NOT NULL,
  final       INTEGER NOT NULL DEFAULT 0,
  text        TEXT NOT NULL
);
CREATE INDEX reports_project ON reports (project, created_at);
CREATE INDEX reports_session ON reports (session_id, id);

CREATE TABLE instructions (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  project      TEXT NOT NULL,
  text         TEXT NOT NULL,
  created_at   INTEGER NOT NULL,
  delivered_at INTEGER
);
CREATE INDEX instructions_pending ON instructions (project, delivered_at, created_at);

CREATE TABLE channel_seen (
  project  TEXT PRIMARY KEY,
  seen_at  INTEGER NOT NULL
);
