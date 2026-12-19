ALTER TABLE users ADD COLUMN nickname text;
CREATE INDEX users_nickname_idx ON users (nickname);
CREATE TABLE IF NOT EXISTS schema_migrations (version text PRIMARY KEY);
INSERT INTO schema_migrations VALUES ('20261219000000');
