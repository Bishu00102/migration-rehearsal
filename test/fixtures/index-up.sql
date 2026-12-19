BEGIN;
CREATE INDEX orders_amount_idx ON orders (amount);
SELECT pg_sleep(0.4);
COMMIT;
