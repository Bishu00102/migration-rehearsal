DROP INDEX users_nickname_idx ON users;
ALTER TABLE users DROP COLUMN nickname;
DELETE FROM schema_migrations WHERE version = '0042';
