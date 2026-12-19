// What the rehearsal needs from a database engine. Postgres is the full implementation;
// MySQL covers the core checks (see mysql.ts).
import pg from 'pg';
import { databaseOf, dropScratch, withClient } from './db.js';
import { Monitor } from './monitor.js';
import { snapshot } from './snapshot.js';
import { buildScratch, type BuildResult } from './source.js';
import type { DataMode, LockObservation, Options, Snapshot, StatementObservation } from './types.js';

export interface EngineMonitor {
  readonly locks: LockObservation[];
  errors: number;
  connect(): Promise<void>;
  walPosition(): Promise<string | null>;
  walSince(position: string | null): Promise<number | null>;
  start(phase: string, startBytes: number): void;
  stop(): Promise<number>;
  statementList(): StatementObservation[];
  end(): Promise<void>;
}

export interface Engine {
  name: 'postgres' | 'mysql';
  label: string;
  defaultPort: string;
  build(o: Options, name: string, log: (m: string) => void): Promise<BuildResult>;
  drop(serverUrl: string, name: string): Promise<void>;
  snapshot(url: string, mode: DataMode, ignored: Set<string>): Promise<Snapshot>;
  /** Runs a SQL file's contents. */
  execSql(url: string, sql: string): Promise<{ ok: boolean; output: string }>;
  /** Engine-specific variables for migration commands (on top of DATABASE_URL and friends). */
  env(url: string, v: Record<string, string>): NodeJS.ProcessEnv;
  jdbcUrl(host: string, port: string, database: string): string;
  monitor(url: string, pollMs: number): EngineMonitor;
}

export const postgres: Engine = {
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
    } catch (err) {
      const e = err as Error & { position?: string };
      const line = e.position ? ` (line ${sql.slice(0, Number(e.position)).split('\n').length})` : '';
      return { ok: false, output: `${e.message}${line}` };
    } finally {
      await client.end().catch(() => {});
    }
  },
  env: (_url, v) => ({ PGHOST: v.host, PGPORT: v.port, PGUSER: v.user, PGPASSWORD: v.password, PGDATABASE: v.database }),
  jdbcUrl: (host, port, database) => `jdbc:postgresql://${host}:${port}/${database}`,
  monitor: (url, pollMs) => new Monitor(url, pollMs),
};

export function isMysqlUrl(url: string): boolean {
  return /^mysql:/i.test(url);
}

export async function engineFor(serverUrl: string): Promise<Engine> {
  if (isMysqlUrl(serverUrl)) return (await import('./mysql.js')).mysql;
  return postgres;
}

export { databaseOf };
