-- Issue d'une consigne suivie : en file, remise au relais, prise en charge (taken_at), puis close.
-- Close au premier Stop de la session, après la prise en charge, qui ne laisse aucune tâche de fond inachevée.
ALTER TABLE instructions ADD COLUMN taken_session TEXT;      -- session dont le prompt a porté la balise
ALTER TABLE instructions ADD COLUMN closed_at INTEGER;
ALTER TABLE instructions ADD COLUMN outcome TEXT;            -- close | interrompue | erreur | fermee (les autres issues se déduisent des dates)
ALTER TABLE instructions ADD COLUMN outcome_text TEXT;       -- message de fin de tour, avec ou sans marqueur
ALTER TABLE instructions ADD COLUMN outcome_final INTEGER;   -- 1 : le message commence par RAPPORT FINAL
ALTER TABLE instructions ADD COLUMN outcome_crons INTEGER;   -- tâches planifiées de la session à la clôture
ALTER TABLE instructions ADD COLUMN other_prompts INTEGER NOT NULL DEFAULT 0;  -- prompts tapés au terminal pendant le tour
-- Transport par tâche (extension MCP Tasks) : l'identifiant de tâche, aléatoire, et l'arrêt du suivi par tasks/cancel.
ALTER TABLE instructions ADD COLUMN task_id TEXT;
ALTER TABLE instructions ADD COLUMN track_cancelled_at INTEGER;
CREATE INDEX IF NOT EXISTS instructions_task ON instructions (task_id);
CREATE INDEX IF NOT EXISTS instructions_open ON instructions (taken_session, closed_at);
