// Risk hints: patterns that are fine on a small table and an outage on a big one. Each hint
// is derived from what the rehearsal saw happen, so it works whatever tool wrote the SQL,
// and it carries the measured cost on your data.
import { fmtBytes, fmtMs, fmtNum } from './format.js';
/** A small table still earns a hint if it stayed locked this long: long enough for users to notice. */
const NOTICEABLE_LOCK_MS = 100;
const tableOfKey = (key) => {
    // "column s.t.c" / "constraint s.t.name" → "s.t"
    const name = key.slice(key.indexOf(' ') + 1);
    const parts = name.split('.');
    return parts.slice(0, 2).join('.');
};
function evidence(ctx, table) {
    const rows = ctx.before.data[table]?.rows ?? ctx.after.data[table]?.rows;
    const bytes = ctx.after.storage[`table ${table}`]?.bytes;
    const locks = ctx.locks.filter((l) => l.table === table);
    const worst = locks.sort((a, b) => b.heldMs - a.heldMs)[0];
    const parts = [`${table}${rows !== undefined ? `: ${fmtNum(rows)} rows` : ''}${bytes ? `, ${fmtBytes(bytes)}` : ''}`];
    const poll = ctx.pollMs ?? 50;
    if (worst)
        parts.push(`blocked ${worst.blocks} for ${worst.heldMs < poll ? `<${fmtMs(poll)}` : `~${fmtMs(worst.heldMs)}`} (${worst.mode})`);
    return `Measured: ${parts.join('; ')}.`;
}
const big = (ctx, table) => (ctx.before.data[table]?.rows ?? 0) >= ctx.minRows || ctx.locks.some((l) => l.table === table && l.heldMs >= NOTICEABLE_LOCK_MS);
function typeOf(def) {
    return def.split(/ (?:NOT NULL|DEFAULT|GENERATED|COLLATE)/)[0];
}
export function riskHints(ctx) {
    const out = [];
    const add = (id, table, title, safer) => {
        out.push({
            id,
            severity: 'warning',
            phase: ctx.phase,
            file: ctx.file,
            title: `${ctx.phase}: ${title}`,
            details: [evidence(ctx, table), ...safer.map((s, i) => (i === 0 ? `Safer: ${s}` : `       ${s}`))],
        });
    };
    // New indexes built with a write-blocking lock. CREATE INDEX CONCURRENTLY leaves no trace in
    // the index definition, so the evidence is the SHARE lock it avoids.
    for (const a of ctx.diff.added.filter((x) => x.key.startsWith('index '))) {
        const table = a.table ?? '';
        const viaConstraint = ctx.diff.added.some((c) => c.key.startsWith('constraint ') && c.table === table && /^(UNIQUE|PRIMARY KEY|EXCLUDE)/.test(c.def));
        if (viaConstraint)
            continue; // reported below
        const blocked = ctx.locks.some((l) => l.table === table && (l.mode === 'ShareLock' || l.mode === 'ShareRowExclusiveLock'));
        if (!blocked || !big(ctx, table))
            continue;
        add('RISK_INDEX_BLOCKS_WRITES', table, `building ${a.key.slice(6)} blocked writes to ${table}`, [
            'CREATE INDEX CONCURRENTLY ... (outside a transaction block).',
            'It takes longer but lets reads and writes continue. If it fails, drop the INVALID index and retry.',
        ]);
    }
    // Unique / primary key constraints that build their index under ACCESS EXCLUSIVE.
    for (const c of ctx.diff.added.filter((x) => x.key.startsWith('constraint ') && /^(UNIQUE|PRIMARY KEY)/.test(x.def))) {
        const table = c.table ?? tableOfKey(c.key);
        if (!big(ctx, table))
            continue;
        add('RISK_CONSTRAINT_INDEX', table, `adding ${c.def.split(' (')[0]} constraint ${c.key.split('.').pop()} built its index while ${table} was locked`, [
            'CREATE UNIQUE INDEX CONCURRENTLY idx ON ...; then',
            'ALTER TABLE ... ADD CONSTRAINT name UNIQUE USING INDEX idx; (instant)',
        ]);
    }
    // Foreign keys and checks validated in the same step.
    for (const c of ctx.diff.added.filter((x) => x.key.startsWith('constraint ') && /^(FOREIGN KEY|CHECK)/.test(x.def) && !x.def.endsWith('(not validated)'))) {
        const table = c.table ?? tableOfKey(c.key);
        if ((ctx.before.data[table]?.rows ?? 0) === 0 || !big(ctx, table))
            continue;
        const kind = c.def.startsWith('CHECK') ? 'CHECK' : 'FOREIGN KEY';
        add('RISK_CONSTRAINT_VALIDATION', table, `adding ${kind} ${c.key.split('.').pop()} scanned every row of ${table} while it was locked`, [
            `ALTER TABLE ... ADD CONSTRAINT ... ${kind === 'CHECK' ? 'CHECK (...)' : 'FOREIGN KEY (...)'} NOT VALID; (instant), then in a later step`,
            'ALTER TABLE ... VALIDATE CONSTRAINT ...; (scans, but does not block reads or writes)',
        ]);
    }
    // SET NOT NULL scans the table under ACCESS EXCLUSIVE.
    for (const ch of ctx.diff.changed.filter((x) => x.key.startsWith('column '))) {
        const table = ch.table ?? tableOfKey(ch.key);
        const becameNotNull = !/NOT NULL/.test(ch.before) && /NOT NULL/.test(ch.after) && typeOf(ch.before) === typeOf(ch.after);
        if (!becameNotNull || (ctx.before.data[table]?.rows ?? 0) === 0 || !big(ctx, table))
            continue;
        const col = ch.key.split('.').pop();
        add('RISK_SET_NOT_NULL', table, `SET NOT NULL on ${col} scanned all of ${table} under an ACCESS EXCLUSIVE lock`, [
            `ALTER TABLE ... ADD CONSTRAINT ${col}_not_null CHECK (${col} IS NOT NULL) NOT VALID;`,
            `ALTER TABLE ... VALIDATE CONSTRAINT ${col}_not_null;`,
            `ALTER TABLE ... ALTER COLUMN ${col} SET NOT NULL; (Postgres 12+ uses the check and skips the scan), then drop the check.`,
        ]);
    }
    // Whole-table rewrites.
    for (const rw of ctx.rewrites.filter((r) => r.kind === 'table')) {
        const table = rw.table;
        const typeChanges = ctx.diff.changed.filter((x) => x.key.startsWith('column ') && x.table === table && typeOf(x.before) !== typeOf(x.after));
        const volatileDefaults = ctx.diff.added.filter((x) => x.key.startsWith('column ') && x.table === table && /DEFAULT .*\(/.test(x.def));
        let safer;
        let why;
        if (typeChanges.length) {
            why = `changing the type of ${typeChanges.map((t) => t.key.split('.').pop()).join(', ')}`;
            safer = [
                'Add a new column of the new type, backfill it in batches, switch the app to it, then drop the old column.',
                'Some changes avoid the rewrite: varchar(n) → varchar(larger) or → text, and numeric(p,s) → numeric(larger p, same s).',
            ];
        }
        else if (volatileDefaults.length) {
            why = `adding ${volatileDefaults.map((t) => t.key.split('.').pop()).join(', ')} with a volatile default`;
            safer = [
                'Add the column with no default (instant), set the default for new rows, then backfill existing rows in batches.',
                'Constant defaults (like DEFAULT 0) are instant on Postgres 11+; function calls such as now() or random() rewrite the table.',
            ];
        }
        else {
            why = 'a change that rewrites the table (for example VACUUM FULL, CLUSTER, SET LOGGED, or a type change)';
            safer = ['Find a variant that does not rewrite, or run it in a maintenance window: every row is copied while the table is locked.'];
        }
        add('RISK_TABLE_REWRITE', table, `${table} was rewritten (${fmtNum(rw.rows)} rows, ${fmtBytes(rw.bytesAfter)}) by ${why}`, safer);
    }
    // Renames break the version of the app that is still running during a deploy.
    const removedCols = ctx.diff.removed.filter((x) => x.key.startsWith('column '));
    for (const added of ctx.diff.added.filter((x) => x.key.startsWith('column '))) {
        const twin = removedCols.find((r) => r.table === added.table && r.def === added.def);
        if (!twin)
            continue;
        const from = twin.key.split('.').pop();
        const to = added.key.split('.').pop();
        add('RISK_RENAME', added.table ?? '', `column ${from} looks renamed to ${to}`, [
            'Code that is still running during the deploy uses the old name and breaks. Expand, then contract:',
            `add ${to}, write to both, backfill, move reads to ${to}, and drop ${from} in a later release.`,
        ]);
    }
    return out;
}
