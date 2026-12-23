-- Tries of the owner secret, counted per client address (an IPv6 address counts as its /64).
-- The counter is written before the secret is compared, in one statement: concurrent tries cannot share a count.
-- until: end of the window the count belongs to; past it, the next try starts a new count.
CREATE TABLE IF NOT EXISTS owner_tries (
  key    TEXT PRIMARY KEY,
  n      INTEGER NOT NULL,
  until  INTEGER NOT NULL
);

-- 1: the instruction was handed to the relay of a session while that session was in the middle of a turn.
-- Claude Code then shows it to the model as an external message and does not run it: the outcome says so.
ALTER TABLE instructions ADD COLUMN served_in_turn INTEGER;
