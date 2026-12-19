// Stands in for a migration tool: runs a SQL file against $DATABASE_URL.
import { readFileSync } from 'node:fs';
import pg from 'pg';

const client = new pg.Client({ connectionString: process.env.DATABASE_URL });
await client.connect();
try {
  await client.query(readFileSync(process.argv[2], 'utf8'));
  console.log(`applied ${process.argv[2]} to ${process.env.PGDATABASE}`);
} finally {
  await client.end();
}
