// Fills the scratch database: a plain copy, a sampled or masked copy, or a clone of a cached one.
import { createHash } from 'node:crypto';
import { statSync } from 'node:fs';
import { CACHE_PREFIX } from './cache.js';
import { adminUrl, createScratch, databaseOf, quoteIdent, withClient, withDatabase } from './db.js';
import { fmtNum } from './format.js';
import { maskInPlace, planMasks, readColumns, type MaskedColumn } from './mask.js';
import { copyDatabase } from './sample.js';
import { NS_FILTER } from './snapshot.js';
import type { Finding, Options, Source } from './types.js';
import { VERSION } from './version.js';

export interface BuildResult {
  url: string;
  notes: Finding[];
  sampledPercent?: number;
  masked: boolean;
  cached?: 'hit' | 'built';
  /** Rows in the source, for scaling estimates from a sample. */
  sourceRows: number;
}

interface CacheMeta {
  label: string;
  created: string;
  key: string;
  sourceRows: number;
  sampledPercent?: number;
  masked: boolean;
  maskedColumns: string[];
}

function sourceUrlOf(o: Options): string | undefined {
  if (o.source.kind === 'template') return withDatabase(o.serverUrl, o.source.database);
  if (o.source.kind === 'url') return o.source.url;
  return undefined;
}

export function describeSource(s: Source): string {
  if (s.kind === 'template') return `copy of database "${s.database}"`;
  if (s.kind === 'dump') return `dump ${s.file}`;
  const u = new URL(s.url);
  return `copy of ${u.hostname}:${u.port || 5432}/${databaseOf(s.url)}`;
}

/** What makes two prepared copies interchangeable. Passwords are left out. */
export function cacheKey(o: Options): string {
  let source: unknown;
  if (o.source.kind === 'dump') {
    const st = statSync(o.source.file);
    source = { dump: o.source.file, size: st.size, mtime: st.mtimeMs };
  } else if (o.source.kind === 'url') {
    const u = new URL(o.source.url);
    source = { url: `${u.username}@${u.hostname}:${u.port}${u.pathname}` };
  } else source = { template: o.source.database };
  const key = JSON.stringify({ v: VERSION.split('.').slice(0, 2).join('.'), source, sample: o.sample ?? null, mask: o.mask ?? null });
  return createHash('sha256').update(key).digest('hex').slice(0, 16);
}

async function fill(o: Options, target: string, log: (m: string) => void): Promise<{ sourceRows: number; masked: MaskedColumn[]; notes: Finding[] }> {
  const targetUrl = withDatabase(o.serverUrl, target);
  const notes: Finding[] = [];
  const srcUrl = sourceUrlOf(o);
  // Sampling, or masking rows that come from another server: copy table by table, masks in the SELECT.
  if (srcUrl && (o.sample || (o.mask && o.source.kind === 'url'))) {
    const masks = o.mask ? await withClient(srcUrl, async (c) => planMasks(await readColumns(c, NS_FILTER), o.mask!)) : [];
    await withClient(adminUrl(o.serverUrl, o.source), (c) => c.query(`CREATE DATABASE ${quoteIdent(target)} TEMPLATE template0`));
    const r = await copyDatabase(
      srcUrl,
      targetUrl,
      { percent: o.sample?.percent ?? 100, seed: o.sample?.seed ?? 1, fullCopyBelowRows: o.sample?.fullCopyBelowRows ?? 10_000, masks, salt: o.mask?.salt ?? '' },
      o.verbose,
      log,
    );
    if (o.sample) {
      notes.push({
        id: 'SAMPLED',
        severity: 'info',
        title: `Rehearsed on a ${o.sample.percent}% sample: ${fmtNum(r.copiedRows)} of about ${fmtNum(r.sourceRows)} rows`,
        details: [
          `${r.sampledTables} big table(s) sampled; tables under ${fmtNum(o.sample.fullCopyBelowRows)} rows copied whole.`,
          ...(r.orphansDeleted ? [`${fmtNum(r.orphansDeleted)} sampled row(s) dropped because the row they reference was not sampled.`] : []),
          'Times and locks are scaled up in "Estimated on the full data".',
        ],
      });
    }
    return { sourceRows: r.sourceRows, masked: masks, notes };
  }
  await createScratch(o.serverUrl, o.source, target, o.verbose);
  let masked: MaskedColumn[] = [];
  if (o.mask) {
    await withClient(targetUrl, async (c) => {
      const columns = await readColumns(c, NS_FILTER);
      masked = planMasks(columns, o.mask!);
      if (masked.length) {
        log(`Masking ${masked.length} column(s)`);
        await maskInPlace(c, masked, columns, o.mask!.salt);
        await c.query('VACUUM ANALYZE');
      }
    });
  }
  return { sourceRows: 0, masked, notes };
}

