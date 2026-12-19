CREATE INDEX CONCURRENTLY orders_amount_cc_idx ON orders (amount);
CREATE INDEX CONCURRENTLY orders_created_cc_idx ON orders (created_at);
