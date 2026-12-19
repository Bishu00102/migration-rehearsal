// Simulated application traffic. While a migration step runs, a few connections keep
// reading from and writing to the tables, each query with a timeout like an app request
// would have. That shows what an idle copy can't: queries stuck in the lock queue behind
// the migration, and requests that would have failed.
//
// Writes take the lock an UPDATE would (ROW EXCLUSIVE) with LOCK TABLE, so they wait
// exactly like real writes but change no rows and fire no triggers.
import pg from 'pg';
import { quoteIdent } from './db.js';
const qualified = (t) => {
    const dot = t.indexOf('.');
    return `${quoteIdent(t.slice(0, dot))}.${quoteIdent(t.slice(dot + 1))}`;
};
export class Traffic {
    url;
    o;
    clients = [];
    running = false;
    loops = [];
    stats = new Map();
    constructor(url, o) {
        this.url = url;
        this.o = o;
    }
    async connect() {
        for (let i = 0; i < this.o.workers; i++) {
            const c = new pg.Client({ connectionString: this.url, application_name: 'migration-rehearsal-traffic' });
            await c.connect();
            await c.query(`SET statement_timeout = ${Math.round(this.o.timeoutMs)}`);
            c.on('error', () => { });
            this.clients.push(c);
        }
    }
    start(tables) {
        this.stats = new Map(tables.map((t) => [t, { table: t, reads: 0, writes: 0, timeouts: 0, errors: 0, maxMs: 0, slow: 0 }]));
        if (!tables.length)
            return;
        this.running = true;
        this.loops = this.clients.map((c, i) => this.loop(c, tables, i));
    }
    async loop(c, tables, worker) {
        let n = worker;
        // Writes are spread evenly (every 1/ratio-th query) rather than at random, so even a
        // short step sees both reads and writes. Workers are staggered so their writes don't line up.
        const r = this.o.writeRatio;
        let q = r > 0 ? Math.max(0, Math.ceil(1 / r) - 1 - worker) : 0;
        while (this.running) {
            const table = tables[n++ % tables.length];
            const s = this.stats.get(table);
            const write = r > 0 && Math.floor((q + 1) * r) > Math.floor(q * r);
            q++;
            const sql = write
                ? `BEGIN; LOCK TABLE ${qualified(table)} IN ROW EXCLUSIVE MODE; COMMIT;`
                : `SELECT * FROM ${qualified(table)} LIMIT 1`;
            const started = Date.now();
            try {
                await c.query(sql);
            }
            catch (err) {
                const e = err;
                if (e.code === '57014')
                    s.timeouts++;
                else {
                    s.errors++;
                    s.firstError ??= e.message;
                }
                await c.query('ROLLBACK').catch(() => { });
            }
            const ms = Date.now() - started;
            if (write)
                s.writes++;
            else
                s.reads++;
            if (ms > s.maxMs)
                s.maxMs = ms;
            if (ms > 100)
                s.slow++;
            if (this.o.pauseMs > 0)
                await new Promise((r) => setTimeout(r, this.o.pauseMs));
        }
    }
    async stop() {
        this.running = false;
        await Promise.all(this.loops);
        this.loops = [];
        return [...this.stats.values()].filter((s) => s.reads + s.writes > 0);
    }
    async end() {
        await Promise.all(this.clients.map((c) => c.end().catch(() => { })));
    }
}
