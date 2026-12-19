BEGIN;
ALTER TABLE orders ADD COLUMN note text;
SELECT pg_sleep(1.2);
COMMIT;
