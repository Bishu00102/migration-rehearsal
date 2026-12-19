import { fmtBytes, fmtMs, fmtNum } from './format.js';
import { VERSION } from './version.js';
const ICON = { error: '✗', warning: '!', info: 'i' };
const REPO = 'https://github.com/Bishu00102/migration-rehearsal';
function summaryLine(r) {
    const errors = r.findings.filter((f) => f.severity === 'error').length;
    const warnings = r.findings.filter((f) => f.severity === 'warning').length;
    if (r.verdict === 'pass')
        return warnings ? `PASS with ${warnings} warning(s)` : 'PASS';
    return `FAIL: ${errors} problem(s)${warnings ? `, ${warnings} warning(s)` : ''}`;
}
function copyLine(r) {
    const bits = [`${r.tables} tables, ${fmtNum(r.rows)} rows`];
    if (r.copy.sampledPercent)
        bits.push(`${r.copy.sampledPercent}% sample`);
    if (r.copy.masked)
        bits.push('personal data masked');
    if (r.copy.cached)
        bits.push(r.copy.cached === 'hit' ? 'from cache' : 'cached for next time');
    if (r.dataMode === 'off')
        bits.push('data not checked');
    return bits.join(', ');
}
/** A lock seen in one sample only was held for less than the poll interval. */
const held = (ms, pollMs) => (ms < pollMs ? `<${fmtMs(pollMs)}` : `~${fmtMs(ms)}`);
const growth = (p) => p.peakDbBytes - p.dbBytesBefore;
const wal = (p) => (p.walBytes === null ? 'n/a' : fmtBytes(p.walBytes));
export function toText(r) {
    const out = [];
    out.push(`migration-rehearsal ${r.version}: ${summaryLine(r)}`);
    out.push(`Source: ${r.source} (${copyLine(r)})`);
    out.push(`Scratch database: ${r.scratchDatabase}${r.kept ? ' (kept)' : ' (dropped)'}`);
    if (r.phases.length) {
        out.push('', 'Steps:');
        const w = Math.max(...r.phases.map((p) => p.label.length), 8);
        out.push(`    ${'step'.padEnd(w)} ${'time'.padStart(9)} ${'WAL'.padStart(9)} ${'peak disk'.padStart(10)}  command`);
        for (const p of r.phases) {
            out.push(`  ${p.ok ? '✓' : '✗'} ${p.label.padEnd(w)} ${fmtMs(p.durationMs).padStart(9)} ${wal(p).padStart(9)} ${('+' + fmtBytes(Math.max(0, growth(p)))).padStart(10)}  ${p.command}`);
        }
    }
    if (r.findings.length) {
        out.push('', 'Findings:');
        for (const f of r.findings) {
            out.push(`  ${ICON[f.severity]} [${f.id}] ${f.title}`);
            for (const d of f.details)
                out.push(`      ${d}`);
        }
    }
    const rewrites = r.phases.flatMap((p) => p.rewrites.map((rw) => ({ ...rw, phase: p.label })));
    if (rewrites.length) {
        out.push('', 'Rewrites (every row copied to new files):');
        for (const rw of rewrites.slice(0, 15))
            out.push(`  ${rw.phase.padEnd(10)} ${rw.kind} ${rw.name}: ${fmtBytes(rw.bytesBefore)} → ${fmtBytes(rw.bytesAfter)}${rw.kind === 'table' ? `, ${fmtNum(rw.rows)} rows` : ''}`);
    }
    if (r.locks.length) {
        out.push('', `Blocking locks (sampled every ${r.thresholds.pollMs} ms):`);
        for (const l of r.locks.slice(0, 15))
            out.push(`  ${l.phase.padEnd(10)} ${l.table}: ${l.mode}, ${held(l.heldMs, r.thresholds.pollMs)}, blocks ${l.blocks}`);
    }
    const traffic = r.phases.flatMap((p) => p.traffic.map((t) => ({ ...t, phase: p.label })));
    if (traffic.length) {
        out.push('', 'Simulated app traffic:');
        for (const t of traffic.filter((x) => x.timeouts || x.errors || x.slow).slice(0, 20)) {
            out.push(`  ${t.phase.padEnd(10)} ${t.table}: ${fmtNum(t.reads + t.writes)} queries, worst ${fmtMs(t.maxMs)}, ${t.slow} over 100 ms, ${t.timeouts} timed out, ${t.errors} failed`);
        }
        if (!traffic.some((x) => x.timeouts || x.errors || x.slow))
            out.push(`  ${fmtNum(traffic.reduce((n, t) => n + t.reads + t.writes, 0))} queries, none slower than 100 ms.`);
    }
    if (r.checks.length) {
        out.push('', 'Current-app queries:');
        for (const c of r.checks)
            out.push(`  ${c.status === 'ok' ? '✓' : c.status === 'broken' ? '✗' : '-'} ${c.name}${c.detail ? `: ${c.detail}` : ''}`);
    }
    if (r.estimate) {
        out.push('', `Estimated on the full data (×${r.estimate.factor.toFixed(1)}, assumes time grows with rows):`);
        for (const p of r.estimate.phases)
            out.push(`  ${p.label.padEnd(10)} measured ${fmtMs(p.measuredMs)}, full data ~${fmtMs(p.estimatedMs)}`);
    }
    if (r.statements.length) {
        out.push('', 'Slowest statements:');
        for (const s of r.statements.slice(0, 5))
            out.push(`  ${fmtMs(s.ms).padStart(9)}  ${s.phase.padEnd(10)} ${s.query.slice(0, 120)}`);
    }
    return out.join('\n') + '\n';
}
const md = (s) => s.replace(/\|/g, '\\|').replace(/\n/g, ' ');
function mdFinding(f) {
    const icon = { error: '❌', warning: '⚠️', info: 'ℹ️' }[f.severity];
    const body = f.details.length ? '\n\n```\n' + f.details.join('\n') + '\n```' : '';
    return `#### ${icon} ${f.title}\n\n\`${f.id}\`${body}`;
}
export const COMMENT_MARKER = '<!-- migration-rehearsal -->';
export function toMarkdown(r) {
    const out = [COMMENT_MARKER];
    out.push(`### Migration rehearsal: ${r.verdict === 'pass' ? '✅' : '❌'} ${summaryLine(r)}`);
    out.push('');
    out.push(`Rehearsed on a ${r.source}: ${copyLine(r)}.`);
    if (r.phases.length) {
        out.push('', '| Step | Result | Time | WAL | Peak extra disk | Command |', '|---|---|---|---|---|---|');
        for (const p of r.phases)
            out.push(`| ${md(p.label)} | ${p.ok ? '✅' : '❌'} | ${fmtMs(p.durationMs)} | ${wal(p)} | ${fmtBytes(Math.max(0, growth(p)))} | \`${md(p.command)}\` |`);
    }
    if (r.findings.length) {
        out.push('');
        for (const f of r.findings)
            out.push(mdFinding(f), '');
    }
    const rewrites = r.phases.flatMap((p) => p.rewrites.map((rw) => ({ ...rw, phase: p.label })));
    if (rewrites.length) {
        out.push(`<details><summary>Rewrites (${rewrites.length})</summary>`, '', '| Step | What | Size | Rows |', '|---|---|---|---|');
        for (const rw of rewrites.slice(0, 30))
            out.push(`| ${md(rw.phase)} | ${rw.kind} \`${md(rw.name)}\` | ${fmtBytes(rw.bytesBefore)} → ${fmtBytes(rw.bytesAfter)} | ${rw.kind === 'table' ? fmtNum(rw.rows) : ''} |`);
        out.push('', '</details>', '');
    }
    if (r.locks.length) {
        out.push(`<details><summary>Blocking locks (${r.locks.length})</summary>`, '', '| Step | Table | Lock | Held | Blocks |', '|---|---|---|---|---|');
        for (const l of r.locks.slice(0, 30))
            out.push(`| ${md(l.phase)} | \`${md(l.table)}\` | ${l.mode} | ${held(l.heldMs, r.thresholds.pollMs)} | ${l.blocks} |`);
        out.push('', '</details>', '');
    }
    const traffic = r.phases.flatMap((p) => p.traffic.map((t) => ({ ...t, phase: p.label })));
    if (traffic.length) {
        out.push(`<details><summary>Simulated app traffic</summary>`, '', '| Step | Table | Queries | Worst | Over 100 ms | Timed out | Failed |', '|---|---|---|---|---|---|---|');
        for (const t of traffic.slice(0, 40))
            out.push(`| ${md(t.phase)} | \`${md(t.table)}\` | ${fmtNum(t.reads + t.writes)} | ${fmtMs(t.maxMs)} | ${t.slow} | ${t.timeouts} | ${t.errors} |`);
        out.push('', '</details>', '');
    }
    if (r.checks.length) {
        out.push(`<details><summary>Current-app queries (${r.checks.filter((c) => c.status === 'ok').length}/${r.checks.length} ok)</summary>`, '');
        for (const c of r.checks)
            out.push(`- ${c.status === 'ok' ? '✅' : c.status === 'broken' ? '❌' : '➖'} ${md(c.name)}${c.detail ? `: ${md(c.detail)}` : ''}`);
        out.push('', '</details>', '');
    }
    if (r.estimate) {
        out.push(`<details><summary>Estimated on the full data (×${r.estimate.factor.toFixed(1)})</summary>`, '', '| Step | Measured | Full data, roughly |', '|---|---|---|');
        for (const p of r.estimate.phases)
            out.push(`| ${md(p.label)} | ${fmtMs(p.measuredMs)} | ${fmtMs(p.estimatedMs)} |`);
        out.push('', 'Assumes time grows linearly with rows.', '', '</details>', '');
    }
    if (r.statements.length) {
        out.push(`<details><summary>Slowest statements</summary>`, '', '| Time | Step | Statement |', '|---|---|---|');
        for (const s of r.statements.slice(0, 10))
            out.push(`| ${fmtMs(s.ms)} | ${md(s.phase)} | \`${md(s.query.slice(0, 200))}\` |`);
        out.push('', '</details>', '');
    }
    out.push('', `<sub>[migration-rehearsal](${REPO}) ${r.version}</sub>`);
    return out.join('\n') + '\n';
}
export function toJson(r) {
    return JSON.stringify(r, null, 2) + '\n';
}
const RULE_HELP = {
    UP_FAILED: 'The up migration failed on the copy of your data.',
    DOWN_FAILED: 'The down migration failed.',
    REAPPLY_FAILED: 'Running up again after down failed.',
    DOWN_SCHEMA_DRIFT: 'The down migration did not restore the schema.',
    DOWN_DATA_LOSS: 'The down migration did not restore the data.',
    REAPPLY_SCHEMA_DRIFT: 'Running up twice gave different schemas.',
    REAPPLY_DATA_DIFF: 'Running up twice gave different data.',
    LONG_LOCK: 'A table was locked against reads or writes for longer than the limit.',
    LONG_LOCK_ESTIMATED: 'On the full data a lock would likely exceed the limit.',
    SLOW_STATEMENT: 'A statement ran longer than the limit.',
    INVALID_INDEX: 'An invalid index was left behind.',
    MAX_WAL: 'A step wrote more WAL than the limit.',
    DISK_GROWTH: 'A step needed more extra disk than the limit.',
    TRAFFIC_TIMEOUTS: 'Simulated application queries timed out during a step.',
    TRAFFIC_ERRORS: 'Simulated application queries failed during a step.',
    APP_COMPAT_BROKEN: 'A query of the currently deployed app fails after the migration.',
    ROLLBACK_COMPAT_BROKEN: 'A query of the app fails after rolling back.',
    PLAN_REGRESSION: 'A query plan got much more expensive.',
    RISK_INDEX_BLOCKS_WRITES: 'An index build blocked writes; use CREATE INDEX CONCURRENTLY.',
    RISK_CONSTRAINT_INDEX: 'A unique or primary key constraint built its index under a full lock.',
    RISK_CONSTRAINT_VALIDATION: 'A constraint was validated under a lock; add it NOT VALID and validate later.',
    RISK_SET_NOT_NULL: 'SET NOT NULL scanned the table under an exclusive lock.',
    RISK_TABLE_REWRITE: 'A table was rewritten.',
    RISK_RENAME: 'A column looks renamed, which breaks code still running during a deploy.',
    UP_NO_CHANGE: 'The up step changed nothing.',
    EMPTY_DATA: 'The source has no rows.',
    CHECK_QUERY_INVALID: 'A check query fails even before migrating.',
    NO_DOWN: 'No down migration given.',
    SETUP_FAILED: 'The rehearsal could not run.',
};
/** SARIF 2.1.0 for GitHub code scanning. Findings point at the migration file when there is one. */
export function toSarif(r, fallbackFile) {
    const ids = [...new Set(r.findings.map((f) => f.id))];
    const level = { error: 'error', warning: 'warning', info: 'note' };
    const sarif = {
        $schema: 'https://json.schemastore.org/sarif-2.1.0.json',
        version: '2.1.0',
        runs: [
            {
                tool: {
                    driver: {
                        name: 'migration-rehearsal',
                        version: VERSION,
                        informationUri: REPO,
                        rules: ids.map((id) => ({
                            id,
                            name: id.toLowerCase().replace(/_(\w)/g, (_, c) => c.toUpperCase()),
                            shortDescription: { text: RULE_HELP[id] ?? id },
                            helpUri: `${REPO}#what-it-checks`,
                            defaultConfiguration: { level: level[r.findings.find((f) => f.id === id).severity] },
                        })),
                    },
                },
                results: r.findings.map((f) => {
                    const file = f.file ?? fallbackFile;
                    return {
                        ruleId: f.id,
                        level: level[f.severity],
                        message: { text: [f.title, ...f.details].join('\n') },
                        ...(file ? { locations: [{ physicalLocation: { artifactLocation: { uri: file }, region: { startLine: 1 } } }] } : {}),
                        partialFingerprints: { rehearsal: `${f.id}:${f.phase ?? ''}:${f.title}`.slice(0, 200) },
                    };
                }),
            },
        ],
    };
    return JSON.stringify(sarif, null, 2) + '\n';
}
