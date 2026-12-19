// What the rehearsal needs from a database engine. Postgres is the full implementation;
// MySQL covers the core checks (see mysql.ts).
import pg from 'pg';
import { databaseOf, dropScratch, withClient } from './db.js';
import { splitSql } from './checks.js';
import { Monitor } from './monitor.js';
import { snapshot } from './snapshot.js';
import { buildScratch } from './source.js';
export const postgres = {
    name: 'postgres',
    label: 'Postgres',
    defaultPort: '5432',
    build: buildScratch,
    drop: dropScratch,
    snapshot: (url, mode, ignored) => withClient(url, (c) => snapshot(c, mode, ignored)),
    async execSql(url, sql) {
        // One statement at a time, like psql: sent as one string, Postgres would run the whole
        // file as a single implicit transaction, and CREATE INDEX CONCURRENTLY (and anything
        // else that refuses to run in a transaction) would fail. BEGIN / COMMIT in the file still work.
        const statements = splitSql(sql);
        const client = new pg.Client({ connectionString: url, application_name: 'migration-rehearsal-sql' });
        let n = 0;
        try {
            await client.connect();
            for (const s of statements) {
                n++;
                await client.query(s.sql);
            }
            return { ok: true, output: '' };
        }
        catch (err) {
            const e = err;
            const stmt = statements[n - 1]?.sql.replace(/\s+/g, ' ') ?? '';
            const where = statements.length > 1 ? `\nStatement ${n} of ${statements.length}: ${stmt.length > 200 ? `${stmt.slice(0, 200)}…` : stmt}` : '';
            return { ok: false, output: `${e.message}${where}` };
        }
        finally {
            await client.end().catch(() => { });
        }
    },
    env: (_url, v) => ({ PGHOST: v.host, PGPORT: v.port, PGUSER: v.user, PGPASSWORD: v.password, PGDATABASE: v.database }),
    jdbcUrl: (host, port, database) => `jdbc:postgresql://${host}:${port}/${database}`,
    monitor: (url, pollMs) => new Monitor(url, pollMs),
};
export function isMysqlUrl(url) {
    return /^mysql:/i.test(url);
}
export async function engineFor(serverUrl) {
    if (isMysqlUrl(serverUrl))
        return (await import('./mysql.js')).mysql;
    return postgres;
}
export { databaseOf };
