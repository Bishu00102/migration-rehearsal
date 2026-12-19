// What the rehearsal needs from a database engine. Postgres is the full implementation;
// MySQL covers the core checks (see mysql.ts).
import pg from 'pg';
import { databaseOf, dropScratch, withClient } from './db.js';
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
        const client = new pg.Client({ connectionString: url, application_name: 'migration-rehearsal-sql' });
        try {
            await client.connect();
            await client.query(sql);
            return { ok: true, output: '' };
        }
        catch (err) {
            const e = err;
            const line = e.position ? ` (line ${sql.slice(0, Number(e.position)).split('\n').length})` : '';
            return { ok: false, output: `${e.message}${line}` };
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
