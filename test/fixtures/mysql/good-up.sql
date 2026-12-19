ALTER TABLE users ADD COLUMN nickname varchar(50) NULL;
CREATE INDEX users_nickname_idx ON users (nickname);
CREATE TABLE IF NOT EXISTS schema_migrations (version varchar(20) PRIMARY KEY);
INSERT INTO schema_migrations VALUES ('0042');
