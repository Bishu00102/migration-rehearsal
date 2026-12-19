-- name: user by email
SELECT id, name FROM users WHERE email = 'user1@example.test';

-- name: orders of a user
SELECT * FROM orders WHERE user_id = 5;

-- name: broken from the start
SELECT no_such_column FROM users;
