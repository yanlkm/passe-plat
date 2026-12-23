-- Missions: a contract validated by the user, a target session, a budget of instructions and a deadline.
CREATE TABLE missions (
  id               INTEGER PRIMARY KEY AUTOINCREMENT,
  project          TEXT NOT NULL,          -- project key (lower case)
  session_id       TEXT NOT NULL,          -- the only session this mission may target
  contract         TEXT NOT NULL,
  max_instructions INTEGER NOT NULL,
  used             INTEGER NOT NULL DEFAULT 0,
  evidence         TEXT,                   -- default evidence level of its instructions
  created_at       INTEGER NOT NULL,
  expires_at       INTEGER NOT NULL,
  closed_at        INTEGER,
  verdict          TEXT,                   -- accepted | abandoned
  note             TEXT
);
ALTER TABLE instructions ADD COLUMN mission_id INTEGER;
CREATE INDEX instructions_mission ON instructions (mission_id);
CREATE INDEX instructions_project_created ON instructions (project, created_at);

-- Journal: one row per action that changes a state. Rows are only ever added, then purged with the retention.
-- No instruction text here: its number and its length.
CREATE TABLE journal (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  at          INTEGER NOT NULL,
  action      TEXT NOT NULL,
  project     TEXT,
  session_id  TEXT,
  instruction INTEGER,
  mission     INTEGER,
  detail      TEXT,
  caller      TEXT                         -- what the Worker knows about who called, nothing invented
);
CREATE INDEX journal_project ON journal (project, id);

-- Global switches. `pause`: present while the emergency stop is set (value: the reason, at: when).
CREATE TABLE settings (
  key   TEXT PRIMARY KEY,
  value TEXT,
  at    INTEGER NOT NULL
);
