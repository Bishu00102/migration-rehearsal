// The rehearsal: copy the data, then for each migration run up and snapshot; then down
// (newest first) and compare with the state before that migration; then up again and
// compare with the first run. Everything is measured while it runs.
import { readFileSync } from 'node:fs';
import { basename, relative, resolve } from 'node:path';
import { runCheck, planRegression } from './checks.js';
import { databaseOf, redact, run, scratchName, withClient } from './db.js';
import { engineFor, postgres } from './engine.js';
import { anyChange, diffData, diffSchema, isEmptyDiff } from './diff.js';
import { fmtBytes, fmtMs, fmtNum } from './format.js';
import { riskHints } from './hints.js';
import { DEFAULT_IGNORED_TABLES, appliedCount, findRewrites } from './snapshot.js';
import { Traffic } from './traffic.js';
import { VERSION } from './version.js';
export { fmtMs };
export function describeStep(step) {
    return step.kind === 'command' ? step.command : `SQL file ${step.file}`;
}
export function sourceLabel(o) {
    const s = o.source;
    if (s.kind === 'template')
        return `copy of database "${s.database}"`;
    if (s.kind === 'dump')
        return `dump file ${s.file}`;
    return `copy of ${redact(s.url)}`;
}
/** Values for {placeholders} in commands. */
export function placeholders(scratchUrl, extra, engine = postgres) {
    const u = new URL(scratchUrl);
    const database = databaseOf(scratchUrl);
    const port = u.port || engine.defaultPort;
    return {
        url: scratchUrl,
        jdbc_url: engine.jdbcUrl(u.hostname, port, database),
        host: u.hostname,
        port,
        user: decodeURIComponent(u.username),
        password: decodeURIComponent(u.password),
        database,
        dir: extra.dir,
        steps: String(extra.steps),
    };
}
export function fillPlaceholders(command, values) {
    return command.replace(/\{(url|jdbc_url|host|port|user|password|database|dir|steps)\}/g, (_, k) => values[k]);
}
/** Environment for migration commands: every common way of naming the database points at the scratch copy. */
export function commandEnv(scratchUrl, phase, extraNames, engine = postgres) {
    const v = placeholders(scratchUrl, { dir: '', steps: 0 }, engine);
    const env = {
        ...process.env,
        DATABASE_URL: scratchUrl,
        ...engine.env(scratchUrl, v),
        JDBC_DATABASE_URL: v.jdbc_url,
        FLYWAY_URL: v.jdbc_url,
        FLYWAY_USER: v.user,
        FLYWAY_PASSWORD: v.password,
        REHEARSAL_DATABASE_URL: scratchUrl,
        REHEARSAL_PHASE: phase,
    };
    for (const name of extraNames)
        env[name] = scratchUrl;
    return env;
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
            return `${d.table}: ${fmtNum(d.before.rows)} rows before, ${fmtNum(d.after.rows)} after (${fmtNum(d.before.rows - d.after.rows)} lost)`;
        if (d.after.rows > d.before.rows)
            return `${d.table}: ${fmtNum(d.before.rows)} rows before, ${fmtNum(d.after.rows)} after (${fmtNum(d.after.rows - d.before.rows)} extra)`;
        return `${d.table}: same ${fmtNum(d.after.rows)} rows, but their contents changed`;
    }));
}
/**
 * Differences a step inherited rather than caused: they were already there before it ran
 * (expected vs actual starting state), and the step left that table or object as it was.
 * Without this, one leaky rollback would be blamed on every older migration too.
 */
