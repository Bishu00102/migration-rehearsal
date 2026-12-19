// Fills the scratch database: a plain copy, or (later) a sampled, masked or cached one.
import { createScratch } from './db.js';
export async function buildScratch(o, name, _log) {
    const url = await createScratch(o.serverUrl, o.source, name, o.verbose);
    return { url, notes: [], masked: false, sourceRows: 0 };
}
