// Reads a database's schema and a fingerprint of its data.
import type pg from 'pg';
import { quoteIdent } from './db.js';
import type { DataMode, Relation, Rewrite, SchemaSnapshot, Snapshot, TableData } from './types.js';

/** Migration-history tables of common tools. Their rows change on every run, so they are skipped. */
export const DEFAULT_IGNORED_TABLES = [
  'schema_migrations', // Rails, golang-migrate, dbmate
  'ar_internal_metadata', // Rails
  '_prisma_migrations', // Prisma
  'django_migrations', // Django
  'alembic_version', // Alembic
  'flyway_schema_history', // Flyway
  'databasechangelog', // Liquibase
  'databasechangeloglock',
  'knex_migrations', // Knex
  'knex_migrations_lock',
  '__EFMigrationsHistory', // Entity Framework
  'SequelizeMeta', // Sequelize
  'goose_db_version', // goose
  'schema_version',
  'migrations', // TypeORM, Laravel
  'pgmigrations', // node-pg-migrate
  '__drizzle_migrations', // Drizzle
  'kysely_migration', // Kysely
  'kysely_migration_lock',
  'atlas_schema_revisions', // Atlas
  'gorp_migrations', // sql-migrate
  '_sqlx_migrations', // sqlx
  'seaql_migrations', // SeaORM
  'phinxlog', // Phinx
  'doctrine_migration_versions', // Doctrine
];

// Schemas that belong to Postgres itself.
export const NS_FILTER = `n.nspname NOT IN ('pg_catalog', 'information_schema') AND n.nspname NOT LIKE 'pg\\_toast%' AND n.nspname NOT LIKE 'pg\\_temp%'`;

// Objects created by an extension belong to the extension, not to your migrations.
const notFromExtension = (catalog: string, oidExpr: string) =>
  `NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.classid = '${catalog}'::regclass AND d.objid = ${oidExpr} AND d.deptype = 'e')`;

const KIND: Record<string, string> = { r: 'table', p: 'partitioned table', f: 'foreign table' };

export function isIgnored(table: string | undefined, ignored: Set<string>): boolean {
  if (!table) return false;
  if (ignored.has(table)) return true;
  const bare = table.slice(table.indexOf('.') + 1);
  return ignored.has(bare);
}

