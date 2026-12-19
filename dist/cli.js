#!/usr/bin/env node
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { rehearse } from './rehearse.js';
import { toJson, toMarkdown, toText } from './report.js';
import { VERSION } from './version.js';
const HELP = `migration-rehearsal ${VERSION}
Rehearse database migrations on a throwaway copy of real data.

It copies your data into a new scratch database, then runs:
  up  →  down  →  up again
and reports schema the rollback left behind, data it lost, tables locked
long enough to block your app, and slow statements. The copy is dropped
at the end. Your source database is only read, never changed.

Usage:
  migration-rehearsal --server <url> <source> --up <cmd> [--down <cmd>] [options]

Where to rehearse:
  --server <url>        Postgres server for the scratch database. The user must be
                        allowed to CREATE DATABASE. Default: $REHEARSAL_SERVER_URL.
                        Use a scratch or staging server, never production.

Source of the data (pick one):
  --template <db>       Copy a database that is already on --server (fastest).
  --dump <file>         Restore a pg_dump file (plain SQL needs psql; custom or
                        directory format needs pg_restore).
  --from-url <url>      pg_dump this database, then restore it. Point it at a
                        replica or a masked copy: it reads every table.

Migrations (each as a shell command or a SQL file):
  --up <cmd>            Command that applies pending migrations.
  --up-file <file>      ...or a SQL file to run instead.
  --down <cmd>          Command that rolls them back.
  --down-file <file>    ...or a SQL file to run instead.
  Commands get the scratch database as DATABASE_URL, REHEARSAL_DATABASE_URL and
  PGHOST/PGPORT/PGUSER/PGPASSWORD/PGDATABASE. "{url}" in a command is replaced
  with the URL too.
  --url-env <NAME>      Also put the URL in this variable (repeatable).
  --cwd <dir>           Run commands here (default: current directory).
  --no-reapply          Skip running "up" again after "down".

Checks:
  --data <mode>         checksum (default): count and fingerprint every row.
                        count: row counts only (faster on huge tables).
                        off: schema only.
  --max-lock <ms>       Fail if a table is locked against reads or writes for
                        longer than this. Default 5000.
  --max-statement <ms>  Fail if one statement runs longer than this. Default off.
  --ignore-table <t>    Skip this table, as "name" or "schema.name" (repeatable).
                        Migration-history tables of common tools are skipped
                        already.
  --poll <ms>           How often locks are sampled. Default 50.
  --timeout <ms>        Stop a command that runs longer. Default 3600000 (1 hour).

Output:
  --format <f>          text (default), json or markdown.
  --json <file>         Also write the JSON report here.
  --markdown <file>     Also write the Markdown report here (for PR comments).
  --fail-on <level>     error (default) or warning.
  --keep                Keep the scratch database to inspect it.
  --verbose             Show command output while it runs.
  -h, --help            Show this help.
  -v, --version         Show the version.

Exit codes: 0 passed, 1 problems found, 2 could not run.

Example:
  migration-rehearsal --server postgres://postgres:pw@localhost:5432/postgres \\
    --template prod_snapshot --up "npx knex migrate:latest" --down "npx knex migrate:rollback"
`;
class UsageError extends Error {
}
function num(value, name, fallback) {
    if (value === undefined)
        return fallback;
    const n = Number(value);
    if (!Number.isFinite(n) || n < 0)
        throw new UsageError(`--${name} must be a number of milliseconds, got "${value}"`);
    return n;
}
export function parse(argv) {
    const { values, positionals } = parseArgs({
        args: argv,
        allowPositionals: true,
        options: {
            server: { type: 'string' },
            template: { type: 'string' },
            dump: { type: 'string' },
            'from-url': { type: 'string' },
            up: { type: 'string' },
            'up-file': { type: 'string' },
            down: { type: 'string' },
            'down-file': { type: 'string' },
            'url-env': { type: 'string', multiple: true },
            cwd: { type: 'string' },
            'no-reapply': { type: 'boolean' },
            data: { type: 'string' },
            'max-lock': { type: 'string' },
            'max-statement': { type: 'string' },
            'ignore-table': { type: 'string', multiple: true },
            poll: { type: 'string' },
            timeout: { type: 'string' },
            format: { type: 'string' },
            json: { type: 'string' },
            markdown: { type: 'string' },
            'fail-on': { type: 'string' },
            keep: { type: 'boolean' },
            verbose: { type: 'boolean' },
            help: { type: 'boolean', short: 'h' },
            version: { type: 'boolean', short: 'v' },
        },
    });
    if (values.help)
        return 'help';
    if (values.version)
        return 'version';
    if (positionals.length && positionals[0] !== 'run')
        throw new UsageError(`Unknown argument "${positionals[0]}"`);
    const serverUrl = values.server ?? process.env.REHEARSAL_SERVER_URL;
    if (!serverUrl)
        throw new UsageError('Give the scratch Postgres server with --server or REHEARSAL_SERVER_URL');
    try {
        const u = new URL(serverUrl);
        if (!/^postgres(ql)?:$/.test(u.protocol))
            throw new Error();
    }
    catch {
        throw new UsageError('--server must be a URL like postgres://user:password@host:5432/postgres');
    }
    const sources = [];
    if (values.template)
        sources.push({ kind: 'template', database: values.template });
    if (values.dump)
        sources.push({ kind: 'dump', file: resolve(values.dump) });
    if (values['from-url'])
        sources.push({ kind: 'url', url: values['from-url'] });
    if (sources.length !== 1)
        throw new UsageError('Give exactly one source: --template, --dump or --from-url');
    const step = (cmd, file, name) => {
        if (cmd && file)
            throw new UsageError(`Give --${name} or --${name}-file, not both`);
        if (cmd)
            return { kind: 'command', command: cmd };
        if (file)
            return { kind: 'sql', file };
        return undefined;
    };
    const up = step(values.up, values['up-file'], 'up');
    if (!up)
        throw new UsageError('Give the migration to rehearse with --up or --up-file');
    const down = step(values.down, values['down-file'], 'down');
    const data = (values.data ?? 'checksum');
    if (!['checksum', 'count', 'off'].includes(data))
        throw new UsageError('--data must be checksum, count or off');
    const format = (values.format ?? 'text');
    if (!['text', 'json', 'markdown'].includes(format))
        throw new UsageError('--format must be text, json or markdown');
    const failOn = (values['fail-on'] ?? 'error');
    if (!['error', 'warning'].includes(failOn))
        throw new UsageError('--fail-on must be error or warning');
    const pollMs = num(values.poll, 'poll', 50);
    if (pollMs < 10)
        throw new UsageError('--poll must be at least 10 ms');
    return {
        options: {
            serverUrl,
            source: sources[0],
            up,
            down,
            reapply: !values['no-reapply'],
            data,
            ignoreTables: values['ignore-table'] ?? [],
            maxLockMs: num(values['max-lock'], 'max-lock', 5000),
            maxStatementMs: num(values['max-statement'], 'max-statement', 0),
            pollMs,
            timeoutMs: num(values.timeout, 'timeout', 3_600_000),
            keep: !!values.keep,
            cwd: resolve(values.cwd ?? '.'),
            urlEnv: values['url-env'] ?? [],
            verbose: !!values.verbose,
        },
        format,
        json: values.json,
        markdown: values.markdown,
        failOn,
    };
}
function write(file, content) {
    mkdirSync(dirname(resolve(file)), { recursive: true });
    writeFileSync(file, content);
}
async function main() {
    let parsed;
    try {
        parsed = parse(process.argv.slice(2));
    }
    catch (err) {
        process.stderr.write(`migration-rehearsal: ${err.message}\nRun with --help for usage.\n`);
        return 2;
    }
    if (parsed === 'help') {
        process.stdout.write(HELP);
        return 0;
    }
    if (parsed === 'version') {
        process.stdout.write(VERSION + '\n');
        return 0;
    }
    const { options, format, json, markdown, failOn } = parsed;
    // Ctrl-C reaches the migration command too; let it fail, then clean up the scratch database.
    let interrupted = false;
    process.on('SIGINT', () => {
        if (interrupted)
            process.exit(130);
        interrupted = true;
        process.stderr.write('\nStopping; dropping the scratch database. Press Ctrl-C again to quit now.\n');
    });
    const log = (msg) => process.stderr.write(`· ${msg}\n`);
    const report = await rehearse(options, log);
    const rendered = format === 'json' ? toJson(report) : format === 'markdown' ? toMarkdown(report) : toText(report);
    process.stdout.write((format === 'text' ? '\n' : '') + rendered);
    if (json)
        write(json, toJson(report));
    if (markdown)
        write(markdown, toMarkdown(report));
    if (report.findings.some((f) => f.id === 'SETUP_FAILED'))
        return 2;
    const failing = report.findings.some((f) => f.severity === 'error' || (failOn === 'warning' && f.severity === 'warning'));
    return failing ? 1 : 0;
}
main().then((code) => process.exit(code), (err) => {
    process.stderr.write(`migration-rehearsal: ${err.stack ?? err}\n`);
    process.exit(2);
});
