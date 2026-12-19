// The rehearsal: copy, snapshot, up, snapshot, down, snapshot, up again, snapshot, compare.
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import pg from 'pg';
import { createScratch, databaseOf, dropScratch, redact, run, scratchName, withClient } from './db.js';
import { diffData, diffSchema, isEmptyDiff } from './diff.js';
import { Monitor } from './monitor.js';
import { DEFAULT_IGNORED_TABLES, snapshot } from './snapshot.js';
import { VERSION } from './version.js';
export function describeStep(step) {
    return step.kind === 'command' ? step.command : `SQL file ${step.file}`;
}
function sourceLabel(o) {
    const s = o.source;
    if (s.kind === 'template')
        return `copy of database "${s.database}"`;
    if (s.kind === 'dump')
        return `dump file ${s.file}`;
    return `pg_dump of ${redact(s.url)}`;
}
/** Environment for migration commands: every common way of naming the database points at the scratch copy. */
export function commandEnv(scratchUrl, phase, extraNames) {
    const u = new URL(scratchUrl);
    const env = {
        ...process.env,
        DATABASE_URL: scratchUrl,
        PGHOST: u.hostname,
        PGPORT: u.port || '5432',
        PGUSER: decodeURIComponent(u.username),
        PGPASSWORD: decodeURIComponent(u.password),
        PGDATABASE: databaseOf(scratchUrl),
        REHEARSAL_DATABASE_URL: scratchUrl,
        REHEARSAL_PHASE: phase,
    };
    for (const name of extraNames)
        env[name] = scratchUrl;
    return env;
}
async function runStep(step, phase, scratchUrl, o) {
    const started = Date.now();
    if (step.kind === 'sql') {
        const sql = readFileSync(resolve(o.cwd, step.file), 'utf8');
        const client = new pg.Client({ connectionString: scratchUrl, application_name: `migration-rehearsal-${phase}` });
        try {
            await client.connect();
            await client.query(sql);
            return { phase, step: describeStep(step), ok: true, durationMs: Date.now() - started, exitCode: 0, output: '' };
        }
        catch (err) {
            const e = err;
            const line = e.position ? ` (line ${sql.slice(0, Number(e.position)).split('\n').length})` : '';
            return { phase, step: describeStep(step), ok: false, durationMs: Date.now() - started, exitCode: 1, output: `${e.message}${line}` };
        }
        finally {
            await client.end().catch(() => { });
        }
    }
    const cmd = step.command.replaceAll('{url}', scratchUrl);
    const res = await run(cmd, [], {
        shell: true,
        cwd: o.cwd,
        env: commandEnv(scratchUrl, phase, o.urlEnv),
        timeoutMs: o.timeoutMs,
        echo: o.verbose,
    });
    return {
        phase,
        step: describeStep(step),
        ok: res.code === 0,
        durationMs: Date.now() - started,
        exitCode: res.code,
        output: res.output.split(scratchUrl).join(redact(scratchUrl)),
    };
}
const MAX_LINES = 40;
const cap = (lines) => (lines.length > MAX_LINES ? [...lines.slice(0, MAX_LINES), `… and ${lines.length - MAX_LINES} more`] : lines);
function schemaLines(d, addedMeans, removedMeans) {
    return cap([
        ...d.added.map((x) => `+ ${x.key}${x.def ? `: ${x.def}` : ''} (${addedMeans})`),
        ...d.removed.map((x) => `- ${x.key}${x.def ? `: ${x.def}` : ''} (${removedMeans})`),
        ...d.changed.map((x) => `~ ${x.key}: was "${x.before}", now "${x.after}"`),
    ]);
}
function dataLines(diffs) {
    return cap(diffs.map((d) => {
        if (d.after.rows < d.before.rows)
            return `${d.table}: ${d.before.rows} rows before, ${d.after.rows} after (${d.before.rows - d.after.rows} lost)`;
        if (d.after.rows > d.before.rows)
            return `${d.table}: ${d.before.rows} rows before, ${d.after.rows} after (${d.after.rows - d.before.rows} extra)`;
        return `${d.table}: same ${d.after.rows} rows, but their contents changed`;
    }));
}
const phaseName = { up: 'up', down: 'down', reapply: 'up again' };
export async function rehearse(o, log = () => { }) {
    const startedAt = new Date().toISOString();
    const ignored = new Set([...DEFAULT_IGNORED_TABLES, ...o.ignoreTables]);
    const name = scratchName();
    const phases = [];
    const findings = [];
    let monitor;
    let created = false;
    let tables = 0;
    let rows = 0;
    const snap = (url) => withClient(url, (c) => snapshot(c, o.data, ignored));
    const finish = () => {
        const locks = mergeLocks(monitor?.locks ?? []);
        const statements = monitor?.statementList() ?? [];
        for (const l of locks) {
            if (l.heldMs > o.maxLockMs) {
                findings.push({
                    id: 'LONG_LOCK',
                    severity: 'error',
                    title: `"${phaseName[l.phase]}" locked ${l.table} for about ${fmtMs(l.heldMs)}, blocking ${l.blocks}`,
                    details: [`Lock: ${l.mode}. Limit: ${fmtMs(o.maxLockMs)} (--max-lock).`, `Statement: ${l.query}`],
                });
            }
        }
        if (o.maxStatementMs > 0) {
            for (const s of statements) {
                if (s.ms > o.maxStatementMs) {
                    findings.push({
                        id: 'SLOW_STATEMENT',
                        severity: 'error',
                        title: `A statement in "${phaseName[s.phase]}" ran for about ${fmtMs(s.ms)}`,
                        details: [`Limit: ${fmtMs(o.maxStatementMs)} (--max-statement).`, `Statement: ${s.query}`],
                    });
                }
            }
        }
        if (monitor && monitor.errors > 0) {
            findings.push({
                id: 'MONITOR_ERRORS',
                severity: 'warning',
                title: `The lock monitor failed ${monitor.errors} time(s); lock and timing results may be incomplete`,
                details: [],
            });
        }
        const order = { error: 0, warning: 1, info: 2 };
        findings.sort((a, b) => order[a.severity] - order[b.severity]);
        return {
            tool: 'migration-rehearsal',
            version: VERSION,
            startedAt,
            finishedAt: new Date().toISOString(),
            source: sourceLabel(o),
            scratchDatabase: name,
            kept: o.keep && created,
            dataMode: o.data,
            thresholds: { maxLockMs: o.maxLockMs, maxStatementMs: o.maxStatementMs, pollMs: o.pollMs },
            phases,
            locks: locks.sort((a, b) => b.heldMs - a.heldMs),
            statements: statements.filter((s) => s.ms >= 100).slice(0, 20),
            tables,
            rows,
            findings,
            verdict: findings.some((f) => f.severity === 'error') ? 'fail' : 'pass',
        };
    };
    const phase = async (p, step, scratchUrl) => {
        log(`Running "${phaseName[p]}": ${describeStep(step)}`);
        monitor.start(p);
        const result = await runStep(step, p, scratchUrl, o);
        await monitor.stop();
        phases.push(result);
        if (!result.ok) {
            findings.push({
                id: `${p.toUpperCase()}_FAILED`,
                severity: 'error',
                title: `"${phaseName[p]}" failed${result.exitCode !== null && step.kind === 'command' ? ` with exit code ${result.exitCode}` : ''}`,
                details: result.output.trim().split('\n').slice(-20),
            });
        }
        return result.ok;
    };
    try {
        log(`Creating scratch database ${name} from ${sourceLabel(o)}`);
        const scratchUrl = await createScratch(o.serverUrl, o.source, name, o.verbose);
        created = true;
        monitor = new Monitor(scratchUrl, o.pollMs);
        await monitor.connect();
        log('Reading the starting schema and data');
        const baseline = await snap(scratchUrl);
        tables = Object.keys(baseline.data).length;
        rows = Object.values(baseline.data).reduce((n, t) => n + t.rows, 0);
        if (o.data !== 'off' && rows === 0) {
            findings.push({
                id: 'EMPTY_DATA',
                severity: 'warning',
                title: 'The source has no rows, so this rehearsal cannot show data loss or real lock times',
                details: ['Use a copy of production, or a masked sample of it, as the source.'],
            });
        }
        if (!(await phase('up', o.up, scratchUrl)))
            return finish();
        const afterUp = await snap(scratchUrl);
        const upSchema = diffSchema(baseline.schema, afterUp.schema);
        const upData = diffData(baseline, afterUp, o.data === 'checksum');
        if (isEmptyDiff(upSchema) && upData.length === 0) {
            findings.push({
                id: 'UP_NO_CHANGE',
                severity: 'warning',
                title: '"up" changed nothing in the scratch database',
                details: [
                    'Either there were no pending migrations, or the command migrated a different database.',
                    'Commands get the scratch database as DATABASE_URL and PG* variables. Check that your tool reads one of them, or pass --url-env NAME.',
                ],
            });
        }
        const invalid = Object.entries(afterUp.schema).filter(([k, v]) => k.startsWith('index ') && v.def.endsWith('(INVALID)'));
        if (invalid.length) {
            findings.push({
                id: 'INVALID_INDEX',
                severity: 'error',
                title: '"up" left invalid indexes behind',
                details: invalid.map(([k]) => `${k}: Postgres won't use it, but still updates it on every write. A failed CREATE INDEX CONCURRENTLY does this.`),
            });
        }
        if (!o.down) {
            findings.push({
                id: 'NO_DOWN',
                severity: 'info',
                title: 'No down migration given, so rollback was not tested',
                details: ['Pass --down or --down-file to check that the migration can be undone.'],
            });
            return finish();
        }
        if (!(await phase('down', o.down, scratchUrl)))
            return finish();
        const afterDown = await snap(scratchUrl);
        const downSchema = diffSchema(baseline.schema, afterDown.schema);
        if (!isEmptyDiff(downSchema)) {
            findings.push({
                id: 'DOWN_SCHEMA_DRIFT',
                severity: 'error',
                title: '"down" did not restore the original schema',
                details: schemaLines(downSchema, 'left behind after down', 'missing after down'),
            });
        }
        const downData = diffData(baseline, afterDown, o.data === 'checksum');
        if (downData.length) {
            findings.push({
                id: 'DOWN_DATA_LOSS',
                severity: 'error',
                title: '"down" did not restore the original data',
                details: [...dataLines(downData), 'Rolling back in production would lose or alter this data.'],
            });
        }
        if (!o.reapply)
            return finish();
        if (!(await phase('reapply', o.up, scratchUrl)))
            return finish();
        const afterReapply = await snap(scratchUrl);
        const reSchema = diffSchema(afterUp.schema, afterReapply.schema);
        if (!isEmptyDiff(reSchema)) {
            findings.push({
                id: 'REAPPLY_SCHEMA_DRIFT',
                severity: 'error',
                title: 'Running "up" again after "down" gave a different schema than the first "up"',
                details: schemaLines(reSchema, 'only after the second up', 'only after the first up'),
            });
        }
        const reData = diffData(afterUp, afterReapply, o.data === 'checksum');
        if (reData.length) {
            findings.push({
                id: 'REAPPLY_DATA_DIFF',
                severity: 'warning',
                title: 'Running "up" again after "down" gave different data than the first "up"',
                details: [...dataLines(reData), 'Fine if the migration stamps times or random IDs; otherwise it may not be repeatable.'],
            });
        }
        return finish();
    }
    catch (err) {
        findings.push({ id: 'SETUP_FAILED', severity: 'error', title: 'The rehearsal could not run', details: String(err.message).split('\n') });
        return finish();
    }
    finally {
        await monitor?.end();
        if (created && !o.keep) {
            log(`Dropping scratch database ${name}`);
            await dropScratch(o.serverUrl, o.source, name).catch((e) => log(`Could not drop ${name}: ${e.message}`));
        }
    }
}
const STRENGTH = { AccessExclusiveLock: 4, ExclusiveLock: 3, ShareRowExclusiveLock: 2, ShareLock: 1 };
/**
 * One statement often holds several locks on a table at once (ALTER TABLE takes ACCESS
 * EXCLUSIVE, a CREATE INDEX in the same transaction adds SHARE). Per step and table, keep
 * the longest hold of each mode, then drop weaker modes that weren't held longer than a
 * stronger one: the stronger lock already blocked everything they block.
 */
export function mergeLocks(locks) {
    const longest = new Map();
    for (const l of locks) {
        const key = `${l.phase}|${l.table}|${l.mode}`;
        const prev = longest.get(key);
        if (!prev || l.heldMs > prev.heldMs)
            longest.set(key, l);
    }
    const all = [...longest.values()];
    return all.filter((l) => !all.some((s) => s !== l && s.phase === l.phase && s.table === l.table && STRENGTH[s.mode] > STRENGTH[l.mode] && s.heldMs >= l.heldMs));
}
export function fmtMs(ms) {
    if (ms < 1000)
        return `${ms} ms`;
    if (ms < 60_000)
        return `${(ms / 1000).toFixed(1)} s`;
    return `${Math.floor(ms / 60_000)} min ${Math.round((ms % 60_000) / 1000)} s`;
}
