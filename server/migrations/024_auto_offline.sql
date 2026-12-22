-- Automatic offline mode: a till keeps an unreserved, continuously refreshed snapshot while online.
-- Stock is reserved just-in-time on reconnect, only for units its offline sales actually used,
-- and then synchronized through the existing verified offline sync.
ALTER TABLE offline_devices ADD COLUMN auto boolean NOT NULL DEFAULT false;
