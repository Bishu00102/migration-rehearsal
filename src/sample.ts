// Copying a database table by table: the schema with pg_dump, the rows with COPY, so rows
// can be sampled and masked on their way out of the source.
//
//   1. pg_dump --schema-only; restore the pre-data section (tables, types, functions)
//   2. COPY each table: small tables whole, big ones with TABLESAMPLE BERNOULLI, masks in the SELECT
//   3. delete rows whose foreign-key parent was not sampled, until none are left
//   4. restore the post-data section (indexes, constraints, triggers), set sequences, ANALYZE
import { pipeline } from 'node:stream/promises';
import pg from 'pg';
import { from as copyFrom, to as copyTo } from 'pg-copy-streams';
import { dumpFrom, quoteIdent, redact, restoreDump } from './db.js';
import { maskExpression, qualified, readColumns, type ColumnInfo, type MaskedColumn } from './mask.js';
import { NS_FILTER } from './snapshot.js';

export interface CopyPlan {
  /** 100 copies every row. */
  percent: number;
  seed: number;
  /** Tables with fewer rows than this are copied whole. */
  fullCopyBelowRows: number;
  masks: MaskedColumn[];
  salt: string;
}

export interface CopyResult {
  sourceRows: number;
  copiedRows: number;
  sampledTables: number;
  orphansDeleted: number;
}

interface TableInfo {
  table: string;
  estRows: number;
}

async function connect(url: string, app: string): Promise<pg.Client> {
  const c = new pg.Client({ connectionString: url, application_name: app });
  await c.connect();
  return c;
}

async function listTables(c: pg.Client): Promise<TableInfo[]> {
  const res = await c.query(`
    SELECT n.nspname || '.' || cl.relname AS table, cl.reltuples::bigint AS est
      FROM pg_class cl JOIN pg_namespace n ON n.oid = cl.relnamespace
     WHERE cl.relkind = 'r' AND ${NS_FILTER}
       AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.classid = 'pg_class'::regclass AND d.objid = cl.oid AND d.deptype = 'e')
     ORDER BY 1`);
  const out: TableInfo[] = [];
  for (const r of res.rows) {
    let est = Number(r.est);
    // Never analyzed (-1) or tiny estimates: count, it's cheap for small tables and exact.
    if (est < 0) {
      const n = await c.query(`SELECT count(*)::bigint AS n FROM ${qualified(r.table)}`);
      est = Number(n.rows[0].n);
    }
    out.push({ table: r.table, estRows: est });
  }
  return out;
}

interface ForeignKey {
  child: string;
  childCols: string[];
  parent: string;
  parentCols: string[];
}

async function listForeignKeys(c: pg.Client): Promise<ForeignKey[]> {
  const res = await c.query(`
    SELECT cn.nspname || '.' || cc.relname AS child, pn.nspname || '.' || pc.relname AS parent,
           ARRAY(SELECT a.attname::text FROM unnest(con.conkey) WITH ORDINALITY k(n, i) JOIN pg_attribute a ON a.attrelid = con.conrelid AND a.attnum = k.n ORDER BY k.i) AS child_cols,
           ARRAY(SELECT a.attname::text FROM unnest(con.confkey) WITH ORDINALITY k(n, i) JOIN pg_attribute a ON a.attrelid = con.confrelid AND a.attnum = k.n ORDER BY k.i) AS parent_cols
      FROM pg_constraint con
      JOIN pg_class cc ON cc.oid = con.conrelid JOIN pg_namespace cn ON cn.oid = cc.relnamespace
      JOIN pg_class pc ON pc.oid = con.confrelid JOIN pg_namespace pn ON pn.oid = pc.relnamespace
     WHERE con.contype = 'f' AND cc.relkind IN ('r', 'p') AND con.conparentid = 0`);
  return res.rows.map((r) => ({ child: r.child, parent: r.parent, childCols: r.child_cols, parentCols: r.parent_cols }));
}

function selectList(table: string, columns: ColumnInfo[], plan: CopyPlan): { cols: string[]; exprs: string[] } {
  const cols: string[] = [];
  const exprs: string[] = [];
  for (const c of columns.filter((x) => x.table === table && !x.generated)) {
    const m = plan.masks.find((x) => x.table === table && x.column === c.column);
    cols.push(quoteIdent(c.column));
    exprs.push(m ? `${maskExpression(quoteIdent(c.column), c.type, m.strategy, plan.salt, c.notNull)} AS ${quoteIdent(c.column)}` : quoteIdent(c.column));
  }
  return { cols, exprs };
}

