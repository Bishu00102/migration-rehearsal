#!/usr/bin/env node
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, relative, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { HELP, parse } from './args.js';
import { rehearse } from './rehearse.js';
import { toJson, toMarkdown, toSarif, toText } from './report.js';
import { VERSION } from './version.js';
function write(file, content) {
    mkdirSync(dirname(resolve(file)), { recursive: true });
    writeFileSync(file, content);
}
async function cacheCommand(args) {
    const usage = 'Usage: migration-rehearsal cache list|clear --server <url>\n';
    let values;
    let positionals;
    try {
        ({ values, positionals } = parseArgs({ args, options: { server: { type: 'string' } }, allowPositionals: true }));
    }
    catch (err) {
        process.stderr.write(`migration-rehearsal cache: ${err.message}\n${usage}`);
        return 2;
    }
    const action = positionals[0];
    if (action !== 'list' && action !== 'clear') {
        process.stderr.write(usage);
        return 2;
    }
    const server = values.server ?? process.env.REHEARSAL_SERVER_URL;
    if (!server) {
        process.stderr.write(`migration-rehearsal cache: give --server or REHEARSAL_SERVER_URL\n${usage}`);
        return 2;
    }
    const { listCaches, clearCaches } = await import('./cache.js');
    const { redact } = await import('./db.js');
    try {
        if (action === 'list') {
            const rows = await listCaches(server);
            if (!rows.length)
                process.stdout.write('No cached copies.\n');
            for (const r of rows)
                process.stdout.write(`${r.name}  ${r.size}  built ${r.created}  ${r.label}\n`);
        }
        else {
            const n = await clearCaches(server);
            process.stdout.write(`Dropped ${n} cached cop${n === 1 ? 'y' : 'ies'}.\n`);
        }
        return 0;
    }
    catch (err) {
        process.stderr.write(`migration-rehearsal cache: could not ${action} cached copies on ${redact(server)}: ${err.message}\n`);
        return 2;
    }
}
async function main() {
    const argv = process.argv.slice(2);
    if (argv[0] === 'cache')
        return cacheCommand(argv.slice(1));
    let parsed;
    try {
        parsed = parse(argv);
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
    const { options, format, json, markdown, sarif, failOn, configFile } = parsed;
    // Ctrl-C reaches the migration command too; let it fail, then clean up the scratch database.
    let interrupted = false;
    process.on('SIGINT', () => {
        if (interrupted)
            process.exit(130);
        interrupted = true;
        process.stderr.write('\nStopping; dropping the scratch database. Press Ctrl-C again to quit now.\n');
    });
    const log = (msg) => process.stderr.write(`· ${msg}\n`);
    if (configFile)
        log(`Using ${relative(options.cwd, configFile) || configFile}`);
    const report = await rehearse(options, log);
    const rendered = format === 'json' ? toJson(report) : format === 'markdown' ? toMarkdown(report) : toText(report);
    process.stdout.write((format === 'text' ? '\n' : '') + rendered);
    if (json)
        write(json, toJson(report));
    if (markdown)
        write(markdown, toMarkdown(report));
    if (sarif)
        write(sarif, toSarif(report, configFile ? relative(options.cwd, configFile).replace(/\\/g, '/') : undefined));
    if (report.findings.some((f) => f.id === 'SETUP_FAILED'))
        return 2;
    const failing = report.findings.some((f) => f.severity === 'error' || (failOn === 'warning' && f.severity === 'warning'));
    return failing ? 1 : 0;
}
main().then((code) => process.exit(code), (err) => {
    process.stderr.write(`migration-rehearsal: ${err.stack ?? err}\n`);
    process.exit(2);
});
