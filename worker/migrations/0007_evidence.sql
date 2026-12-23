-- Evidence attached to the outcome of an instruction: facts collected by the machine, not written by the model.
-- evidence_level: the level asked by the sender (light | normal | strict); NULL means light.
-- evidence: what the hook sent at the closing Stop, as JSON, after the Worker checked its shape.
ALTER TABLE instructions ADD COLUMN evidence_level TEXT;
ALTER TABLE instructions ADD COLUMN evidence TEXT;