export async function copyDatabase(sourceUrl: string, targetUrl: string, plan: CopyPlan, verbose: boolean, log: (m: string) => void): Promise<CopyResult> {
  log(`Reading the schema of ${redact(sourceUrl)} with pg_dump`);
  const dump = await dumpFrom(sourceUrl, verbose, ['--schema-only']);
  const src = await connect(sourceUrl, 'migration-rehearsal-copy');
  const dst = await connect(targetUrl, 'migration-rehearsal-copy');
  const result: CopyResult = { sourceRows: 0, copiedRows: 0, sampledTables: 0, orphansDeleted: 0 };
  try {
    await restoreDump(dump.file, targetUrl, verbose, ['--section=pre-data']);
    // One consistent view of the source for every table.
    await src.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
    const columns = await readColumns(src, NS_FILTER);
    const tables = await listTables(src);
    const sampled = new Set<string>();
    const what = plan.percent < 100 ? `a ${plan.percent}% sample of` : 'all';
    log(`Copying ${what} the rows of ${tables.length} tables${plan.masks.length ? `, masking ${plan.masks.length} columns` : ''}`);
    for (const t of tables) {
      const { cols, exprs } = selectList(t.table, columns, plan);
      if (!cols.length) continue;
      const sample = plan.percent < 100 && t.estRows >= plan.fullCopyBelowRows;
      if (sample) sampled.add(t.table);
      // ONLY: with table inheritance, each child table is copied on its own.
      const from = sample ? `ONLY ${qualified(t.table)} TABLESAMPLE BERNOULLI (${plan.percent}) REPEATABLE (${Math.trunc(plan.seed)})` : `ONLY ${qualified(t.table)}`;
      const out = src.query(copyTo(`COPY (SELECT ${exprs.join(', ')} FROM ${from}) TO STDOUT`));
      const into = dst.query(copyFrom(`COPY ${qualified(t.table)} (${cols.join(', ')}) FROM STDIN`));
      try {
        await pipeline(out, into);
      } catch (err) {
        throw new Error(`Copying ${t.table} failed: ${(err as Error).message}`);
      }
      const copied = Number((into as unknown as { rowCount?: number }).rowCount ?? 0);
      result.copiedRows += copied;
      result.sourceRows += sample ? Math.max(t.estRows, copied) : copied;
    }
    result.sampledTables = sampled.size;

    if (sampled.size) {
      // A sampled child row may point at a parent row that was not sampled. Delete those,
      // repeatedly, since deleting a parent can orphan its own children.
      // Parents may be partitioned tables (their rows live in the partitions) or extension
      // tables; both exist in the copy. A partitioned child is cleaned through its root.
      const fks = await listForeignKeys(src);
      for (let pass = 0; pass < 25; pass++) {
        let deleted = 0;
        for (const fk of fks) {
          const notNull = fk.childCols.map((c) => `c.${quoteIdent(c)} IS NOT NULL`).join(' AND ');
          const match = fk.childCols.map((c, i) => `p.${quoteIdent(fk.parentCols[i])} = c.${quoteIdent(c)}`).join(' AND ');
          const res = await dst.query(`DELETE FROM ${qualified(fk.child)} c WHERE ${notNull} AND NOT EXISTS (SELECT 1 FROM ${qualified(fk.parent)} p WHERE ${match})`);
          deleted += res.rowCount ?? 0;
        }
        result.orphansDeleted += deleted;
        result.copiedRows -= deleted;
        if (!deleted) break;
      }
    }

    const seqs = await src.query(`SELECT schemaname, sequencename, last_value FROM pg_sequences WHERE last_value IS NOT NULL`);
    await src.query('COMMIT');
    log('Creating indexes and constraints');
    await restoreDump(dump.file, targetUrl, verbose, ['--section=post-data']);
    for (const s of seqs.rows) {
      await dst
        .query(`SELECT setval($1::regclass, $2, true)`, [`${quoteIdent(s.schemaname)}.${quoteIdent(s.sequencename)}`, s.last_value])
        .catch(() => {});
    }
    await dst.query('ANALYZE');
    return result;
  } finally {
    dump.cleanup();
    await src.end().catch(() => {});
    await dst.end().catch(() => {});
  }
}
