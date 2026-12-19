// Creating, filling and dropping the throwaway database.
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, openSync, readSync, closeSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import pg from 'pg';
import type { Source } from './types.js';

export const quoteIdent = (name: string) => `"${name.replace(/"/g, '""')}"`;

/** Same server and credentials, different database. */
export function withDatabase(url: string, database: string): string {
  const u = new URL(url);
  u.pathname = '/' + encodeURIComponent(database);
  return u.toString();
}

export function databaseOf(url: string): string {
  return decodeURIComponent(new URL(url).pathname.replace(/^\//, '')) || 'postgres';
}

/** Hide the password before a URL is printed or stored in a report. */
export function redact(url: string): string {
  try {
    const u = new URL(url);
    if (u.password) u.password = '***';
    return u.toString();
  } catch {
    return '(unparseable URL)';
  }
}

export function scratchName(): string {
  const stamp = new Date().toISOString().replace(/\D/g, '').slice(0, 14);
  return `rehearsal_${stamp}_${randomBytes(3).toString('hex')}`;
}

async function withClient<T>(url: string, fn: (c: pg.Client) => Promise<T>): Promise<T> {
  const client = new pg.Client({ connectionString: url, application_name: 'migration-rehearsal' });
  await client.connect();
  try {
    return await fn(client);
  } finally {
    await client.end().catch(() => {});
  }
}

/**
 * The admin connection must not sit in the template database: Postgres refuses to copy a
 * database that has other sessions in it.
 */
export function adminUrl(serverUrl: string, source: Source): string {
  if (source.kind === 'template' && databaseOf(serverUrl) === source.database) {
    return withDatabase(serverUrl, 'postgres');
  }
  return serverUrl;
}

export interface RunResult {
  code: number | null;
  output: string;
}

const MAX_OUTPUT = 64 * 1024;

export function run(
  file: string,
  args: string[],
  opts: { env?: NodeJS.ProcessEnv; cwd?: string; shell?: boolean; timeoutMs?: number; echo?: boolean } = {},
): Promise<RunResult> {
  return new Promise((resolve) => {
    let output = '';
    const keep = (chunk: Buffer) => {
      const text = chunk.toString('utf8');
      if (opts.echo) process.stderr.write(text);
      output = (output + text).slice(-MAX_OUTPUT);
    };
    const child = spawn(file, args, {
      env: opts.env ?? process.env,
      cwd: opts.cwd,
      shell: opts.shell ?? false,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    let timer: NodeJS.Timeout | undefined;
    if (opts.timeoutMs) {
      timer = setTimeout(() => {
        output += `\n[migration-rehearsal] timed out after ${opts.timeoutMs} ms; stopping the process\n`;
        child.kill('SIGKILL');
      }, opts.timeoutMs);
    }
    child.stdout.on('data', keep);
    child.stderr.on('data', keep);
    child.on('error', (err) => {
      if (timer) clearTimeout(timer);
      resolve({ code: null, output: output + String(err.message) });
    });
    child.on('close', (code) => {
      if (timer) clearTimeout(timer);
      resolve({ code, output });
    });
  });
}

function isCustomFormatDump(file: string): boolean {
  if (statSync(file).isDirectory()) return true; // pg_dump --format=directory
  const fd = openSync(file, 'r');
  try {
    const buf = Buffer.alloc(5);
    readSync(fd, buf, 0, 5, 0);
    return buf.toString('latin1') === 'PGDMP';
  } finally {
    closeSync(fd);
  }
}

export async function restoreDump(file: string, targetUrl: string, verbose: boolean, extra: string[] = []): Promise<void> {
  const custom = isCustomFormatDump(file);
  const result = custom
    ? await run('pg_restore', ['--no-owner', '--no-acl', '--exit-on-error', ...extra, '--dbname', targetUrl, file], { echo: verbose })
    : await run('psql', ['-X', '-q', '-v', 'ON_ERROR_STOP=1', '--dbname', targetUrl, '-f', file], { echo: verbose });
  if (result.code !== 0) {
    const tool = custom ? 'pg_restore' : 'psql';
    let hint = '';
    if (result.code === null && /ENOENT/.test(result.output)) hint = ` (is ${tool} installed and on PATH?)`;
    else if (/unrecognized configuration parameter/.test(result.output)) {
      hint = ' (the dump was probably made by a newer pg_dump than this server; use a server at least as new as the pg_dump that made it)';
    }
    throw new Error(`Restoring ${file} with ${tool} failed${hint}:\n${result.output.trim().slice(-4000)}`);
  }
}

export async function dumpFrom(url: string, verbose: boolean, extra: string[] = []): Promise<{ file: string; cleanup: () => void }> {
  const dir = mkdtempSync(join(tmpdir(), 'migration-rehearsal-'));
  const file = join(dir, 'source.dump');
  const result = await run('pg_dump', ['--format=custom', '--no-owner', '--no-acl', ...extra, '--file', file, '--dbname', url], { echo: verbose });
  const cleanup = () => rmSync(dir, { recursive: true, force: true });
  if (result.code !== 0) {
    cleanup();
    const hint = result.code === null && /ENOENT/.test(result.output) ? ' (is pg_dump installed and on PATH?)' : '';
    throw new Error(`pg_dump of ${redact(url)} failed${hint}:\n${result.output.trim().slice(-4000)}`);
  }
  return { file, cleanup };
}

/** Create the scratch database from the source. Returns its connection URL. */
export async function createScratch(serverUrl: string, source: Source, name: string, verbose: boolean): Promise<string> {
  const admin = adminUrl(serverUrl, source);
  const scratchUrl = withDatabase(serverUrl, name);
  if (source.kind === 'template') {
    await withClient(admin, async (c) => {
      try {
        await c.query(`CREATE DATABASE ${quoteIdent(name)} TEMPLATE ${quoteIdent(source.database)}`);
      } catch (err) {
        const msg = (err as Error).message;
        if (/being accessed by other users/.test(msg)) {
          throw new Error(
            `Postgres can't copy "${source.database}" while other sessions are connected to it. ` +
              'Close them, or use --dump / --from-url instead.',
          );
        }
        throw err;
      }
    });
    return scratchUrl;
  }
  await withClient(admin, (c) => c.query(`CREATE DATABASE ${quoteIdent(name)} TEMPLATE template0`));
  if (source.kind === 'dump') {
    await restoreDump(source.file, scratchUrl, verbose);
  } else {
    const dump = await dumpFrom(source.url, verbose);
    try {
      await restoreDump(dump.file, scratchUrl, verbose);
    } finally {
      dump.cleanup();
    }
  }
  return scratchUrl;
}

export async function dropScratch(serverUrl: string, name: string): Promise<void> {
  const admin = databaseOf(serverUrl) === name ? withDatabase(serverUrl, 'postgres') : serverUrl;
  await withClient(admin, async (c) => {
    try {
      await c.query(`DROP DATABASE IF EXISTS ${quoteIdent(name)} WITH (FORCE)`);
    } catch {
      // Postgres before 13 has no WITH (FORCE).
      await c.query('SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()', [name]);
      await c.query(`DROP DATABASE IF EXISTS ${quoteIdent(name)}`);
    }
  });
}

export { withClient };
