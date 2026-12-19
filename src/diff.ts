import type { DataDiff, SchemaDiff, SchemaSnapshot, Snapshot } from './types.js';

export function diffSchema(before: SchemaSnapshot, after: SchemaSnapshot): SchemaDiff {
  const diff: SchemaDiff = { added: [], removed: [], changed: [] };
  const withTable = <T extends object>(o: T, table?: string) => (table ? { ...o, table } : o);
  for (const [key, obj] of Object.entries(after)) {
    const old = before[key];
    if (!old) diff.added.push(withTable({ key, def: obj.def }, obj.table));
    else if (old.def !== obj.def) diff.changed.push(withTable({ key, before: old.def, after: obj.def }, obj.table));
  }
  for (const [key, obj] of Object.entries(before)) {
    if (!after[key]) diff.removed.push(withTable({ key, def: obj.def }, obj.table));
  }
  const byKey = (a: { key: string }, b: { key: string }) => a.key.localeCompare(b.key);
  diff.added.sort(byKey);
  diff.removed.sort(byKey);
  diff.changed.sort(byKey);
  return diff;
}

export const isEmptyDiff = (d: SchemaDiff) => d.added.length + d.removed.length + d.changed.length === 0;

/** Tables present in both snapshots whose rows differ. Added or removed tables show up in the schema diff. */
export function diffData(before: Snapshot, after: Snapshot, compareChecksums = true): DataDiff[] {
  const out: DataDiff[] = [];
  for (const [table, b] of Object.entries(before.data)) {
    const a = after.data[table];
    if (!a) continue;
    const differs = a.rows !== b.rows || (compareChecksums && a.checksum !== null && b.checksum !== null && a.checksum !== b.checksum);
    if (differs) out.push({ table, before: b, after: a });
  }
  return out.sort((x, y) => x.table.localeCompare(y.table));
}

/** Did anything at all change, including the migration-history tables? */
export function anyChange(before: Snapshot, after: Snapshot): boolean {
  if (!isEmptyDiff(diffSchema(before.schema, after.schema))) return true;
  if (diffData(before, after).length) return true;
  const keys = new Set([...Object.keys(before.history), ...Object.keys(after.history)]);
  for (const k of keys) if (before.history[k] !== after.history[k]) return true;
  return false;
}
