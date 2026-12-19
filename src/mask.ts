// Masking personal data. Masks are SQL expressions, so they run inside Postgres: in the
// SELECT that copies rows out of the source (so unmasked rows never leave it), or as an
// UPDATE on the scratch copy. They are deterministic: the same value always gets the same
// mask, so joins on masked columns and unique constraints keep working.
import type pg from 'pg';
import { quoteIdent } from './db.js';
import type { MaskOptions, MaskStrategy } from './types.js';

export interface ColumnInfo {
  table: string; // schema.table
  column: string;
  type: string; // format_type()
  notNull: boolean;
  generated: boolean;
}

export interface MaskedColumn {
  table: string;
  column: string;
  strategy: MaskStrategy;
  /** Why: "default rule" or "--mask-column". */
  source: 'default' | 'explicit';
}

const TEXTY = /^(text|character varying|varchar|character|char|citext|bpchar)\b/;
const DATEISH = /^(date|timestamp)/;
const PEOPLE_TABLE = /(user|customer|person|people|member|employee|staff|contact|account|patient|client|profile|subscriber|author|buyer|seller|driver|guest|lead)/;

/** The default rule for a column, if any. */
export function defaultStrategy(c: ColumnInfo): MaskStrategy | undefined {
  const name = c.column.toLowerCase();
  const table = c.table.slice(c.table.indexOf('.') + 1).toLowerCase();
  if (c.generated) return undefined;
  if (TEXTY.test(c.type)) {
    if (/(^|_)e?mail(_?address)?$/.test(name)) return 'email';
    if (/(^|_)(phone|mobile|cell|telephone|tel|fax)(_?(number|no))?$/.test(name)) return 'phone';
    if (/(^|_)(first|last|middle|full|given|family|sur|maiden|display|legal|contact)_?name$/.test(name)) return 'name';
    if (name === 'name' && PEOPLE_TABLE.test(table)) return 'name';
    if (/(^|_)(street|address(_?line)?\d?|addr\d?)$/.test(name)) return 'address';
    if (/(^|_)(ip|ip_?addr(ess)?|last_ip|remote_ip|client_ip)$/.test(name)) return 'ip';
    if (/(password|passwd|secret|token|api_?key|private_?key|otp|totp|salt|ssn|social_security|tax_?id|national_?id|passport|iban|account_?number|card_?number|cc_?number|cvv)/.test(name)) {
      return 'hash';
    }
  }
  if (c.type === 'inet' && /(^|_)ip/.test(name)) return 'ip';
  if (DATEISH.test(c.type) && /(^|_)(birth_?date|date_?of_?birth|dob|birthday)$/.test(name)) return 'date';
  return undefined;
}

/** Which columns to mask, and how. Explicit rules win; "keep" turns a default off. */
export function planMasks(columns: ColumnInfo[], opts: MaskOptions): MaskedColumn[] {
  const explicit = new Map<string, MaskStrategy>();
  for (const [key, strategy] of Object.entries(opts.columns)) {
    explicit.set(key.split('.').length === 2 ? `public.${key}` : key, strategy);
  }
  const out: MaskedColumn[] = [];
  for (const c of columns) {
    const key = `${c.table}.${c.column}`;
    const forced = explicit.get(key);
    if (forced) {
      if (forced !== 'keep') out.push({ table: c.table, column: c.column, strategy: forced, source: 'explicit' });
      continue;
    }
    const d = opts.defaults ? defaultStrategy(c) : undefined;
    if (d) out.push({ table: c.table, column: c.column, strategy: d, source: 'default' });
  }
  return out;
}

const lit = (s: string) => `'${s.replace(/'/g, "''")}'`;

