// Cached copies: a restored, sampled or masked source kept on the scratch server as a
// database named rehearsal_cache_<hash>, so the next run copies it in seconds.
import { withClient } from './db.js';
import { fmtBytes } from './format.js';

export const CACHE_PREFIX = 'rehearsal_cache_';

export interface CacheInfo {
  name: string;
  label: string;
  created: string;
  size: string;
}

export async function listCaches(serverUrl: string): Promise<CacheInfo[]> {
  return withClient(serverUrl, async (c) => {
    const res = await c.query(
      `SELECT d.datname, shobj_description(d.oid, 'pg_database') AS comment, pg_database_size(d.datname) AS bytes
         FROM pg_database d WHERE d.datname LIKE $1 ORDER BY 1`,
      [`${CACHE_PREFIX}%`],
    );
    return res.rows.map((r) => {
      let meta: { label?: string; created?: string } = {};
      try {
        meta = JSON.parse(r.comment ?? '{}');
      } catch {
        // not ours to parse
      }
      return { name: r.datname, label: meta.label ?? '', created: meta.created ?? '?', size: fmtBytes(Number(r.bytes)) };
    });
  });
}

export async function clearCaches(serverUrl: string): Promise<number> {
  const caches = await listCaches(serverUrl);
  await withClient(serverUrl, async (c) => {
    for (const cache of caches) await c.query(`DROP DATABASE IF EXISTS "${cache.name}" WITH (FORCE)`);
  });
  return caches.length;
}
