// Used as an "up" command: fails unless the scratch copy is masked, then makes a small change.
import pg from 'pg';

const c = new pg.Client({ connectionString: process.env.DATABASE_URL });
await c.connect();
try {
  const { rows } = await c.query(`SELECT
      count(*) FILTER (WHERE email LIKE '%@example.test') AS real_emails,
      count(*) FILTER (WHERE name LIKE 'User %') AS real_names,
      count(*) FILTER (WHERE email LIKE 'user\\_%@example.invalid') AS masked_emails,
      count(DISTINCT email) AS distinct_emails,
      count(*) AS users
    FROM users`);
  const r = rows[0];
  console.log(JSON.stringify(r));
  if (Number(r.real_emails) || Number(r.real_names) || Number(r.masked_emails) !== Number(r.users) || Number(r.distinct_emails) !== Number(r.users)) {
    console.error('not masked');
    process.exit(1);
  }
  await c.query('CREATE TABLE masked_ok (id int)');
} finally {
  await c.end();
}