export async function readSchema(c: pg.Client, ignored: Set<string>): Promise<SchemaSnapshot> {
  const out: SchemaSnapshot = {};
  const put = (key: string, def: string, table?: string) => {
    if (!isIgnored(table, ignored)) out[key] = table ? { def, table } : { def };
  };

  for (const r of (await c.query(`SELECT n.nspname FROM pg_namespace n WHERE ${NS_FILTER} AND ${notFromExtension('pg_namespace', 'n.oid')}`)).rows) {
    put(`schema ${r.nspname}`, '');
  }

  for (const r of (await c.query(`SELECT extname, extversion FROM pg_extension`)).rows) {
    put(`extension ${r.extname}`, `version ${r.extversion}`);
  }

  const rels = await c.query(`
    SELECT n.nspname, c.relname, c.relkind, c.relpersistence, c.relrowsecurity,
           CASE WHEN c.relkind IN ('v', 'm') THEN pg_get_viewdef(c.oid, true) END AS viewdef,
           (SELECT format('%s.%s', tn.nspname, tc.relname)
              FROM pg_depend d JOIN pg_class tc ON tc.oid = d.refobjid JOIN pg_namespace tn ON tn.oid = tc.relnamespace
             WHERE c.relkind = 'S' AND d.classid = 'pg_class'::regclass AND d.objid = c.oid
               AND d.refclassid = 'pg_class'::regclass AND d.deptype IN ('a', 'i') LIMIT 1) AS owner_table,
           s.seqtypid::regtype::text AS seqtype, s.seqstart, s.seqincrement, s.seqmin, s.seqmax, s.seqcycle
      FROM pg_class c
      JOIN pg_namespace n ON n.oid = c.relnamespace
      LEFT JOIN pg_sequence s ON s.seqrelid = c.oid
     WHERE c.relkind IN ('r', 'p', 'f', 'v', 'm', 'S') AND ${NS_FILTER} AND ${notFromExtension('pg_class', 'c.oid')}`);
  for (const r of rels.rows) {
    const name = `${r.nspname}.${r.relname}`;
    if (r.relkind === 'v') put(`view ${name}`, r.viewdef, name);
    else if (r.relkind === 'm') put(`materialized view ${name}`, r.viewdef, name);
    else if (r.relkind === 'S') {
      put(
        `sequence ${name}`,
        `${r.seqtype} start ${r.seqstart} increment ${r.seqincrement} min ${r.seqmin} max ${r.seqmax}${r.seqcycle ? ' cycle' : ''}`,
        r.owner_table ?? name,
      );
    } else {
      const flags = [r.relpersistence === 'u' ? 'unlogged' : '', r.relrowsecurity ? 'row level security' : ''].filter(Boolean);
      put(`${KIND[r.relkind]} ${name}`, flags.join(', '), name);
    }
  }

  const cols = await c.query(`
    SELECT n.nspname, c.relname, a.attname, format_type(a.atttypid, a.atttypmod) AS type, a.attnotnull,
           pg_get_expr(ad.adbin, ad.adrelid) AS def, a.attidentity, a.attgenerated,
           CASE WHEN a.attcollation <> t.typcollation THEN co.collname END AS collation
      FROM pg_attribute a
      JOIN pg_class c ON c.oid = a.attrelid
      JOIN pg_namespace n ON n.oid = c.relnamespace
      JOIN pg_type t ON t.oid = a.atttypid
      LEFT JOIN pg_attrdef ad ON ad.adrelid = a.attrelid AND ad.adnum = a.attnum
      LEFT JOIN pg_collation co ON co.oid = a.attcollation
     WHERE a.attnum > 0 AND NOT a.attisdropped AND c.relkind IN ('r', 'p', 'f')
       AND ${NS_FILTER} AND ${notFromExtension('pg_class', 'c.oid')}`);
  for (const r of cols.rows) {
    const parts = [r.type];
    if (r.attnotnull) parts.push('NOT NULL');
    if (r.attgenerated === 's') parts.push(`GENERATED ALWAYS AS (${r.def}) STORED`);
    else if (r.def !== null) parts.push(`DEFAULT ${r.def}`);
    if (r.attidentity === 'a') parts.push('GENERATED ALWAYS AS IDENTITY');
    if (r.attidentity === 'd') parts.push('GENERATED BY DEFAULT AS IDENTITY');
    if (r.collation) parts.push(`COLLATE ${r.collation}`);
    put(`column ${r.nspname}.${r.relname}.${r.attname}`, parts.join(' '), `${r.nspname}.${r.relname}`);
  }

  const cons = await c.query(`
    SELECT n.nspname, c.relname, con.conname, pg_get_constraintdef(con.oid, true) AS def, con.convalidated
      FROM pg_constraint con
      JOIN pg_class c ON c.oid = con.conrelid
      JOIN pg_namespace n ON n.oid = c.relnamespace
     WHERE ${NS_FILTER} AND ${notFromExtension('pg_class', 'c.oid')}`);
  for (const r of cons.rows) {
    put(`constraint ${r.nspname}.${r.relname}.${r.conname}`, r.def + (r.convalidated ? '' : ' (not validated)'), `${r.nspname}.${r.relname}`);
  }

  const idx = await c.query(`
    SELECT n.nspname, ci.relname AS index, tc.relname AS tbl, pg_get_indexdef(i.indexrelid) AS def, i.indisvalid
      FROM pg_index i
      JOIN pg_class ci ON ci.oid = i.indexrelid
      JOIN pg_class tc ON tc.oid = i.indrelid
      JOIN pg_namespace n ON n.oid = ci.relnamespace
     WHERE tc.relkind IN ('r', 'p', 'm') AND ${NS_FILTER} AND ${notFromExtension('pg_class', 'tc.oid')}`);
  for (const r of idx.rows) {
    put(`index ${r.nspname}.${r.index}`, r.def + (r.indisvalid ? '' : ' (INVALID)'), `${r.nspname}.${r.tbl}`);
  }

  const trg = await c.query(`
    SELECT n.nspname, c.relname, t.tgname, pg_get_triggerdef(t.oid, true) AS def, t.tgenabled
      FROM pg_trigger t
      JOIN pg_class c ON c.oid = t.tgrelid
      JOIN pg_namespace n ON n.oid = c.relnamespace
     WHERE NOT t.tgisinternal AND ${NS_FILTER}`);
  for (const r of trg.rows) {
    put(`trigger ${r.nspname}.${r.relname}.${r.tgname}`, r.def + (r.tgenabled === 'D' ? ' (disabled)' : ''), `${r.nspname}.${r.relname}`);
  }

  const pol = await c.query(`
    SELECT pn.nspname, c.relname, p.polname, p.polcmd, p.polpermissive,
           pg_get_expr(p.polqual, p.polrelid) AS qual, pg_get_expr(p.polwithcheck, p.polrelid) AS chk,
           (SELECT string_agg(CASE WHEN r = 0 THEN 'public' ELSE r::regrole::text END, ',' ORDER BY 1) FROM unnest(p.polroles) r) AS roles
      FROM pg_policy p
      JOIN pg_class c ON c.oid = p.polrelid
      JOIN pg_namespace pn ON pn.oid = c.relnamespace`);
  for (const r of pol.rows) {
    put(
      `policy ${r.nspname}.${r.relname}.${r.polname}`,
      `${r.polpermissive ? 'permissive' : 'restrictive'} for ${r.polcmd} to ${r.roles} using (${r.qual ?? ''}) with check (${r.chk ?? ''})`,
      `${r.nspname}.${r.relname}`,
    );
  }

  const types = await c.query(`
    SELECT n.nspname, t.typname, t.typtype,
           (SELECT string_agg(quote_literal(e.enumlabel), ', ' ORDER BY e.enumsortorder) FROM pg_enum e WHERE e.enumtypid = t.oid) AS labels,
           format_type(t.typbasetype, t.typtypmod) AS base, t.typnotnull, t.typdefault,
           (SELECT string_agg(pg_get_constraintdef(con.oid, true), ' ' ORDER BY con.conname) FROM pg_constraint con WHERE con.contypid = t.oid) AS checks
      FROM pg_type t
      JOIN pg_namespace n ON n.oid = t.typnamespace
     WHERE t.typtype IN ('e', 'd') AND ${NS_FILTER} AND ${notFromExtension('pg_type', 't.oid')}`);
  for (const r of types.rows) {
    if (r.typtype === 'e') put(`enum ${r.nspname}.${r.typname}`, `(${r.labels ?? ''})`);
    else {
      const parts = [r.base];
      if (r.typnotnull) parts.push('NOT NULL');
      if (r.typdefault !== null) parts.push(`DEFAULT ${r.typdefault}`);
      if (r.checks) parts.push(r.checks);
      put(`domain ${r.nspname}.${r.typname}`, parts.join(' '));
    }
  }

  const fns = await c.query(`
    SELECT n.nspname, p.proname, pg_get_function_identity_arguments(p.oid) AS args, p.prokind,
           md5(pg_get_functiondef(p.oid)) AS hash
      FROM pg_proc p
      JOIN pg_namespace n ON n.oid = p.pronamespace
     WHERE p.prokind IN ('f', 'p') AND ${NS_FILTER} AND ${notFromExtension('pg_proc', 'p.oid')}`);
  for (const r of fns.rows) {
    put(`${r.prokind === 'p' ? 'procedure' : 'function'} ${r.nspname}.${r.proname}(${r.args})`, `definition md5 ${r.hash}`);
  }

  return out;
}

