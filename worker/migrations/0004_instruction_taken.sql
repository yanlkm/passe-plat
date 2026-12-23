-- Accusé de prise en charge : une consigne remise au relais (delivered_at) n'est pas encore une consigne
-- lue par la session. taken_at est daté quand le prompt de la session porte la balise de la consigne.
ALTER TABLE instructions ADD COLUMN taken_at INTEGER;
-- 1 : consigne créée par un Worker qui date taken_at. Les lignes d'avant cette migration restent à 0 :
-- on ne peut rien affirmer sur leur prise en charge, status n'en dit donc rien.
ALTER TABLE instructions ADD COLUMN tracked INTEGER NOT NULL DEFAULT 0;