export function withoutInherited(sd, dd, expectedStart, actualStart, end) {
    const carried = diffSchema(expectedStart.schema, actualStart.schema);
    const carriedKeys = new Set([...carried.added, ...carried.removed, ...carried.changed].map((x) => x.key));
    const untouched = (key) => actualStart.schema[key]?.def === end.schema[key]?.def;
    const keepSchema = (x) => !(carriedKeys.has(x.key) && untouched(x.key));
    const carriedTables = new Set(diffData(expectedStart, actualStart, true).map((d) => d.table));
    const same = (t) => actualStart.data[t]?.rows === end.data[t]?.rows && actualStart.data[t]?.checksum === end.data[t]?.checksum;
    const out = {
        sd: { added: sd.added.filter(keepSchema), removed: sd.removed.filter(keepSchema), changed: sd.changed.filter(keepSchema) },
        dd: dd.filter((d) => !(carriedTables.has(d.table) && same(d.table))),
        dropped: 0,
    };
    out.dropped = sd.added.length + sd.removed.length + sd.changed.length + dd.length - (out.sd.added.length + out.sd.removed.length + out.sd.changed.length + out.dd.length);
    return { ...out, dropped: out.dropped };
}
const inheritedNote = 'This step started from a state that already differed (see the findings for newer migrations), so part of this may follow from that.';
const STRENGTH = {
    AccessExclusiveLock: 4,
    ExclusiveLock: 3,
    ShareRowExclusiveLock: 2,
    ShareLock: 1,
    EXCLUSIVE: 4,
    SHARED_NO_READ_WRITE: 3,
    SHARED_NO_WRITE: 2,
    SHARED_READ_ONLY: 1,
};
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
/** Why a step may look like it changed nothing, worded for what actually ran. */
function noChangeDetails(o, step, engineName) {
    const out = step.kind === 'sql'
        ? ['The SQL ran but changed no schema or data that the rehearsal compares.']
        : [
            'Either there were no pending migrations, or the command migrated a different database.',
            `Commands get the scratch database as DATABASE_URL and ${engineName === 'mysql' ? 'MYSQL_* / DB_*' : 'PG*'} variables. Check that your tool reads one of them, or pass --url-env NAME.`,
        ];
    if (o.ignoreTables.length)
        out.push(`Changes to ignored tables (${o.ignoreTables.join(', ')}) are not compared.`);
    if (o.data === 'count')
        out.push('With --data count only row counts are compared, so edits to existing rows do not show.');
    return out;
}
const fileOf = (o, step) => (step.kind === 'sql' ? relative(o.cwd, resolve(o.cwd, step.file)).replace(/\\/g, '/') : undefined);
async function execStep(ctx, step, label) {
    const { o, scratchUrl, engine } = ctx;
    if (step.kind === 'sql') {
        const sql = readFileSync(resolve(o.cwd, step.file), 'utf8');
        const r = await engine.execSql(scratchUrl, sql);
        return { ok: r.ok, exitCode: r.ok ? 0 : 1, output: r.output, command: describeStep(step) };
    }
    const values = placeholders(scratchUrl, { dir: o.migrationsDir, steps: Math.max(1, ctx.stepsCount) }, engine);
    const cmd = fillPlaceholders(step.command, values);
    const res = await run(cmd, [], { shell: true, cwd: o.cwd, env: commandEnv(scratchUrl, label, o.urlEnv, engine), timeoutMs: o.timeoutMs, echo: o.verbose });
    const hide = (s) => {
        let out = s.split(scratchUrl).join(redact(scratchUrl));
        if (values.password)
            out = out.split(values.password).join('***');
        return out;
    };
    return { ok: res.code === 0, exitCode: res.code, output: hide(res.output), command: hide(fillPlaceholders(step.command, { ...values, password: '***' })) };
}
/** Largest tables first; traffic goes to these. */
function trafficTables(o, snap) {
    if (o.traffic?.tables.length)
        return o.traffic.tables.map((t) => (t.includes('.') ? t : `public.${t}`)).filter((t) => t in snap.data || `table ${t}` in snap.storage);
    return Object.entries(snap.storage)
        .filter(([k]) => k.startsWith('table '))
        .sort((a, b) => b[1].bytes - a[1].bytes)
        .slice(0, 20)
        .map(([, r]) => r.table);
}
async function runPhase(ctx, kind, step, name, s, label, before) {
    const { o, monitor, traffic } = ctx;
    ctx.log(`Running "${label}": ${describeStep(s)}`);
    const wal = await monitor.walPosition();
    monitor.start(label, before.dbBytes);
    traffic?.start(trafficTables(o, before));
    const started = Date.now();
    const res = await execStep(ctx, s, label);
    const durationMs = Date.now() - started;
    const trafficStats = traffic ? await traffic.stop() : [];
    const peak = await monitor.stop();
    const walBytes = await monitor.walSince(wal);
    const after = res.ok ? await ctx.engine.snapshot(ctx.scratchUrl, o.data, ctx.ignored) : null;
    const result = {
        kind,
        label,
        step,
        name,
        command: res.command,
        ok: res.ok,
        durationMs,
        exitCode: res.exitCode,
        output: res.output,
        walBytes,
        dbBytesBefore: before.dbBytes,
        dbBytesAfter: after?.dbBytes ?? before.dbBytes,
        peakDbBytes: Math.max(peak, after?.dbBytes ?? 0),
        rewrites: after ? findRewrites(before, after) : [],
        traffic: trafficStats,
    };
    ctx.phases.push(result);
    const file = fileOf(o, s);
    if (!res.ok) {
        ctx.findings.push({
            id: `${kind.toUpperCase()}_FAILED`,
            severity: 'error',
            phase: label,
            file,
            title: `"${label}" failed${res.exitCode !== null && s.kind === 'command' ? ` with exit code ${res.exitCode}` : ''}`,
            details: [
                ...res.output.trim().split('\n').slice(-20),
                // A common slip: SQL passed where a shell command is expected.
                ...(s.kind === 'command' && /^\s*(select|insert|update|delete|alter|create|drop|truncate|begin|with)\s/i.test(s.command)
                    ? [`--${kind === 'down' ? 'down' : 'up'} runs a shell command. To run SQL, put it in a file and use --${kind === 'down' ? 'down' : 'up'}-file.`]
                    : []),
            ],
        });
    }
    if (o.maxWalBytes > 0 && walBytes !== null && walBytes > o.maxWalBytes) {
        ctx.findings.push({
            id: 'MAX_WAL',
            severity: 'error',
            phase: label,
            file,
            title: `"${label}" wrote ${fmtBytes(walBytes)} of WAL`,
            details: [`Limit: ${fmtBytes(o.maxWalBytes)} (--max-wal).`, 'Replicas and backups must replay all of it; replicas can fall behind meanwhile.'],
        });
    }
    const growth = result.peakDbBytes - before.dbBytes;
    if (o.maxDiskGrowthBytes > 0 && growth > o.maxDiskGrowthBytes) {
        ctx.findings.push({
            id: 'DISK_GROWTH',
            severity: 'error',
            phase: label,
            file,
            title: `"${label}" needed ${fmtBytes(growth)} of extra disk at its peak`,
            details: [`Limit: ${fmtBytes(o.maxDiskGrowthBytes)} (--max-disk-growth).`, 'A rewrite holds the old and the new copy of a table until it commits.'],
        });
    }
    for (const t of trafficStats) {
        if (t.timeouts > 0) {
            ctx.findings.push({
                id: 'TRAFFIC_TIMEOUTS',
                severity: 'error',
                phase: label,
                file,
                title: `During "${label}", ${fmtNum(t.timeouts)} of ${fmtNum(t.reads + t.writes)} simulated app queries on ${t.table} timed out`,
                details: [`Timeout: ${fmtMs(o.traffic.timeoutMs)} (--traffic-timeout). Worst wait: ${fmtMs(t.maxMs)}.`, 'Those would have been failed requests in production.'],
            });
        }
        if (t.errors > 0) {
            ctx.findings.push({
                id: 'TRAFFIC_ERRORS',
                severity: 'warning',
                phase: label,
                file,
                title: `During "${label}", ${fmtNum(t.errors)} simulated app queries on ${t.table} failed`,
                details: [t.firstError ?? '', 'If the step drops or renames this table, code that still uses it breaks during the deploy.'],
            });
        }
    }
    return { result, after };
}
export async function rehearse(o, log = () => { }) {
    const startedAt = new Date().toISOString();
    const ignored = new Set([...DEFAULT_IGNORED_TABLES, ...o.ignoreTables]);
    const name = scratchName();
    const phases = [];
    const findings = [];
    const migrations = [];
    const checkRows = [];
    let monitor;
    let engine = postgres;
    let traffic;
    let created = false;
    let tables = 0;
    let rows = 0;
    let build;
    const finish = () => {
        const locks = mergeLocks(monitor?.locks ?? []);
        const statements = monitor?.statementList() ?? [];
        for (const l of locks) {
            if (l.heldMs > o.maxLockMs) {
                findings.push({
                    id: 'LONG_LOCK',
                    severity: 'error',
                    phase: l.phase,
                    title: `"${l.phase}" locked ${l.table} for about ${fmtMs(l.heldMs)}, blocking ${l.blocks}`,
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
                        phase: s.phase,
                        title: `A statement in "${s.phase}" ran for about ${fmtMs(s.ms)}`,
                        details: [`Limit: ${fmtMs(o.maxStatementMs)} (--max-statement).`, `Statement: ${s.query}`],
                    });
                }
            }
        }
        if (monitor && monitor.errors > 0) {
            findings.push({ id: 'MONITOR_ERRORS', severity: 'warning', title: `The lock monitor failed ${monitor.errors} time(s); lock and timing results may be incomplete`, details: [] });
        }
        // Attach the migration file to lock findings where the step was a SQL file.
        for (const f of findings) {
            if (!f.file && f.phase) {
                const p = phases.find((x) => x.label === f.phase);
                const m = p?.command.match(/^SQL file (.+)$/);
                if (m)
                    f.file = relative(o.cwd, resolve(o.cwd, m[1])).replace(/\\/g, '/');
            }
        }
        let estimate;
        if (build?.sampledPercent && build.sourceRows > 0 && rows > 0) {
            const factor = build.sourceRows / rows;
            estimate = {
                factor,
                sourceRows: build.sourceRows,
                copiedRows: rows,
                phases: phases.map((p) => ({ label: p.label, measuredMs: p.durationMs, estimatedMs: Math.round(p.durationMs * factor) })),
                locks: locks.map((l) => ({ phase: l.phase, table: l.table, mode: l.mode, measuredMs: l.heldMs, estimatedMs: Math.round(l.heldMs * factor) })),
            };
            for (const l of estimate.locks) {
                if (l.estimatedMs > o.maxLockMs && l.measuredMs <= o.maxLockMs) {
                    findings.push({
                        id: 'LONG_LOCK_ESTIMATED',
                        severity: 'warning',
                        phase: l.phase,
                        title: `On the full data, "${l.phase}" would lock ${l.table} for roughly ${fmtMs(l.estimatedMs)}`,
                        details: [`Measured ${fmtMs(l.measuredMs)} on a ${build.sampledPercent}% sample, scaled ×${factor.toFixed(1)}. Limit: ${fmtMs(o.maxLockMs)}.`, 'Assumes time grows linearly with rows; indexes grow a little faster.'],
                    });
                }
            }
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
            thresholds: { maxLockMs: o.maxLockMs, maxStatementMs: o.maxStatementMs, pollMs: o.pollMs, maxWalBytes: o.maxWalBytes, maxDiskGrowthBytes: o.maxDiskGrowthBytes },
            migrations,
            phases,
            locks: locks.sort((a, b) => b.heldMs - a.heldMs),
            statements: statements.filter((s) => s.ms >= 100).slice(0, 20),
            tables,
            rows,
            copy: { sampledPercent: build?.sampledPercent, masked: !!build?.masked, cached: build?.cached },
            checks: checkRows,
            estimate,
            findings,
            verdict: findings.some((f) => f.severity === 'error') ? 'fail' : 'pass',
        };
    };
    try {
        engine = await engineFor(o.serverUrl);
        created = true;
        build = await engine.build(o, name, log);
        const scratchUrl = build.url;
        for (const n of build.notes)
            findings.push(n);
        monitor = engine.monitor(scratchUrl, o.pollMs);
        await monitor.connect();
        if (o.traffic) {
            traffic = new Traffic(scratchUrl, o.traffic);
            await traffic.connect();
        }
        const ctx = { o, scratchUrl, phases, findings, monitor, engine, traffic, stepsCount: 0, ignored, log };
        const snap = () => engine.snapshot(scratchUrl, o.data, ignored);
        // Old-app queries need fresh statistics for meaningful plans.
        const checks = o.checkQueries;
        const analyze = () => (checks.length ? withClient(scratchUrl, (c) => c.query('ANALYZE')) : Promise.resolve());
        const basePlans = new Map();
        const validChecks = [];
        const runChecks = async (label, kind) => {
            if (!validChecks.length)
                return;
            await analyze();
            await withClient(scratchUrl, async (c) => {
                for (const q of validChecks) {
                    const r = await runCheck(c, q, o.checkMode, o.timeoutMs);
                    const row = checkRows.find((x) => x.name === q.name);
                    if (!r.ok) {
                        // Report each broken query once per direction: the first migration that broke it.
                        const id = kind === 'up' ? 'APP_COMPAT_BROKEN' : 'ROLLBACK_COMPAT_BROKEN';
                        if (findings.some((f) => f.id === id && f.title.includes(`"${q.name}"`)))
                            continue;
                        row.status = 'broken';
                        row.detail ??= `${label}: ${r.error}`;
                        findings.push({
                            id: kind === 'up' ? 'APP_COMPAT_BROKEN' : 'ROLLBACK_COMPAT_BROKEN',
                            severity: 'error',
                            phase: label,
                            file: o.checkQueriesFile,
                            title: kind === 'up' ? `After "${label}", the current app's query "${q.name}" fails` : `After rolling back, the app's query "${q.name}" fails`,
                            details: [r.error, kind === 'up' ? 'The deployed app runs this query until the new version is out. Expand first, contract in a later release.' : 'Rolling back would not bring the app back.'],
                        });
                    }
                    else if (kind === 'up' && r.plan && basePlans.get(q.name)) {
                        const reg = planRegression(basePlans.get(q.name), r.plan, o.planFactor);
                        if (reg && !findings.some((f) => f.id === 'PLAN_REGRESSION' && f.title.includes(`"${q.name}"`))) {
                            findings.push({
                                id: 'PLAN_REGRESSION',
                                severity: 'warning',
                                phase: label,
                                file: o.checkQueriesFile,
                                title: `After "${label}", the plan for "${q.name}" got slower`,
                                details: [reg],
                            });
                        }
                    }
                }
            });
        };
        log('Reading the starting schema and data');
        const baseline = await snap();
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
        if (checks.length) {
            await analyze();
            await withClient(scratchUrl, async (c) => {
                for (const q of checks) {
                    const r = await runCheck(c, q, o.checkMode, o.timeoutMs);
                    if (r.ok) {
                        validChecks.push(q);
                        basePlans.set(q.name, r.plan);
                        checkRows.push({ name: q.name, status: 'ok' });
                    }
                    else {
                        checkRows.push({ name: q.name, status: 'invalid', detail: r.error });
                        findings.push({
                            id: 'CHECK_QUERY_INVALID',
                            severity: 'warning',
                            file: o.checkQueriesFile,
                            title: `Check query "${q.name}" already fails before any migration, so it was skipped`,
                            details: [r.error],
                        });
                    }
                }
            });
        }
        // Forward: apply migrations one by one (or all at once), snapshot after each.
        const snaps = [baseline];
        const applied = [];
        const single = !!o.steps && o.steps.length === 1;
        const fixed = o.steps;
        const maxSteps = fixed ? fixed.length : o.iterate.max;
        let forwardOk = true;
        for (let i = 1; i <= maxSteps; i++) {
            const step = fixed ? fixed[i - 1] : { name: `migration ${i}`, up: o.iterate.up, down: o.iterate.down };
            const label = single ? 'up' : fixed ? `up ${i}/${fixed.length}` : `up #${i}`;
            const prev = snaps[snaps.length - 1];
            const { result, after } = await runPhase(ctx, 'up', i, step.name, step.up, label, prev);
            if (!after) {
                forwardOk = false;
                if (!fixed)
                    migrations.push(step.name);
                applied.push(step);
                break;
            }
            const changed = anyChange(prev, after);
            if (!fixed && !changed) {
                // Nothing left to apply: that run was not a migration.
                phases.pop();
                if (i === 1) {
                    findings.push({
                        id: 'UP_NO_CHANGE',
                        severity: 'warning',
                        title: `"${o.iterate.up.kind === 'command' ? o.iterate.up.command : 'up'}" changed nothing in the scratch database`,
                        details: noChangeDetails(o, o.iterate.up, engine.name),
                    });
                }
                break;
            }
            if (!fixed && i === maxSteps) {
                findings.push({ id: 'MAX_STEPS', severity: 'warning', title: `Stopped after ${maxSteps} migrations (--max-steps); there may be more`, details: [] });
            }
            migrations.push(step.name);
            applied.push(step);
            snaps.push(after);
            const file = fileOf(o, step.up);
            if (!changed) {
                findings.push({
                    id: 'UP_NO_CHANGE',
                    severity: 'warning',
                    phase: label,
                    file,
                    title: `"${label}" changed nothing in the scratch database`,
                    details: noChangeDetails(o, step.up, engine.name),
                });
            }
            const invalid = Object.entries(after.schema).filter(([k, v]) => k.startsWith('index ') && v.def.endsWith('(INVALID)') && !prev.schema[k]?.def.endsWith('(INVALID)'));
            if (invalid.length) {
                findings.push({
                    id: 'INVALID_INDEX',
                    severity: 'error',
                    phase: label,
                    file,
                    title: `"${label}" left invalid indexes behind`,
                    details: invalid.map(([k]) => `${k}: Postgres won't use it, but still updates it on every write. A failed CREATE INDEX CONCURRENTLY does this.`),
                });
            }
            if (o.hints && engine.name === 'postgres') {
                const diff = diffSchema(prev.schema, after.schema);
                const locks = mergeLocks(monitor.locks.filter((l) => l.phase === label));
                findings.push(...riskHints({ phase: label, before: prev, after, diff, rewrites: result.rewrites, locks, minRows: o.hintMinRows, pollMs: o.pollMs, file }));
            }
            await runChecks(label, 'up');
        }
        ctx.stepsCount = appliedCount(baseline, snaps[snaps.length - 1]);
        if (fixed && fixed.length > 1)
            migrations.splice(0, migrations.length, ...fixed.slice(0, applied.length).map((s) => s.name));
        if (single)
            migrations.splice(0, migrations.length, fixed[0].name);
        if (!forwardOk)
            return finish();
        const downs = applied.every((s) => s.down);
        if (!downs || !applied.length) {
            if (applied.length) {
                findings.push({ id: 'NO_DOWN', severity: 'info', title: 'No down migration given, so rollback was not tested', details: ['Pass --down, --down-file or --step-down to check that the migrations can be undone.'] });
            }
            return finish();
        }
        // Backward: newest first; each down must restore the state before its up.
        let downFrom = snaps[applied.length];
        for (let i = applied.length; i >= 1; i--) {
            const step = applied[i - 1];
            const label = single ? 'down' : fixed ? `down ${i}/${fixed.length}` : `down #${i}`;
            const { after } = await runPhase(ctx, 'down', i, step.name, step.down, label, downFrom);
            if (!after)
                return finish();
            const target = snaps[i - 1];
            const file = fileOf(o, step.down);
            // Expected state before this down: right after its up. Actual: whatever newer downs left.
            const own = withoutInherited(diffSchema(target.schema, after.schema), diffData(target, after, o.data === 'checksum'), snaps[i], downFrom, after);
            const carried = !isEmptyDiff(diffSchema(snaps[i].schema, downFrom.schema)) || diffData(snaps[i], downFrom, true).length > 0;
            const sd = own.sd;
            if (!isEmptyDiff(sd)) {
                findings.push({
                    id: 'DOWN_SCHEMA_DRIFT',
                    severity: 'error',
                    phase: label,
                    file,
                    title: single ? '"down" did not restore the original schema' : `"${label}" (${step.name}) did not restore the schema from before that migration`,
                    details: [...schemaLines(sd, 'left behind after down', 'missing after down'), ...(carried ? [inheritedNote] : [])],
                });
            }
            const dd = own.dd;
            if (dd.length) {
                findings.push({
                    id: 'DOWN_DATA_LOSS',
                    severity: 'error',
                    phase: label,
                    file,
                    title: single ? '"down" did not restore the original data' : `"${label}" (${step.name}) did not restore the data from before that migration`,
                    details: [...dataLines(dd), 'Rolling back in production would lose or alter this data.', ...(carried ? [inheritedNote] : [])],
                });
            }
            if (i === 1)
                await runChecks(label, 'down');
            downFrom = after;
        }
        if (!o.reapply)
            return finish();
        // Again: apply each migration a second time; it should give the same result as the first.
        let prev = downFrom;
        for (let i = 1; i <= applied.length; i++) {
            const step = applied[i - 1];
            const label = single ? 'up again' : fixed ? `up again ${i}/${fixed.length}` : `up again #${i}`;
            const { after } = await runPhase(ctx, 'reapply', i, step.name, step.up, label, prev);
            if (!after)
                return finish();
            const file = fileOf(o, step.up);
            // Expected state before this up: as before the first run of it. Actual: prev.
            const own = withoutInherited(diffSchema(snaps[i].schema, after.schema), diffData(snaps[i], after, o.data === 'checksum'), snaps[i - 1], prev, after);
            const carried = !isEmptyDiff(diffSchema(snaps[i - 1].schema, prev.schema)) || diffData(snaps[i - 1], prev, true).length > 0;
            const rs = own.sd;
            if (!isEmptyDiff(rs)) {
                findings.push({
                    id: 'REAPPLY_SCHEMA_DRIFT',
                    severity: 'error',
                    phase: label,
                    file,
                    title: single ? 'Running "up" again after "down" gave a different schema than the first "up"' : `"${label}" (${step.name}) gave a different schema than the first time`,
                    details: [...schemaLines(rs, 'only after the second up', 'only after the first up'), ...(carried ? [inheritedNote] : [])],
                });
            }
            const rd = own.dd;
            if (rd.length) {
                findings.push({
                    id: 'REAPPLY_DATA_DIFF',
                    severity: 'warning',
                    phase: label,
                    file,
                    title: single ? 'Running "up" again after "down" gave different data than the first "up"' : `"${label}" (${step.name}) gave different data than the first time`,
                    details: [...dataLines(rd), carried ? inheritedNote : 'Fine if the migration stamps times or random IDs; otherwise it may not be repeatable.'],
                });
            }
            prev = after;
        }
        return finish();
    }
    catch (err) {
        const e = err;
        const details = String(e.message).split('\n');
        // Connection problems: say which server, and what to check.
        if (['ECONNREFUSED', 'ENOTFOUND', 'ETIMEDOUT', 'EHOSTUNREACH', 'ECONNRESET'].includes(e.code ?? '')) {
            details.push(`Could not reach the scratch server ${redact(o.serverUrl)}. Is it running, and are the host and port right?`);
        }
        else if (e.code === '28P01' || e.code === '28000' || e.code === 'ER_ACCESS_DENIED_ERROR') {
            details.push(`The scratch server ${redact(o.serverUrl)} refused the user or password.`);
        }
        findings.push({ id: 'SETUP_FAILED', severity: 'error', title: 'The rehearsal could not run', details });
        return finish();
    }
    finally {
        await traffic?.end();
        await monitor?.end();
        if (created && !o.keep) {
            log(`Dropping scratch database ${name}`);
            await engine.drop(o.serverUrl, name).catch((e) => log(`Could not drop ${name}: ${e.message}`));
        }
    }
}
export const stepNameFromFile = (f) => basename(f).replace(/\.(up|down)?\.?sql$/i, '').replace(/\.$/, '');