/** Tables whose rows are fingerprinted, as "schema.table". */
export async function listDataTables(c: pg.Client, ignored: Set<string>): Promise<string[]> {
  const res = await c.query(`
    SELECT n.nspname, c.relname FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
     WHERE c.relkind = 'r' AND ${NS_FILTER} AND ${notFromExtension('pg_class', 'c.oid')}
     ORDER BY 1, 2`);
  return res.rows.map((r) => `${r.nspname}.${r.relname}`).filter((t) => !isIgnored(t, ignored));
}

function qualified(table: string): string {
  const dot = table.indexOf('.');
  return `${quoteIdent(table.slice(0, dot))}.${quoteIdent(table.slice(dot + 1))}`;
}

/**
 * Row count plus an order-independent fingerprint of every row. Rows go through to_jsonb,
 * whose keys are sorted, so the fingerprint ignores column order (a column that is dropped
 * and added back lands at the end of the table but holds the same data).
 */
export async function readTable(c: pg.Client, table: string, mode: DataMode): Promise<TableData> {
  if (mode === 'count') {
    const r = await c.query(`SELECT count(*)::bigint AS n FROM ${qualified(table)}`);
    return { rows: Number(r.rows[0].n), checksum: null };
  }
  const r = await c.query(`
    SELECT count(*)::bigint AS n,
           coalesce(sum(('x' || substr(h, 1, 16))::bit(64)::bigint), 0)::text AS a,
           coalesce(sum(('x' || substr(h, 17, 16))::bit(64)::bigint), 0)::text AS b
      FROM (SELECT md5(to_jsonb(t)::text) AS h FROM ${qualified(table)} AS t) s`);
  return { rows: Number(r.rows[0].n), checksum: `${r.rows[0].a}:${r.rows[0].b}` };
}

