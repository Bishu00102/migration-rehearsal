DROP INDEX users_nickname_idx;
ALTER TABLE users DROP COLUMN nickname;
DELETE FROM schema_migrations WHERE version = '20261219000000';
