import { fmtMs } from './rehearse.js';
const ICON = { error: '✗', warning: '!', info: 'i' };
const phaseName = { up: 'up', down: 'down', reapply: 'up again' };
function summaryLine(r) {
    const errors = r.findings.filter((f) => f.severity === 'error').length;
    const warnings = r.findings.filter((f) => f.severity === 'warning').length;
    if (r.verdict === 'pass')
        return warnings ? `PASS with ${warnings} warning(s)` : 'PASS';
    return `FAIL: ${errors} problem(s)${warnings ? `, ${warnings} warning(s)` : ''}`;
}
export function toText(r) {
    const out = [];
    out.push(`migration-rehearsal ${r.version}: ${summaryLine(r)}`);
    out.push(`Source: ${r.source} (${r.tables} tables, ${r.rows} rows${r.dataMode === 'off' ? ', data not checked' : ''})`);
    out.push(`Scratch database: ${r.scratchDatabase}${r.kept ? ' (kept)' : ' (dropped)'}`);
    if (r.phases.length) {
        out.push('', 'Steps:');
        for (const p of r.phases)
            out.push(`  ${p.ok ? '✓' : '✗'} ${phaseName[p.phase].padEnd(8)} ${fmtMs(p.durationMs).padStart(9)}  ${p.step}`);
    }
    if (r.findings.length) {
        out.push('', 'Findings:');
        for (const f of r.findings) {
            out.push(`  ${ICON[f.severity]} [${f.id}] ${f.title}`);
            for (const d of f.details)
                out.push(`      ${d}`);
        }
    }
    if (r.locks.length) {
        out.push('', `Blocking locks (sampled every ${r.thresholds.pollMs} ms):`);
        for (const l of r.locks.slice(0, 15)) {
            out.push(`  ${phaseName[l.phase].padEnd(8)} ${l.table}: ${l.mode}, ~${fmtMs(l.heldMs)}, blocks ${l.blocks}`);
        }
    }
    if (r.statements.length) {
        out.push('', 'Slowest statements:');
        for (const s of r.statements.slice(0, 5))
            out.push(`  ${fmtMs(s.ms).padStart(9)}  ${phaseName[s.phase].padEnd(8)} ${s.query.slice(0, 120)}`);
    }
    return out.join('\n') + '\n';
}
const md = (s) => s.replace(/\|/g, '\\|').replace(/\n/g, ' ');
function mdFinding(f) {
    const icon = { error: '❌', warning: '⚠️', info: 'ℹ️' }[f.severity];
    const body = f.details.length ? '\n\n```\n' + f.details.join('\n') + '\n```' : '';
    return `#### ${icon} ${f.title}\n\n\`${f.id}\`${body}`;
}
export function toMarkdown(r) {
    const out = [];
    out.push(`### Migration rehearsal: ${r.verdict === 'pass' ? '✅' : '❌'} ${summaryLine(r)}`);
    out.push('');
    out.push(`Rehearsed on a ${r.source}: ${r.tables} tables, ${r.rows.toLocaleString('en-US')} rows.`);
    if (r.phases.length) {
        out.push('', '| Step | Result | Time | Command |', '|---|---|---|---|');
        for (const p of r.phases)
            out.push(`| ${phaseName[p.phase]} | ${p.ok ? '✅' : '❌'} | ${fmtMs(p.durationMs)} | \`${md(p.step)}\` |`);
    }
    if (r.findings.length) {
        out.push('');
        for (const f of r.findings)
            out.push(mdFinding(f), '');
    }
    if (r.locks.length) {
        out.push(`<details><summary>Blocking locks (${r.locks.length})</summary>`, '', '| Step | Table | Lock | Held | Blocks |', '|---|---|---|---|---|');
        for (const l of r.locks.slice(0, 30))
            out.push(`| ${phaseName[l.phase]} | \`${md(l.table)}\` | ${l.mode} | ~${fmtMs(l.heldMs)} | ${l.blocks} |`);
        out.push('', '</details>');
    }
    if (r.statements.length) {
        out.push('', `<details><summary>Slowest statements</summary>`, '', '| Time | Step | Statement |', '|---|---|---|');
        for (const s of r.statements.slice(0, 10))
            out.push(`| ${fmtMs(s.ms)} | ${phaseName[s.phase]} | \`${md(s.query.slice(0, 200))}\` |`);
        out.push('', '</details>');
    }
    out.push('', `<sub>[migration-rehearsal](https://github.com/Bishu00102/migration-rehearsal) ${r.version}</sub>`);
    return out.join('\n') + '\n';
}
export function toJson(r) {
    return JSON.stringify(r, null, 2) + '\n';
}