/** Physical files of every table and index. */
export async function readStorage(c: pg.Client, ignored: Set<string>): Promise<Record<string, Relation>> {
  const res = await c.query(`
    SELECT n.nspname, c.relname, c.relkind, c.oid::text AS oid, pg_relation_filenode(c.oid)::text AS filenode,
           CASE WHEN c.relkind = 'i' THEN pg_relation_size(c.oid) ELSE pg_total_relation_size(c.oid) END AS bytes,
           tn.nspname AS tschema, tc.relname AS tname
      FROM pg_class c
      JOIN pg_namespace n ON n.oid = c.relnamespace
      LEFT JOIN pg_index i ON i.indexrelid = c.oid
      LEFT JOIN pg_class tc ON tc.oid = i.indrelid
      LEFT JOIN pg_namespace tn ON tn.oid = tc.relnamespace
     WHERE c.relkind IN ('r', 'm', 'i') AND ${NS_FILTER} AND ${notFromExtension('pg_class', 'c.oid')}`);
  const out: Record<string, Relation> = {};
  for (const r of res.rows) {
    const name = `${r.nspname}.${r.relname}`;
    const table = r.relkind === 'i' ? `${r.tschema}.${r.tname}` : name;
    if (isIgnored(table, ignored)) continue;
    out[`${r.relkind === 'i' ? 'index' : 'table'} ${name}`] = {
      kind: r.relkind === 'i' ? 'index' : 'table',
      table,
      oid: r.oid,
      filenode: r.filenode ?? '',
      bytes: Number(r.bytes),
    };
  }
  return out;
}

const KNOWN_HISTORY = new Set(DEFAULT_IGNORED_TABLES);

/**
 * Fingerprints of skipped tables, so step counting and "did anything change" still see them.
 * Known migration-history tables are small and get a checksum. Tables the user skipped with
 * --ignore-table may be big (an audit log), so they only get a row count.
 */
export async function readHistory(c: pg.Client, ignored: Set<string>): Promise<Record<string, string>> {
  const res = await c.query(`
    SELECT n.nspname, c.relname FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
     WHERE c.relkind = 'r' AND ${NS_FILTER}`);
  const out: Record<string, string> = {};
  for (const r of res.rows) {
    const table = `${r.nspname}.${r.relname}`;
    if (!isIgnored(table, ignored)) continue;
    try {
      const t = await readTable(c, table, isIgnored(table, KNOWN_HISTORY) ? 'checksum' : 'count');
      out[table] = `${t.rows}:${t.checksum}`;
    } catch {
      // A table we may not read is simply not tracked.
    }
  }
  return out;
}

export async function snapshot(c: pg.Client, mode: DataMode, ignored: Set<string>): Promise<Snapshot> {
  const schema = await readSchema(c, ignored);
  const data: Record<string, TableData> = {};
  if (mode !== 'off') {
    for (const table of await listDataTables(c, ignored)) data[table] = await readTable(c, table, mode);
  }
  const history = await readHistory(c, ignored);
  const storage = await readStorage(c, ignored);
  const dbBytes = Number((await c.query('SELECT pg_database_size(current_database()) AS b')).rows[0].b);
  return { schema, data, history, storage, dbBytes };
}

/** How many rows the history tables gained between two snapshots: a count of applied migrations. */
export function appliedCount(before: Snapshot, after: Snapshot): number {
  let n = 0;
  for (const [table, fp] of Object.entries(after.history)) {
    const rowsAfter = Number(fp.split(':')[0]);
    const rowsBefore = before.history[table] ? Number(before.history[table].split(':')[0]) : 0;
    n += Math.max(0, rowsAfter - rowsBefore);
  }
  return n;
}

/** Tables and indexes that kept their identity but got new files: Postgres rewrote them. */
export function findRewrites(before: Snapshot, after: Snapshot): Rewrite[] {
  const out: Rewrite[] = [];
  for (const [key, a] of Object.entries(after.storage)) {
    const b = before.storage[key];
    if (!b || b.oid !== a.oid || b.filenode === a.filenode) continue;
    const rowsBefore = before.data[a.table]?.rows ?? 0;
    const rowsAfter = after.data[a.table]?.rows ?? 0;
    // TRUNCATE also swaps files; that is data removal, which other checks report.
    if (a.kind === 'table' && rowsBefore > 0 && rowsAfter === 0) continue;
    out.push({ kind: a.kind, name: key.slice(key.indexOf(' ') + 1), table: a.table, bytesBefore: b.bytes, bytesAfter: a.bytes, rows: rowsAfter });
  }
  return out.sort((x, y) => y.bytesAfter - x.bytesAfter);
}
