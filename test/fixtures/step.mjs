// A tiny migration tool for the tests: "up" applies the next pending file from a folder,
// "down" rolls back the latest one. It tracks versions in step_migrations.
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import pg from 'pg';

const [direction, dir] = process.argv.slice(2);
const client = new pg.Client({ connectionString: process.env.DATABASE_URL });
await client.connect();
try {
  await client.query('CREATE TABLE IF NOT EXISTS step_migrations (version text PRIMARY KEY)');
  const applied = (await client.query('SELECT version FROM step_migrations ORDER BY version')).rows.map((r) => r.version);
  const all = readdirSync(dir).filter((f) => f.endsWith('.up.sql')).map((f) => f.replace('.up.sql', '')).sort();
  if (direction === 'up') {
    const next = all.find((v) => !applied.includes(v));
    if (next) {
      await client.query(readFileSync(join(dir, `${next}.up.sql`), 'utf8'));
      await client.query('INSERT INTO step_migrations VALUES ($1)', [next]);
      console.log(`applied ${next}`);
    } else console.log('nothing to apply');
  } else {
    const last = applied.at(-1);
    if (last) {
      await client.query(readFileSync(join(dir, `${last}.down.sql`), 'utf8'));
      await client.query('DELETE FROM step_migrations WHERE version = $1', [last]);
      console.log(`rolled back ${last}`);
    }
  }
} finally {
  await client.end();
}