function maskNote(cols: string[]): Finding {
  return {
    id: 'MASKED',
    severity: 'info',
    title: cols.length ? `Masked ${cols.length} column(s) before any migration ran` : 'Masking found no personal-data columns; add them with --mask-column',
    details: cols.length ? [...cols.slice(0, 40), ...(cols.length > 40 ? [`…and ${cols.length - 40} more`] : [])] : [],
  };
}

const describeMasks = (m: MaskedColumn[]) => m.map((x) => `${x.table}.${x.column}: ${x.strategy}${x.source === 'explicit' ? ' (--mask-column)' : ''}`);

async function readCache(o: Options, name: string): Promise<CacheMeta | undefined> {
  return withClient(o.serverUrl, async (c) => {
    const r = await c.query(`SELECT shobj_description(oid, 'pg_database') AS meta FROM pg_database WHERE datname = $1`, [name]);
    if (!r.rows.length) return undefined;
    try {
      return JSON.parse(r.rows[0].meta) as CacheMeta;
    } catch {
      return undefined;
    }
  });
}

async function dropDatabase(o: Options, name: string) {
  await withClient(adminUrl(o.serverUrl, o.source), (c) => c.query(`DROP DATABASE IF EXISTS ${quoteIdent(name)} WITH (FORCE)`));
}

export async function buildScratch(o: Options, name: string, log: (m: string) => void): Promise<BuildResult> {
  const url = withDatabase(o.serverUrl, name);
  if (!o.cache) {
    log(`Creating scratch database ${name} from ${describeSource(o.source)}`);
    const r = await fill(o, name, log);
    const notes = [...r.notes];
    if (o.mask) notes.push(maskNote(describeMasks(r.masked)));
    return { url, notes, sampledPercent: o.sample?.percent, masked: !!o.mask, sourceRows: r.sourceRows };
  }

  const key = cacheKey(o);
  const cacheName = `${CACHE_PREFIX}${key}`;
  const meta = await readCache(o, cacheName);
  const fresh = meta && meta.key === key && Date.now() - Date.parse(meta.created) < o.cache.ttlMs;
  let cached: 'hit' | 'built' = 'hit';
  let info: CacheMeta;
  if (fresh && !o.cache.refresh) {
    log(`Using the cached copy ${cacheName} from ${meta.created}`);
    info = meta;
  } else {
    cached = 'built';
    log(`${meta ? 'Rebuilding' : 'Building'} the cached copy ${cacheName} from ${describeSource(o.source)}`);
    await dropDatabase(o, cacheName);
    try {
      const r = await fill(o, cacheName, log);
      info = {
        label: [describeSource(o.source), o.sample ? `${o.sample.percent}% sample` : '', o.mask ? 'masked' : ''].filter(Boolean).join(', '),
        created: new Date().toISOString(),
        key,
        sourceRows: r.sourceRows,
        sampledPercent: o.sample?.percent,
        masked: !!o.mask,
        maskedColumns: describeMasks(r.masked),
      };
      await withClient(o.serverUrl, (c) => c.query(`COMMENT ON DATABASE ${quoteIdent(cacheName)} IS ${`'${JSON.stringify(info).replace(/'/g, "''")}'`}`));
    } catch (err) {
      await dropDatabase(o, cacheName).catch(() => {});
      throw err;
    }
  }
  log(`Creating scratch database ${name} from the cached copy`);
  await createScratch(o.serverUrl, { kind: 'template', database: cacheName }, name, o.verbose);
  const notes: Finding[] = [];
  if (info.masked) notes.push(maskNote(info.maskedColumns));
  if (info.sampledPercent) {
    notes.push({ id: 'SAMPLED', severity: 'info', title: `Rehearsed on a ${info.sampledPercent}% sample of about ${fmtNum(info.sourceRows)} rows (cached copy)`, details: [] });
  }
  return { url, notes, sampledPercent: info.sampledPercent, masked: info.masked, cached, sourceRows: info.sourceRows };
}