/** A SQL expression that masks `expr` (a column of type `type`), keeping NULLs. */
export function maskExpression(expr: string, type: string, strategy: MaskStrategy, salt: string, notNull = false): string {
  const h = `md5(${lit(salt)} || ${expr}::text)`;
  let body: string;
  switch (strategy) {
    case 'keep':
      return expr;
    case 'email':
      body = `'user_' || left(${h}, 12) || '@example.invalid'`;
      break;
    case 'name':
      body = `'Person ' || upper(left(${h}, 6))`;
      break;
    case 'phone':
      // 14 digits (10^14 values) keep a unique phone column unique; 15 characters fit E.164.
      body = `'+' || lpad(((('x' || left(${h}, 12))::bit(48)::bigint) % 100000000000000)::text, 14, '0')`;
      break;
    case 'address':
      body = `(((('x' || left(${h}, 4))::bit(16)::int) % 9000) + 100)::text || ' Example Street'`;
      break;
    case 'hash':
      body = h;
      break;
    case 'redact':
      body = `'REDACTED'`;
      break;
    case 'null':
      // A NOT NULL column can't be emptied; redact it instead.
      if (notNull) return maskExpression(expr, type, 'redact', salt);
      return `NULL::${type}`;
    case 'ip':
      body = `'10.' || get_byte(decode(${h}, 'hex'), 0) || '.' || get_byte(decode(${h}, 'hex'), 1) || '.' || get_byte(decode(${h}, 'hex'), 2)`;
      break;
    case 'date':
      // Keep the year, drop the day: enough for age-based logic, not enough to identify.
      return `(date_trunc('year', ${expr}))::${type}`;
    default:
      throw new Error(`Unknown mask strategy "${strategy as string}"`);
  }
  return `(CASE WHEN ${expr} IS NULL THEN NULL ELSE (${body}) END)::${type}`;
}

/** Columns of every table, for planning masks and building COPY column lists. */
export async function readColumns(c: pg.Client, nsFilter: string): Promise<ColumnInfo[]> {
  const res = await c.query(`
    SELECT n.nspname || '.' || cl.relname AS table, a.attname AS column,
           format_type(a.atttypid, a.atttypmod) AS type, a.attnotnull AS not_null,
           a.attgenerated <> '' AS generated
      FROM pg_attribute a
      JOIN pg_class cl ON cl.oid = a.attrelid
      JOIN pg_namespace n ON n.oid = cl.relnamespace
     WHERE cl.relkind IN ('r', 'p') AND a.attnum > 0 AND NOT a.attisdropped AND ${nsFilter}
       AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.classid = 'pg_class'::regclass AND d.objid = cl.oid AND d.deptype = 'e')
     ORDER BY 1, a.attnum`);
  return res.rows.map((r) => ({ table: r.table, column: r.column, type: r.type, notNull: r.not_null, generated: r.generated }));
}

export function qualified(table: string): string {
  const dot = table.indexOf('.');
  return `${quoteIdent(table.slice(0, dot))}.${quoteIdent(table.slice(dot + 1))}`;
}

/** Mask a database in place (dump or template sources). Returns what was masked. */
export async function maskInPlace(c: pg.Client, plan: MaskedColumn[], columns: ColumnInfo[], salt: string): Promise<void> {
  // Skip user triggers (audit logs...) while masking, if we are allowed to.
  await c.query(`SET session_replication_role = replica`).catch(() => {});
  const byTable = new Map<string, MaskedColumn[]>();
  for (const m of plan) byTable.set(m.table, [...(byTable.get(m.table) ?? []), m]);
  for (const [table, cols] of byTable) {
    const sets = cols.map((m) => {
      const info = columns.find((c) => c.table === table && c.column === m.column)!;
      return `${quoteIdent(m.column)} = ${maskExpression(quoteIdent(m.column), info.type, m.strategy, salt, info.notNull)}`;
    });
    try {
      await c.query(`UPDATE ${qualified(table)} SET ${sets.join(', ')}`);
    } catch (err) {
      throw new Error(`Masking ${table} (${cols.map((m) => `${m.column}=${m.strategy}`).join(', ')}) failed: ${(err as Error).message}`);
    }
  }
  await c.query(`RESET session_replication_role`).catch(() => {});
}
