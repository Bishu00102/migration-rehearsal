// MySQL (8.0+) engine: copy, snapshot, metadata-lock monitoring.
//
// Copy: tables are recreated from SHOW CREATE TABLE and filled with INSERT … SELECT on the
// same server, so no client tools are needed; views, triggers and routines follow. Dumps
// are restored with the mysql client.
// Locks: performance_schema.metadata_locks. EXCLUSIVE and SHARED_NO_READ_WRITE block reads
// and writes; SHARED_NO_WRITE (ALTER TABLE … ALGORITHM=COPY) and SHARED_READ_ONLY block writes.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import mysqlDriver from 'mysql2/promise';
import { databaseOf, redact, run, withDatabase } from './db.js';
import type { Engine, EngineMonitor } from './engine.js';
import type { BuildResult } from './source.js';
import { DEFAULT_IGNORED_TABLES, isIgnored } from './snapshot.js';
import type { DataMode, Finding, LockObservation, Options, SchemaSnapshot, Snapshot, StatementObservation, TableData } from './types.js';

type Conn = mysqlDriver.Connection;
type Row = Record<string, unknown>;

export const qi = (name: string) => '`' + name.replace(/`/g, '``') + '`';
const KNOWN_HISTORY = new Set(DEFAULT_IGNORED_TABLES);

async function connect(url: string, database?: string): Promise<Conn> {
  const target = database === undefined ? url : withDatabase(url, database);
  const c = await mysqlDriver.createConnection({ uri: target, multipleStatements: true, dateStrings: true, supportBigNumbers: true, bigNumberStrings: true });
  return c;
}

async function withConn<T>(url: string, fn: (c: Conn) => Promise<T>, database?: string): Promise<T> {
  const c = await connect(url, database);
  try {
    return await fn(c);
  } finally {
    await c.end().catch(() => {});
  }
}

async function rows(c: Conn, sql: string, params: unknown[] = []): Promise<Row[]> {
  const [r] = await c.query(sql, params);
  return r as Row[];
}

/** Points schema-qualified references at the copy, so routines and views never touch the source. */
export function retarget(sql: string, source: string, target: string): string {
  const esc = source.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return sql.split(`${qi(source)}.`).join(`${qi(target)}.`).replace(new RegExp(`(?<![\\w$\`.])${esc}\\.(?=[\\w$\`])`, 'g'), `${qi(target)}.`);
}

const stripDefiner = (sql: string) => sql.replace(/\s+DEFINER\s*=\s*(`[^`]*`|'[^']*'|\S+)@(`[^`]*`|'[^']*'|\S+)/i, '');

/** Copies a database on the same server into `target`, which must exist. */
async function copyDatabase(serverUrl: string, source: string, target: string, log: (m: string) => void): Promise<Finding[]> {
  const notes: Finding[] = [];
  await withConn(serverUrl, async (c) => {
    await c.query(`SET SESSION foreign_key_checks = 0, unique_checks = 0, sql_mode = REPLACE(@@sql_mode, 'NO_ZERO_DATE', '')`);
    await c.query(`USE ${qi(target)}`);
    const tables = await rows(c, `SELECT TABLE_NAME AS name FROM information_schema.TABLES WHERE TABLE_SCHEMA = ? AND TABLE_TYPE = 'BASE TABLE' ORDER BY 1`, [source]);
    log(`Copying ${tables.length} tables`);
    for (const t of tables) {
      const name = String(t.name);
      const [create] = await rows(c, `SHOW CREATE TABLE ${qi(source)}.${qi(name)}`);
      await c.query(String(create['Create Table']));
      const cols = await rows(
        c,
        `SELECT COLUMN_NAME AS col FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ? AND EXTRA NOT REGEXP 'VIRTUAL GENERATED|STORED GENERATED' ORDER BY ORDINAL_POSITION`,
        [source, name],
      );
      const list = cols.map((x) => qi(String(x.col))).join(', ');
      await c.query(`INSERT INTO ${qi(target)}.${qi(name)} (${list}) SELECT ${list} FROM ${qi(source)}.${qi(name)}`);
    }
    // Views can depend on each other: retry until no progress.
    let views = await rows(c, `SELECT TABLE_NAME AS name FROM information_schema.VIEWS WHERE TABLE_SCHEMA = ?`, [source]);
    for (let pass = 0; views.length && pass < 10; pass++) {
      const failed: Row[] = [];
      for (const v of views) {
        const [create] = await rows(c, `SHOW CREATE VIEW ${qi(source)}.${qi(String(v.name))}`);
        const sql = retarget(stripDefiner(String(create['Create View'])), source, target);
        try {
          await c.query(sql);
        } catch {
          failed.push(v);
        }
      }
      if (failed.length === views.length) break;
      views = failed;
    }
    if (views.length) notes.push({ id: 'COPY_INCOMPLETE', severity: 'warning', title: `${views.length} view(s) could not be copied`, details: views.map((v) => String(v.name)) });
    const skipped: string[] = [];
    for (const r of await rows(c, `SELECT ROUTINE_NAME AS name, ROUTINE_TYPE AS type FROM information_schema.ROUTINES WHERE ROUTINE_SCHEMA = ?`, [source])) {
      const kind = String(r.type);
      const [create] = await rows(c, `SHOW CREATE ${kind} ${qi(source)}.${qi(String(r.name))}`);
      const sql = create[kind === 'PROCEDURE' ? 'Create Procedure' : 'Create Function'];
      if (!sql) {
        skipped.push(`${kind.toLowerCase()} ${r.name} (no permission to read its definition)`);
        continue;
      }
      await c.query(retarget(stripDefiner(String(sql)), source, target)).catch((e: Error) => skipped.push(`${kind.toLowerCase()} ${r.name}: ${e.message}`));
    }
    for (const r of await rows(c, `SELECT TRIGGER_NAME AS name FROM information_schema.TRIGGERS WHERE TRIGGER_SCHEMA = ?`, [source])) {
      const [create] = await rows(c, `SHOW CREATE TRIGGER ${qi(source)}.${qi(String(r.name))}`);
      await c.query(retarget(stripDefiner(String(create['SQL Original Statement'])), source, target)).catch((e: Error) => skipped.push(`trigger ${r.name}: ${e.message}`));
    }
    if (skipped.length) notes.push({ id: 'COPY_INCOMPLETE', severity: 'warning', title: `${skipped.length} routine(s) or trigger(s) could not be copied`, details: skipped });
  });
  return notes;
}

function clientArgs(url: string, database: string): { args: string[]; env: NodeJS.ProcessEnv } {
  const u = new URL(url);
  return {
    args: ['--host', u.hostname, '--port', u.port || '3306', '--user', decodeURIComponent(u.username), '--protocol=TCP', database],
    env: { ...process.env, MYSQL_PWD: decodeURIComponent(u.password) },
  };
}

async function restoreDump(serverUrl: string, file: string, target: string, verbose: boolean) {
  const { args, env } = clientArgs(serverUrl, target);
  const quoted = [...args.map((a) => `"${a.replace(/"/g, '\\"')}"`), '<', `"${file}"`].join(' ');
  const r = await run(`mysql ${quoted}`, [], { shell: true, env, echo: verbose });
  if (r.code !== 0) {
    const hint = /not (found|recognized)|ENOENT/.test(r.output) ? ' (is the mysql client installed and on PATH?)' : '';
    throw new Error(`Restoring ${file} with mysql failed${hint}:\n${r.output.trim().slice(-4000)}`);
  }
}

async function build(o: Options, name: string, log: (m: string) => void): Promise<BuildResult> {
  const url = withDatabase(o.serverUrl, name);
  const s = o.source;
  log(`Creating scratch database ${name} from ${s.kind === 'template' ? `copy of database "${s.database}"` : s.kind === 'dump' ? `dump ${s.file}` : redact(s.url)}`);
  let notes: Finding[] = [];
  await withConn(o.serverUrl, async (c) => {
    if (s.kind === 'template') {
      const [schema] = await rows(c, `SELECT DEFAULT_CHARACTER_SET_NAME AS cs, DEFAULT_COLLATION_NAME AS co FROM information_schema.SCHEMATA WHERE SCHEMA_NAME = ?`, [s.database]);
      if (!schema) throw new Error(`Database "${s.database}" does not exist on ${redact(o.serverUrl)}`);
      await c.query(`CREATE DATABASE ${qi(name)} CHARACTER SET ${schema.cs} COLLATE ${schema.co}`);
    } else await c.query(`CREATE DATABASE ${qi(name)}`);
  });
  if (s.kind === 'template') notes = await copyDatabase(o.serverUrl, s.database, name, log);
  else if (s.kind === 'dump') await restoreDump(o.serverUrl, s.file, name, o.verbose);
  else {
    const dir = mkdtempSync(join(tmpdir(), 'migration-rehearsal-'));
    try {
      const file = join(dir, 'source.sql');
      const { args, env } = clientArgs(s.url, databaseOf(s.url));
      const quoted = args.map((a) => `"${a.replace(/"/g, '\\"')}"`).join(' ');
      const r = await run(`mysqldump --single-transaction --routines --triggers --no-tablespaces --set-gtid-purged=OFF ${quoted} > "${file}"`, [], { shell: true, env, echo: o.verbose });
      if (r.code !== 0) throw new Error(`mysqldump of ${redact(s.url)} failed:\n${r.output.trim().slice(-4000)}`);
      await restoreDump(o.serverUrl, file, name, o.verbose);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
  return { url, notes, masked: false, sourceRows: 0 };
}

async function drop(serverUrl: string, name: string) {
  await withConn(serverUrl, (c) => c.query(`DROP DATABASE IF EXISTS ${qi(name)}`));
}

async function readSchema(c: Conn, db: string, ignored: Set<string>): Promise<SchemaSnapshot> {
  const out: SchemaSnapshot = {};
  const keep = (t: string) => !isIgnored(t, ignored);
  for (const r of await rows(c, `SELECT TABLE_NAME t, TABLE_TYPE ty, ENGINE e, TABLE_COLLATION co, CREATE_OPTIONS opt FROM information_schema.TABLES WHERE TABLE_SCHEMA = ?`, [db])) {
    const t = String(r.t);
    if (!keep(t)) continue;
    if (r.ty === 'VIEW') continue;
    out[`table ${t}`] = { def: `ENGINE=${r.e} COLLATE=${r.co}${r.opt ? ` ${r.opt}` : ''}`, table: t };
  }
  for (const r of await rows(
    c,
    `SELECT TABLE_NAME t, COLUMN_NAME n, COLUMN_TYPE ty, IS_NULLABLE nul, COLUMN_DEFAULT d, EXTRA x, COLLATION_NAME co, GENERATION_EXPRESSION g
       FROM information_schema.COLUMNS c WHERE TABLE_SCHEMA = ?
        AND EXISTS (SELECT 1 FROM information_schema.TABLES t WHERE t.TABLE_SCHEMA = c.TABLE_SCHEMA AND t.TABLE_NAME = c.TABLE_NAME AND t.TABLE_TYPE = 'BASE TABLE')`,
    [db],
  )) {
    const t = String(r.t);
    if (!keep(t)) continue;
    const parts = [String(r.ty), r.nul === 'NO' ? 'NOT NULL' : 'NULL'];
    if (r.d !== null) parts.push(`DEFAULT ${r.d}`);
    if (r.x) parts.push(String(r.x).replace(/DEFAULT_GENERATED\s*/i, '').trim());
    if (r.g) parts.push(`AS (${r.g})`);
    if (r.co) parts.push(`COLLATE ${r.co}`);
    out[`column ${t}.${r.n}`] = { def: parts.filter(Boolean).join(' '), table: t };
  }
  const idx = new Map<string, { t: string; unique: boolean; type: string; cols: string[]; visible: string }>();
  for (const r of await rows(
    c,
    `SELECT TABLE_NAME t, INDEX_NAME i, NON_UNIQUE nu, INDEX_TYPE ty, COLUMN_NAME col, SUB_PART sp, EXPRESSION ex, COLLATION co, IS_VISIBLE vis
       FROM information_schema.STATISTICS WHERE TABLE_SCHEMA = ? ORDER BY TABLE_NAME, INDEX_NAME, SEQ_IN_INDEX`,
    [db],
  )) {
    const t = String(r.t);
    if (!keep(t)) continue;
    const key = `index ${t}.${r.i}`;
    const e = idx.get(key) ?? { t, unique: Number(r.nu) === 0, type: String(r.ty), cols: [], visible: String(r.vis) };
    e.cols.push(`${r.col ?? `(${r.ex})`}${r.sp ? `(${r.sp})` : ''}${r.co === 'D' ? ' DESC' : ''}`);
    idx.set(key, e);
  }
  for (const [key, e] of idx) out[key] = { def: `${e.unique ? 'UNIQUE ' : ''}${e.type} (${e.cols.join(', ')})${e.visible === 'NO' ? ' INVISIBLE' : ''}`, table: e.t };
  for (const r of await rows(
    c,
    `SELECT rc.TABLE_NAME t, rc.CONSTRAINT_NAME n, rc.REFERENCED_TABLE_NAME rt, rc.UPDATE_RULE ur, rc.DELETE_RULE dr,
            GROUP_CONCAT(k.COLUMN_NAME ORDER BY k.ORDINAL_POSITION) cols, GROUP_CONCAT(k.REFERENCED_COLUMN_NAME ORDER BY k.ORDINAL_POSITION) rcols
       FROM information_schema.REFERENTIAL_CONSTRAINTS rc
       JOIN information_schema.KEY_COLUMN_USAGE k ON k.CONSTRAINT_SCHEMA = rc.CONSTRAINT_SCHEMA AND k.CONSTRAINT_NAME = rc.CONSTRAINT_NAME AND k.TABLE_NAME = rc.TABLE_NAME
      WHERE rc.CONSTRAINT_SCHEMA = ? GROUP BY rc.TABLE_NAME, rc.CONSTRAINT_NAME, rc.REFERENCED_TABLE_NAME, rc.UPDATE_RULE, rc.DELETE_RULE`,
    [db],
  )) {
    const t = String(r.t);
    if (!keep(t)) continue;
    out[`constraint ${t}.${r.n}`] = { def: `FOREIGN KEY (${r.cols}) REFERENCES ${r.rt} (${r.rcols}) ON UPDATE ${r.ur} ON DELETE ${r.dr}`, table: t };
  }
  try {
    for (const r of await rows(
      c,
      `SELECT tc.TABLE_NAME t, cc.CONSTRAINT_NAME n, cc.CHECK_CLAUSE cl, tc.ENFORCED en FROM information_schema.CHECK_CONSTRAINTS cc
         JOIN information_schema.TABLE_CONSTRAINTS tc ON tc.CONSTRAINT_SCHEMA = cc.CONSTRAINT_SCHEMA AND tc.CONSTRAINT_NAME = cc.CONSTRAINT_NAME
        WHERE cc.CONSTRAINT_SCHEMA = ?`,
      [db],
    )) {
      const t = String(r.t);
      if (keep(t)) out[`constraint ${t}.${r.n}`] = { def: `CHECK ${r.cl}${r.en === 'NO' ? ' NOT ENFORCED' : ''}`, table: t };
    }
  } catch {
    // MySQL before 8.0.16 has no CHECK_CONSTRAINTS.
  }
  for (const r of await rows(c, `SELECT TABLE_NAME n, MD5(VIEW_DEFINITION) h FROM information_schema.VIEWS WHERE TABLE_SCHEMA = ?`, [db])) {
    out[`view ${r.n}`] = { def: `definition md5 ${r.h}` };
  }
  for (const r of await rows(c, `SELECT EVENT_OBJECT_TABLE t, TRIGGER_NAME n, ACTION_TIMING ti, EVENT_MANIPULATION ev, MD5(ACTION_STATEMENT) h FROM information_schema.TRIGGERS WHERE TRIGGER_SCHEMA = ?`, [db])) {
    out[`trigger ${r.t}.${r.n}`] = { def: `${r.ti} ${r.ev} body md5 ${r.h}`, table: String(r.t) };
  }
  for (const r of await rows(c, `SELECT ROUTINE_TYPE ty, ROUTINE_NAME n, MD5(CONCAT_WS('|', DTD_IDENTIFIER, ROUTINE_DEFINITION)) h FROM information_schema.ROUTINES WHERE ROUTINE_SCHEMA = ?`, [db])) {
    out[`${String(r.ty).toLowerCase()} ${r.n}`] = { def: `md5 ${r.h}` };
  }
  return out;
}

async function readTable(c: Conn, db: string, table: string, mode: DataMode): Promise<TableData> {
  if (mode === 'count') {
    const [r] = await rows(c, `SELECT COUNT(*) AS n FROM ${qi(db)}.${qi(table)}`);
    return { rows: Number(r.n), checksum: null };
  }
  const cols = await rows(c, `SELECT COLUMN_NAME c, DATA_TYPE t, CHARACTER_SET_NAME cs FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ? ORDER BY COLUMN_NAME`, [db, table]);
  // Rows are hashed as JSON objects keyed by column name, so column order doesn't matter;
  // summing two halves of each hash makes the result independent of row order. JSON can't
  // hold binary strings, so binary and spatial values go in as hex.
  const value = (r: Row) => (BINARY_TYPES.test(String(r.t)) || r.cs === 'binary' ? `HEX(${qi(String(r.c))})` : qi(String(r.c)));
  const obj = `JSON_OBJECT(${cols.map((r) => `'${String(r.c).replace(/'/g, "''")}', ${value(r)}`).join(', ')})`;
  const [r] = await rows(
    c,
    `SELECT COUNT(*) AS n, COALESCE(SUM(CAST(CONV(SUBSTRING(h, 1, 15), 16, 10) AS UNSIGNED)), 0) AS a, COALESCE(SUM(CAST(CONV(SUBSTRING(h, 16, 15), 16, 10) AS UNSIGNED)), 0) AS b
       FROM (SELECT MD5(${obj}) AS h FROM ${qi(db)}.${qi(table)}) x`,
  );
  return { rows: Number(r.n), checksum: `${r.a}:${r.b}` };
}

const BINARY_TYPES = /^(binary|varbinary|tinyblob|blob|mediumblob|longblob|bit|geometry|point|linestring|polygon|multipoint|multilinestring|multipolygon|geomcollection|geometrycollection)$/i;

async function snapshotDb(url: string, mode: DataMode, ignored: Set<string>): Promise<Snapshot> {
  const db = databaseOf(url);
  return withConn(url, async (c) => {
    await c.query(`SET SESSION information_schema_stats_expiry = 0`).catch(() => {});
    const schema = await readSchema(c, db, ignored);
    const data: Record<string, TableData> = {};
    const history: Record<string, string> = {};
    const tables = await rows(c, `SELECT TABLE_NAME t FROM information_schema.TABLES WHERE TABLE_SCHEMA = ? AND TABLE_TYPE = 'BASE TABLE' ORDER BY 1`, [db]);
    for (const r of tables) {
      const t = String(r.t);
      if (isIgnored(t, ignored)) {
        const h = await readTable(c, db, t, isIgnored(t, KNOWN_HISTORY) ? 'checksum' : 'count');
        history[t] = `${h.rows}:${h.checksum}`;
      } else if (mode !== 'off') data[t] = await readTable(c, db, t, mode);
      else data[t] = { rows: 0, checksum: null };
    }
    return { schema, data, history, storage: {}, dbBytes: await dbBytes(c, db) };
  });
}

async function dbBytes(c: Conn, db: string): Promise<number> {
  const [r] = await rows(c, `SELECT COALESCE(SUM(DATA_LENGTH + INDEX_LENGTH), 0) AS b FROM information_schema.TABLES WHERE TABLE_SCHEMA = ?`, [db]);
  return Number(r.b);
}

const BLOCKING: Record<string, LockObservation['blocks']> = {
  EXCLUSIVE: 'reads and writes',
  SHARED_NO_READ_WRITE: 'reads and writes',
  SHARED_NO_WRITE: 'writes',
  SHARED_READ_ONLY: 'writes',
};

const clean = (q: string) => q.replace(/\s+/g, ' ').trim().slice(0, 500);

class MysqlMonitor implements EngineMonitor {
  readonly locks: LockObservation[] = [];
  errors = 0;
  private c: Conn | undefined;
  private running = false;
  private timer: NodeJS.Timeout | undefined;
  private inflight: Promise<void> = Promise.resolve();
  private phase = 'up';
  private open = new Map<string, { first: number; last: number; table: string; mode: string; query: string; phase: string }>();
  private statements = new Map<string, StatementObservation>();
  private peak = 0;
  private lastSize = 0;
  private db: string;

  constructor(private url: string, private pollMs: number) {
    this.db = databaseOf(url);
  }

  async connect() {
    this.c = await connect(this.url);
    await this.c.query(`SET SESSION information_schema_stats_expiry = 0`).catch(() => {});
  }

  async walPosition() {
    return null;
  }

  async walSince() {
    return null;
  }

  start(phase: string, startBytes: number) {
    this.phase = phase;
    this.peak = startBytes;
    this.lastSize = 0;
    this.running = true;
    const tick = () => {
      if (!this.running) return;
      this.inflight = this.poll().catch(() => {
        this.errors++;
      });
      void this.inflight.then(() => {
        if (this.running) this.timer = setTimeout(tick, this.pollMs);
      });
    };
    tick();
  }

  private async poll() {
    const c = this.c!;
    const now = Date.now();
    const locks = await rows(
      c,
      `SELECT m.OBJECT_NAME AS tbl, m.LOCK_TYPE AS mode, t.PROCESSLIST_ID AS pid, t.PROCESSLIST_INFO AS query
         FROM performance_schema.metadata_locks m
         JOIN performance_schema.threads t ON t.THREAD_ID = m.OWNER_THREAD_ID
        WHERE m.OBJECT_TYPE = 'TABLE' AND m.OBJECT_SCHEMA = ? AND m.LOCK_STATUS = 'GRANTED'
          AND m.LOCK_TYPE IN ('EXCLUSIVE', 'SHARED_NO_READ_WRITE', 'SHARED_NO_WRITE', 'SHARED_READ_ONLY')
          AND m.OBJECT_NAME NOT LIKE '#sql%' AND (t.PROCESSLIST_ID IS NULL OR t.PROCESSLIST_ID <> CONNECTION_ID())`,
      [this.db],
    );
    const stmts = await rows(
      c,
      `SELECT ID AS pid, INFO AS query, TIME AS secs FROM information_schema.PROCESSLIST
        WHERE DB = ? AND ID <> CONNECTION_ID() AND COMMAND = 'Query' AND INFO IS NOT NULL`,
      [this.db],
    );
    if (now - this.lastSize >= 500) {
      this.lastSize = now;
      const size = await dbBytes(c, this.db);
      if (size > this.peak) this.peak = size;
    }
    const seen = new Set<string>();
    for (const r of locks) {
      const key = `${r.pid}|${r.tbl}|${r.mode}`;
      seen.add(key);
      const o = this.open.get(key);
      if (o) {
        o.last = now;
        if (!o.query && r.query) o.query = clean(String(r.query));
      } else this.open.set(key, { first: now, last: now, table: String(r.tbl), mode: String(r.mode), query: clean(String(r.query ?? '')), phase: this.phase });
    }
    for (const [key, o] of this.open) if (!seen.has(key)) this.close(key, o);
    for (const r of stmts) {
      const q = clean(String(r.query));
      const key = `${r.pid}|${q}`;
      const prev = this.statements.get(key);
      const first = prev ? (prev as StatementObservation & { first: number }).first : now;
      const ms = Math.max(Number(r.secs) * 1000, now - first);
      this.statements.set(key, Object.assign({ phase: prev?.phase ?? this.phase, query: q, ms }, { first }));
    }
  }

  private close(key: string, o: { first: number; last: number; table: string; mode: string; query: string; phase: string }) {
    this.open.delete(key);
    this.locks.push({ phase: o.phase, table: o.table, mode: o.mode, blocks: BLOCKING[o.mode], heldMs: o.last - o.first, query: o.query });
  }

  async stop() {
    this.running = false;
    if (this.timer) clearTimeout(this.timer);
    await this.inflight;
    for (const [key, o] of this.open) this.close(key, o);
    return this.peak;
  }

  statementList() {
    return [...this.statements.values()].map(({ phase, query, ms }) => ({ phase, query, ms })).sort((a, b) => b.ms - a.ms);
  }

  async end() {
    await this.c?.end().catch(() => {});
  }
}

export const mysql: Engine = {
  name: 'mysql',
  label: 'MySQL',
  defaultPort: '3306',
  build,
  drop,
  snapshot: snapshotDb,
  async execSql(url, sql) {
    try {
      await withConn(url, (c) => c.query(sql));
      return { ok: true, output: '' };
    } catch (err) {
      return { ok: false, output: (err as Error).message };
    }
  },
  env: (_url, v) => ({
    MYSQL_HOST: v.host,
    MYSQL_TCP_PORT: v.port,
    MYSQL_PWD: v.password,
    DB_HOST: v.host,
    DB_PORT: v.port,
    DB_USERNAME: v.user,
    DB_USER: v.user,
    DB_PASSWORD: v.password,
    DB_DATABASE: v.database,
    DB_NAME: v.database,
  }),
  jdbcUrl: (host, port, database) => `jdbc:mysql://${host}:${port}/${database}`,
  monitor: (url, pollMs) => new MysqlMonitor(url, pollMs),
};
