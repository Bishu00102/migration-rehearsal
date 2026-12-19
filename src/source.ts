// Fills the scratch database: a plain copy, or (later) a sampled, masked or cached one.
import { createScratch } from './db.js';
import type { Finding, Options } from './types.js';

export interface BuildResult {
  url: string;
  notes: Finding[];
  sampledPercent?: number;
  masked: boolean;
  cached?: 'hit' | 'built';
  /** Rows in the source, for scaling estimates from a sample. */
  sourceRows: number;
}

export async function buildScratch(o: Options, name: string, _log: (m: string) => void): Promise<BuildResult> {
  const url = await createScratch(o.serverUrl, o.source, name, o.verbose);
  return { url, notes: [], masked: false, sourceRows: 0 };
}
