-- Confirmed delivery (relay protocol 2): what was handed to a relay is served again until the relay confirms it.
-- acked_at: the relay confirmed it received the instruction (a relay without the protocol: set at delivery).
-- served_at: last time the instruction was handed to a relay.
ALTER TABLE instructions ADD COLUMN acked_at INTEGER;
ALTER TABLE instructions ADD COLUMN served_at INTEGER;
-- Event ordering: the time the hook stamped on the last prompt and on the last Stop (the machine's clock).
-- Two events of one session are compared with these, never with the Worker's clock.
ALTER TABLE sessions ADD COLUMN prompt_sent_at INTEGER;
ALTER TABLE sessions ADD COLUMN stop_sent_at INTEGER;
