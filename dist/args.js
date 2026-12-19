import { existsSync, readFileSync } from 'node:fs';
import { relative, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { parseCheckQueries } from './checks.js';
import { findConfig, loadConfig } from './config.js';
import { parseBytes } from './format.js';
import { PRESETS, presetHelp } from './presets.js';
import { stepNameFromFile } from './rehearse.js';
import { VERSION } from './version.js';
export class UsageError extends Error {
}
export const HELP = `migration-rehearsal ${VERSION}
Rehearse database migrations on a throwaway copy of real data.

It copies your data into a new scratch database, then runs
  up  →  down  →  up again
and reports schema the rollback left behind, data it lost, tables locked long
enough to block your app, table rewrites, disk and WAL cost, risky patterns,
queries of the running app that would break, and slow statements. The copy is
dropped at the end. Your source database is only read, never changed.

Usage:
  migration-rehearsal [options]            (options can also live in rehearsal.yml)
  migration-rehearsal cache list|clear --server <url>

Where to rehearse:
  --server <url>          Postgres (postgres://) or MySQL 8+ (mysql://) server for the
                          scratch database. The user must be allowed to CREATE
                          DATABASE. Default: $REHEARSAL_SERVER_URL.
                          Use a scratch or staging server, never production.
  --config <file>         Read options from this file. Default: rehearsal.yml,
                          rehearsal.yaml or rehearsal.json in the current directory.

Source of the data (pick one):
  --template <db>         Copy a database that is already on --server (fastest).
  --dump <file>           Restore a pg_dump file (plain SQL needs psql; custom or
                          directory format needs pg_restore).
  --from-url <url>        Copy this database: a replica or a masked copy.
  --sample <percent>      Copy only this share of each big table (with --template
                          or --from-url), and estimate times for the full data.
                          Rows that would break a foreign key are dropped.
  --sample-seed <n>       Pick a different sample. Default 1.
  --sample-min-rows <n>   Copy tables smaller than this whole. Default 10000.
  --mask                  Replace personal data (emails, names, phones, addresses,
                          IPs, birth dates, secrets) before any migration runs. With
                          --from-url or --sample, rows are masked before they leave
                          the source.
  --mask-column <c=how>   Mask a column, e.g. public.users.notes=redact (repeatable).
                          How: email, name, phone, address, hash, redact, null, ip,
                          date, or keep (leave a default-masked column alone).
  --mask-salt <text>      Changes every mask value. Default: a fixed salt.
  --cache                 Keep the prepared copy on --server as a database named
                          rehearsal_cache_<hash> and reuse it next time.
  --cache-refresh         Rebuild the cached copy.
  --cache-ttl <hours>     How long a cached copy is used. Default 24.

Migrations:
  --preset <tool>         Use ready-made commands for a migration tool:
${presetHelp()}
  --up <cmd>              Command that applies pending migrations.
  --down <cmd>            Command that rolls them back.
  --up-file <file>        SQL file(s) to run instead (repeat for several migrations,
  --down-file <file>      in order; give the down files in the same order).
  --each                  Rehearse one migration at a time, with --step-up and
                          --step-down (or the preset's), until nothing is pending.
  --step-up <cmd>         Command that applies the next migration only.
  --step-down <cmd>       Command that rolls back the latest migration only.
  --max-steps <n>         Stop after this many migrations. Default 50.
  --no-reapply            Skip running up again after down.
  Commands get the scratch database as DATABASE_URL, REHEARSAL_DATABASE_URL,
  JDBC_DATABASE_URL, FLYWAY_URL/USER/PASSWORD and PGHOST/PGPORT/PGUSER/
  PGPASSWORD/PGDATABASE (MySQL: MYSQL_HOST/MYSQL_TCP_PORT/MYSQL_PWD and
  DB_HOST/DB_PORT/DB_USERNAME/DB_PASSWORD/DB_DATABASE). In commands, {url}, {jdbc_url}, {host}, {port}, {user},
  {password}, {database}, {dir} and {steps} are filled in.
  --migrations-dir <dir>  Value for {dir}.
  --url-env <NAME>        Also put the URL in this variable (repeatable).
  --cwd <dir>             Run commands here (default: current directory).

Checks:
  --data <mode>           checksum (default): count and fingerprint every row.
                          count: row counts only. off: schema only.
  --max-lock <ms>         Fail if a table is locked against reads or writes longer
                          than this. Default 5000.
  --max-statement <ms>    Fail if one statement runs longer. Default off.
  --max-wal <size>        Fail if a step writes more WAL than this, e.g. 2GB.
  --max-disk-growth <size> Fail if a step needs more extra disk than this at its peak.
  --check-queries <file>  Queries your currently deployed app runs (separated by ;).
                          Fails if any breaks after up or after rolling back, and
                          warns when one's plan gets much more expensive.
  --check-mode <m>        explain (default): plan the queries only. run: also run
                          them (inside a transaction that is rolled back).
  --plan-factor <x>       Warn when a plan's cost grows more than this. Default 2.
  --traffic               Simulate app traffic during each step: reads and writes on
                          the biggest tables, each with a timeout. Fails if any time out.
  --traffic-workers <n>   Parallel connections. Default 4.
  --traffic-timeout <ms>  Per-query timeout, like your app's. Default 2000.
  --traffic-tables <t>    Tables to hit instead of the 20 biggest (repeatable).
  --traffic-write-ratio <r> Share of writes. Default 0.2.
  --no-hints              Don't report risky patterns (index builds that block
                          writes, rewrites, validated constraints, renames...).
  --hint-min-rows <n>     Only hint about tables with at least this many rows.
                          Default 10000.
  --ignore-table <t>      Skip this table, as "name" or "schema.name" (repeatable).
                          Migration-history tables of common tools are skipped.
  --poll <ms>             How often locks are sampled. Default 50.
  --timeout <ms>          Stop a command that runs longer. Default 3600000 (1 hour).

Output:
  --format <f>            text (default), json or markdown.
  --json <file>           Also write the JSON report here.
  --markdown <file>       Also write the Markdown report here (for PR comments).
  --sarif <file>          Also write SARIF, for GitHub code scanning.
  --fail-on <level>       error (default) or warning.
  --keep                  Keep the scratch database to inspect it.
  --verbose               Show command output while it runs.
  -h, --help              Show this help.
  -v, --version           Show the version.

Exit codes: 0 passed, 1 problems found, 2 could not run.
`;
const OPTIONS = {
    config: { type: 'string' },
    server: { type: 'string' },
    template: { type: 'string' },
    dump: { type: 'string' },
    'from-url': { type: 'string' },
    sample: { type: 'string' },
    'sample-seed': { type: 'string' },
    'sample-min-rows': { type: 'string' },
    mask: { type: 'boolean' },
    'mask-column': { type: 'string', multiple: true },
    'mask-salt': { type: 'string' },
    cache: { type: 'boolean' },
    'cache-refresh': { type: 'boolean' },
    'cache-ttl': { type: 'string' },
    preset: { type: 'string' },
    up: { type: 'string' },
    'up-file': { type: 'string', multiple: true },
    down: { type: 'string' },
    'down-file': { type: 'string', multiple: true },
    each: { type: 'boolean' },
    'step-up': { type: 'string' },
    'step-down': { type: 'string' },
    'max-steps': { type: 'string' },
    'migrations-dir': { type: 'string' },
    'url-env': { type: 'string', multiple: true },
    cwd: { type: 'string' },
    'no-reapply': { type: 'boolean' },
    data: { type: 'string' },
    'max-lock': { type: 'string' },
    'max-statement': { type: 'string' },
    'max-wal': { type: 'string' },
    'max-disk-growth': { type: 'string' },
    'check-queries': { type: 'string' },
    'check-mode': { type: 'string' },
    'plan-factor': { type: 'string' },
    traffic: { type: 'boolean' },
    'traffic-workers': { type: 'string' },
    'traffic-timeout': { type: 'string' },
    'traffic-tables': { type: 'string', multiple: true },
    'traffic-write-ratio': { type: 'string' },
    'no-hints': { type: 'boolean' },
    'hint-min-rows': { type: 'string' },
    'ignore-table': { type: 'string', multiple: true },
    poll: { type: 'string' },
    timeout: { type: 'string' },
    format: { type: 'string' },
    json: { type: 'string' },
    markdown: { type: 'string' },
    sarif: { type: 'string' },
    'fail-on': { type: 'string' },
    keep: { type: 'boolean' },
    verbose: { type: 'boolean' },
    help: { type: 'boolean', short: 'h' },
    version: { type: 'boolean', short: 'v' },
};
const MASK_STRATEGIES = ['email', 'name', 'phone', 'address', 'hash', 'redact', 'null', 'ip', 'date', 'keep'];
function num(value, name, fallback, { min = 0, integer = false } = {}) {
    if (value === undefined)
        return fallback;
    const n = Number(value);
    if (!Number.isFinite(n) || n < min || (integer && !Number.isInteger(n)))
        throw new UsageError(`--${name} must be ${integer ? 'a whole number' : 'a number'} ≥ ${min}, got "${value}"`);
    return n;
}
function bytes(value, name) {
    if (value === undefined)
        return 0;
    try {
        return parseBytes(value);
    }
    catch (e) {
        throw new UsageError(`--${name}: ${e.message}`);
    }
}
export function parse(argv) {
    // First pass: just find --config / --cwd, so the config file can supply defaults.
    const first = parseArgs({ args: argv, options: OPTIONS, allowPositionals: true, strict: false });
    if (first.values.help)
        return 'help';
    if (first.values.version)
        return 'version';
    const cwd = resolve(typeof first.values.cwd === 'string' ? first.values.cwd : '.');
    const configPath = typeof first.values.config === 'string' ? resolve(first.values.config) : findConfig(cwd);
    let config;
    if (configPath) {
        try {
            config = loadConfig(configPath, new Set(Object.keys(OPTIONS)));
        }
        catch (e) {
            throw new UsageError(e.message);
        }
    }
    const { values, positionals } = parseArgs({ args: [...(config?.argv ?? []), ...argv], options: OPTIONS, allowPositionals: true });
    if (positionals.length && positionals[0] !== 'run')
        throw new UsageError(`Unknown argument "${positionals[0]}"`);
    const serverUrl = values.server ?? process.env.REHEARSAL_SERVER_URL;
    if (!serverUrl)
        throw new UsageError('Give the scratch Postgres server with --server or REHEARSAL_SERVER_URL');
    try {
        const u = new URL(serverUrl);
        if (!/^(postgres(ql)?|mysql):$/.test(u.protocol))
            throw new Error();
    }
    catch {
        throw new UsageError('--server must be a URL like postgres://user:password@host:5432/postgres or mysql://user:password@host:3306/mysql');
    }
    const isMysql = /^mysql:/i.test(serverUrl);
    const sources = [];
    if (values.template)
        sources.push({ kind: 'template', database: values.template });
    if (values.dump)
        sources.push({ kind: 'dump', file: resolve(cwd, values.dump) });
    if (values['from-url'])
        sources.push({ kind: 'url', url: values['from-url'] });
    if (sources.length !== 1)
        throw new UsageError('Give exactly one source: --template, --dump or --from-url');
    // Migrations: explicit options win over the preset.
    let preset = undefined;
    if (values.preset) {
        preset = PRESETS[values.preset];
        if (!preset)
            throw new UsageError(`Unknown --preset "${values.preset}". Known: ${Object.keys(PRESETS).join(', ')}`);
    }
    const upFiles = values['up-file'] ?? [];
    const downFiles = values['down-file'] ?? [];
    for (const [flag, files] of [['--up-file', upFiles], ['--down-file', downFiles]]) {
        for (const f of files)
            if (!existsSync(resolve(cwd, f)))
                throw new UsageError(`${flag} ${f}: file not found (looked in ${cwd})`);
    }
    if (values.up && upFiles.length)
        throw new UsageError('Give --up or --up-file, not both');
    if (values.down && downFiles.length)
        throw new UsageError('Give --down or --down-file, not both');
    const stepUp = values['step-up'] ?? (values.each || (preset?.each && !values.up && !upFiles.length) ? preset?.stepUp : undefined);
    const stepDown = values['step-down'] ?? (stepUp ? preset?.stepDown : undefined);
    const cmd = (c) => ({ kind: 'command', command: c });
    let steps = null;
    let iterate;
    if (stepUp) {
        if (values.up || upFiles.length)
            throw new UsageError('--each / --step-up rehearse migrations one at a time; leave out --up and --up-file');
        iterate = { up: cmd(stepUp), down: stepDown ? cmd(stepDown) : undefined, max: num(values['max-steps'], 'max-steps', 50, { min: 1, integer: true }) };
    }
    else if (values.each) {
        throw new UsageError('--each needs --step-up (or a --preset that has one-at-a-time commands)');
    }
    else if (upFiles.length > 1) {
        if (downFiles.length && downFiles.length !== upFiles.length)
            throw new UsageError(`Got ${upFiles.length} --up-file but ${downFiles.length} --down-file; give one down file per up file, in the same order`);
        steps = upFiles.map((f, i) => ({ name: stepNameFromFile(f), up: { kind: 'sql', file: f }, down: downFiles[i] ? { kind: 'sql', file: downFiles[i] } : undefined }));
    }
    else {
        const up = values.up ? cmd(values.up) : upFiles[0] ? { kind: 'sql', file: upFiles[0] } : preset?.up ? cmd(preset.up) : undefined;
        if (!up)
            throw new UsageError('Give the migration to rehearse with --up, --up-file, --step-up or --preset');
        if (downFiles.length > 1)
            throw new UsageError('Several --down-file need the same number of --up-file');
        const down = values.down ? cmd(values.down) : downFiles[0] ? { kind: 'sql', file: downFiles[0] } : !values.up && !upFiles.length && preset?.down ? cmd(preset.down) : undefined;
        steps = [{ name: up.kind === 'sql' ? stepNameFromFile(up.file) : 'all pending migrations', up, down }];
    }
    const data = (values.data ?? 'checksum');
    if (!['checksum', 'count', 'off'].includes(data))
        throw new UsageError('--data must be checksum, count or off');
    const format = (values.format ?? 'text');
    if (!['text', 'json', 'markdown'].includes(format))
        throw new UsageError('--format must be text, json or markdown');
    const failOn = (values['fail-on'] ?? 'error');
    if (!['error', 'warning'].includes(failOn))
        throw new UsageError('--fail-on must be error or warning');
    const checkMode = (values['check-mode'] ?? 'explain');
    if (!['explain', 'run'].includes(checkMode))
        throw new UsageError('--check-mode must be explain or run');
    const pollMs = num(values.poll, 'poll', 50, { min: 10 });
    let checkQueries = [];
    let checkQueriesFile;
    if (values['check-queries']) {
        const file = resolve(cwd, values['check-queries']);
        try {
            checkQueries = parseCheckQueries(readFileSync(file, 'utf8'));
        }
        catch (e) {
            throw new UsageError(`--check-queries: ${e.message}`);
        }
        if (!checkQueries.length)
            throw new UsageError(`--check-queries: no queries found in ${values['check-queries']}`);
        checkQueriesFile = relative(cwd, file).replace(/\\/g, '/');
    }
    let sample;
    if (values.sample !== undefined) {
        const pct = num(values.sample.replace(/%$/, ''), 'sample', 0, { min: 0.0001 });
        if (pct > 100)
            throw new UsageError('--sample must be a percentage between 0 and 100');
        if (sources[0].kind === 'dump')
            throw new UsageError('--sample works with --template or --from-url, not --dump');
        sample = { percent: pct, seed: num(values['sample-seed'], 'sample-seed', 1, { integer: true }), fullCopyBelowRows: num(values['sample-min-rows'], 'sample-min-rows', 10_000, { integer: true }) };
    }
    let mask;
    const maskColumns = { ...(config?.mask?.columns ?? {}) };
    for (const spec of values['mask-column'] ?? []) {
        const eq = spec.lastIndexOf('=');
        if (eq < 1)
            throw new UsageError(`--mask-column must look like schema.table.column=strategy, got "${spec}"`);
        maskColumns[spec.slice(0, eq)] = spec.slice(eq + 1);
    }
    for (const [col, how] of Object.entries(maskColumns)) {
        if (!MASK_STRATEGIES.includes(how))
            throw new UsageError(`Unknown mask strategy "${how}" for ${col}. Use one of: ${MASK_STRATEGIES.join(', ')}`);
    }
    if (values.mask || config?.mask || Object.keys(maskColumns).length) {
        mask = {
            defaults: values.mask ? true : config?.mask?.defaults ?? true,
            columns: maskColumns,
            salt: values['mask-salt'] ?? config?.mask?.salt ?? 'migration-rehearsal',
        };
    }
    const options = {
        serverUrl,
        source: sources[0],
        steps,
        iterate,
        reapply: !values['no-reapply'],
        data,
        ignoreTables: values['ignore-table'] ?? [],
        maxLockMs: num(values['max-lock'], 'max-lock', 5000),
        maxStatementMs: num(values['max-statement'], 'max-statement', 0),
        maxWalBytes: bytes(values['max-wal'], 'max-wal'),
        maxDiskGrowthBytes: bytes(values['max-disk-growth'], 'max-disk-growth'),
        pollMs,
        timeoutMs: num(values.timeout, 'timeout', 3_600_000),
        keep: !!values.keep,
        cwd,
        urlEnv: values['url-env'] ?? [],
        verbose: !!values.verbose,
        migrationsDir: values['migrations-dir'] ?? preset?.dir ?? 'migrations',
        hints: !values['no-hints'],
        hintMinRows: num(values['hint-min-rows'], 'hint-min-rows', 10_000, { integer: true }),
        checkQueries,
        checkQueriesFile,
        checkMode,
        planFactor: num(values['plan-factor'], 'plan-factor', 2, { min: 1 }),
        traffic: values.traffic
            ? {
                workers: num(values['traffic-workers'], 'traffic-workers', 4, { min: 1, integer: true }),
                timeoutMs: num(values['traffic-timeout'], 'traffic-timeout', 2000, { min: 1 }),
                tables: values['traffic-tables'] ?? [],
                writeRatio: Math.min(1, num(values['traffic-write-ratio'], 'traffic-write-ratio', 0.2)),
                pauseMs: 10,
            }
            : undefined,
        sample,
        mask,
        cache: values.cache ? { refresh: !!values['cache-refresh'], ttlMs: num(values['cache-ttl'], 'cache-ttl', 24) * 3_600_000 } : undefined,
    };
    if (isMysql) {
        const pgOnly = [
            ['--sample', values.sample],
            ['--mask', options.mask],
            ['--cache', values.cache],
            ['--traffic', values.traffic],
            ['--check-queries', values['check-queries']],
            ['--max-wal', values['max-wal']],
        ];
        const used = pgOnly.filter(([, v]) => v !== undefined && v !== false).map(([k]) => k);
        if (used.length)
            throw new UsageError(`${used.join(', ')} ${used.length === 1 ? 'is' : 'are'} Postgres-only for now; MySQL supports the rollback, data, lock and statement checks`);
        if (options.source.kind === 'url' && !/^mysql:/i.test(options.source.url))
            throw new UsageError('With a MySQL --server, --from-url must be a mysql:// URL too');
    }
    else if (options.source.kind === 'url' && /^mysql:/i.test(options.source.url)) {
        throw new UsageError('--from-url is a MySQL URL, so --server must be a MySQL server too');
    }
    return { options, format, json: values.json, markdown: values.markdown, sarif: values.sarif, failOn, configFile: configPath };
}
