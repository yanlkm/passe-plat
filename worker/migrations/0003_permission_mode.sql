-- Refus de livrer en bypassPermissions : le Worker retient le mode d'autorisation de
-- chaque session, et le canal annonce quand il retient les consignes.
ALTER TABLE sessions ADD COLUMN permission_mode TEXT;                 -- dernier mode vu dans un hook
ALTER TABLE channel_seen ADD COLUMN hold INTEGER NOT NULL DEFAULT 0;  -- 1 : le canal refuse de livrer
