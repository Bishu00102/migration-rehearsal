// Old-app compatibility: the queries your currently deployed app runs must keep working
// while the migration is live (the old code is still serving during a deploy) and after a
// rollback. Also compares their query plans before and after, to catch slowdowns.
import type pg from 'pg';
import type { CheckQuery } from './types.js';

/** Split SQL text into statements, respecting quotes, dollar quotes and comments. */
export function splitSql(text: string): { sql: string; comments: string[] }[] {
  const out: { sql: string; comments: string[] }[] = [];
  let buf = '';
  let comments: string[] = [];
  let i = 0;
  const push = () => {
    const sql = buf.trim();
    if (sql) out.push({ sql, comments });
    buf = '';
    comments = [];
  };
  while (i < text.length) {
    const ch = text[i];
    const next = text[i + 1];
    if (ch === '-' && next === '-') {
      const end = text.indexOf('\n', i);
      const line = text.slice(i + 2, end === -1 ? text.length : end).trim();
      if (!buf.trim()) comments.push(line);
      i = end === -1 ? text.length : end + 1;
      buf += '\n';
      continue;
    }
    if (ch === '/' && next === '*') {
      const end = text.indexOf('*/', i + 2);
      i = end === -1 ? text.length : end + 2;
      buf += ' ';
      continue;
    }
    if (ch === "'" || ch === '"') {
      // E'...' strings treat backslash as an escape, so \' does not end them.
      const escapes = ch === "'" && /(^|[^\w$])[eE]$/.test(buf);
      let j = i + 1;
      while (j < text.length) {
        if (escapes && text[j] === '\\') j += 2;
        else if (text[j] === ch && text[j + 1] === ch) j += 2;
        else if (text[j] === ch) break;
        else j++;
      }
      buf += text.slice(i, j + 1);
      i = j + 1;
      continue;
    }
    if (ch === '$') {
      const m = /^\$[A-Za-z_]*\$/.exec(text.slice(i));
      if (m) {
        const end = text.indexOf(m[0], i + m[0].length);
        const stop = end === -1 ? text.length : end + m[0].length;
        buf += text.slice(i, stop);
        i = stop;
        continue;
      }
    }
    if (ch === ';') {
      push();
      i++;
      continue;
    }
    buf += ch;
    i++;
  }
  push();
  return out;
}

/**
 * Queries file: statements separated by semicolons. A "-- name: something" comment right
 * before a statement names it in the report.
 */
export function parseCheckQueries(text: string): CheckQuery[] {
  return splitSql(text).map((s, idx) => {
    const named = s.comments.map((c) => /^name:\s*(.+)$/i.exec(c)?.[1]).find(Boolean);
    const short = s.sql.replace(/\s+/g, ' ').slice(0, 60);
    return { name: named ?? `query ${idx + 1} (${short}${s.sql.length > 60 ? '…' : ''})`, sql: s.sql };
  });
}

export interface PlanSummary {
  cost: number;
  nodes: string[];
}

interface PlanNode {
  'Node Type': string;
  'Relation Name'?: string;
  'Index Name'?: string;
  'Total Cost'?: number;
  Plans?: PlanNode[];
}

export function summarizePlan(json: unknown): PlanSummary {
  const root = (json as { Plan: PlanNode }[])[0].Plan;
  const nodes: string[] = [];
  const walk = (n: PlanNode) => {
    if (n['Relation Name'] || n['Index Name']) {
      nodes.push(`${n['Node Type']}${n['Index Name'] ? ` using ${n['Index Name']}` : ''}${n['Relation Name'] ? ` on ${n['Relation Name']}` : ''}`);
    }
    for (const p of n.Plans ?? []) walk(p);
  };
  walk(root);
  return { cost: root['Total Cost'] ?? 0, nodes };
}

/** A plan that got markedly more expensive. Returns a description, or null. */
export function planRegression(before: PlanSummary, after: PlanSummary, factor: number): string | null {
  if (after.cost <= before.cost * factor || after.cost - before.cost < 50) return null;
  const lost = before.nodes.filter((n) => !after.nodes.includes(n));
  const gained = after.nodes.filter((n) => !before.nodes.includes(n));
  const change = lost.length || gained.length ? `; was ${lost.join(', ') || 'same nodes'}, now ${gained.join(', ') || 'same nodes'}` : '';
  return `estimated cost ${before.cost.toFixed(0)} → ${after.cost.toFixed(0)} (${(after.cost / Math.max(before.cost, 0.01)).toFixed(1)}×)${change}`;
}

export type CheckResult = { ok: true; plan?: PlanSummary } | { ok: false; error: string };

const EXPLAINABLE = /^\s*(\(?\s*select|with|insert|update|delete|merge|values|table)\b/i;

/** Runs one query inside a transaction that is always rolled back. */
export async function runCheck(c: pg.Client, q: CheckQuery, mode: 'explain' | 'run', timeoutMs: number): Promise<CheckResult> {
  await c.query('BEGIN');
  try {
    await c.query(`SET LOCAL statement_timeout = ${Math.max(1, Math.round(timeoutMs))}`);
    let plan: PlanSummary | undefined;
    if (EXPLAINABLE.test(q.sql)) {
      const res = await c.query(`EXPLAIN (FORMAT JSON) ${q.sql}`);
      plan = summarizePlan(res.rows[0]['QUERY PLAN']);
    }
    if (mode === 'run' || !plan) await c.query(q.sql);
    return { ok: true, plan };
  } catch (err) {
    return { ok: false, error: (err as Error).message };
  } finally {
    await c.query('ROLLBACK').catch(() => {});
  }
}
