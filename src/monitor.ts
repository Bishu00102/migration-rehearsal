// Watches the scratch database while a migration runs: which tables get locked in a way
// that would block your application and for how long, which statements run long, how
// large the database gets, and how much write-ahead log (WAL) the step produces.
import pg from 'pg';
import type { LockObservation, StatementObservation } from './types.js';

/** Lock modes that would block an application's traffic on that table. */
export const BLOCKING: Record<string, LockObservation['blocks']> = {
  AccessExclusiveLock: 'reads and writes',
  ExclusiveLock: 'writes',
  ShareRowExclusiveLock: 'writes',
  ShareLock: 'writes',
};

/** application_name of connections the tool opens itself; their queries are not the migration. */
export const OWN_APPS = ['migration-rehearsal-monitor', 'migration-rehearsal-traffic', 'migration-rehearsal-snapshot'];

const LOCKS_SQL = `
  SELECT l.pid, l.mode, format('%s.%s', n.nspname, c.relname) AS tbl, a.query
    FROM pg_locks l
    JOIN pg_class c ON c.oid = l.relation
    JOIN pg_namespace n ON n.oid = c.relnamespace
    JOIN pg_stat_activity a ON a.pid = l.pid
   WHERE l.locktype = 'relation' AND l.granted
     AND l.database = (SELECT oid FROM pg_database WHERE datname = current_database())
     AND l.pid <> pg_backend_pid()
     AND NOT (coalesce(a.application_name, '') = ANY($2))
     AND l.mode = ANY($1)
     AND c.relkind IN ('r', 'p', 'm')
     AND n.nspname NOT IN ('pg_catalog', 'information_schema') AND n.nspname NOT LIKE 'pg\\_toast%'`;

const STATEMENTS_SQL = `
  SELECT pid, query, query_start, extract(epoch FROM clock_timestamp() - query_start) * 1000 AS ms
    FROM pg_stat_activity
   WHERE datname = current_database() AND pid <> pg_backend_pid()
     AND NOT (coalesce(application_name, '') = ANY($1))
     AND state = 'active' AND backend_type = 'client backend'`;

interface Open {
  first: number;
  last: number;
  query: string;
  mode: string;
  table: string;
  phase: string;
}

const clean = (q: string) => q.replace(/\s+/g, ' ').trim().slice(0, 500);

export class Monitor {
  private client: pg.Client;
  private timer: NodeJS.Timeout | undefined;
  private running = false;
  private phase = 'up';
  private open = new Map<string, Open>();
  private statements = new Map<string, StatementObservation>();
  private lastSize = 0;
  private peak = 0;
  readonly locks: LockObservation[] = [];
  errors = 0;

  constructor(url: string, private pollMs: number) {
    this.client = new pg.Client({ connectionString: url, application_name: 'migration-rehearsal-monitor' });
  }

  async connect() {
    await this.client.connect();
  }

  /** Current WAL position, or null where it can't be read (a standby). */
  async walPosition(): Promise<string | null> {
    try {
      return (await this.client.query('SELECT pg_current_wal_insert_lsn()::text AS lsn')).rows[0].lsn;
    } catch {
      return null;
    }
  }

  async walSince(lsn: string | null): Promise<number | null> {
    if (!lsn) return null;
    try {
      return Number((await this.client.query('SELECT pg_wal_lsn_diff(pg_current_wal_insert_lsn(), $1::pg_lsn) AS b', [lsn])).rows[0].b);
    } catch {
      return null;
    }
  }

  start(phase: string, startBytes: number) {
    this.phase = phase;
    this.peak = startBytes;
    this.lastSize = 0;
    this.running = true;
    const tick = async () => {
      if (!this.running) return;
      try {
        await this.poll();
      } catch {
        this.errors++;
      }
      if (this.running) this.timer = setTimeout(tick, this.pollMs);
    };
    void tick();
  }

  private async poll() {
    const now = Date.now();
    const [locks, stmts] = await Promise.all([
      this.client.query(LOCKS_SQL, [Object.keys(BLOCKING), OWN_APPS]),
      this.client.query(STATEMENTS_SQL, [OWN_APPS]),
    ]);
    // Database size is costlier to read, so sample it at most twice a second.
    if (now - this.lastSize >= 500) {
      this.lastSize = now;
      const size = Number((await this.client.query('SELECT pg_database_size(current_database()) AS b')).rows[0].b);
      if (size > this.peak) this.peak = size;
    }
    const seen = new Set<string>();
    for (const r of locks.rows) {
      const key = `${r.pid}|${r.tbl}|${r.mode}`;
      seen.add(key);
      const o = this.open.get(key);
      if (o) o.last = now;
      else this.open.set(key, { first: now, last: now, query: clean(r.query ?? ''), mode: r.mode, table: r.tbl, phase: this.phase });
    }
    for (const [key, o] of this.open) if (!seen.has(key)) this.close(key, o);
    for (const r of stmts.rows) {
      const key = `${r.pid}|${new Date(r.query_start).getTime()}`;
      const ms = Math.round(Number(r.ms));
      const prev = this.statements.get(key);
      if (!prev || ms > prev.ms) this.statements.set(key, { phase: this.phase, query: clean(r.query ?? ''), ms });
    }
  }

  private close(key: string, o: Open) {
    this.open.delete(key);
    this.locks.push({ phase: o.phase, table: o.table, mode: o.mode, blocks: BLOCKING[o.mode], heldMs: o.last - o.first, query: o.query });
  }

  /** Stop watching this phase. Locks still open are closed at their last sighting. Returns peak database size. */
  async stop(): Promise<number> {
    this.running = false;
    if (this.timer) clearTimeout(this.timer);
    // pg queues queries, so this waits for an in-flight poll.
    await this.client.query('SELECT 1').catch(() => {});
    for (const [key, o] of this.open) this.close(key, o);
    return this.peak;
  }

  statementList(): StatementObservation[] {
    return [...this.statements.values()].sort((a, b) => b.ms - a.ms);
  }

  async end() {
    await this.client.end().catch(() => {});
  }
}
