// Stands in for a migration tool on MySQL: runs a SQL file against $DATABASE_URL.
import { readFileSync } from 'node:fs';
import mysql from 'mysql2/promise';

if (!process.env.DATABASE_URL?.startsWith('mysql:') || !process.env.DB_DATABASE || !process.env.MYSQL_HOST) {
  console.error('missing MySQL environment');
  process.exit(3);
}
const c = await mysql.createConnection({ uri: process.env.DATABASE_URL, multipleStatements: true });
try {
  await c.query(readFileSync(process.argv[2], 'utf8'));
  console.log(`applied ${process.argv[2]} to ${process.env.DB_DATABASE}`);
} finally {
  await c.end();
}
