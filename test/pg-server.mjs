// Starts a throwaway Postgres for the tests, using the binaries from the embedded-postgres
// packages. Set TEST_DATABASE_URL to use a server you already run instead.
import { spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import pg from 'pg';

const PLATFORM = { win32: 'windows', linux: 'linux', darwin: 'darwin' }[process.platform];

async function binaries() {
  const pkg = `@embedded-postgres/${PLATFORM}-${process.arch}`;
  const mod = await import(pkg);
  let bin = dirname(mod.initdb);
  // Windows can't start programs whose path is over 260 characters. Copy them somewhere short once.
  if (process.platform === 'win32' && mod.initdb.length > 200) {
    const short = join(tmpdir(), `mr-pgbin-${process.arch}`);
    if (!existsSync(join(short, 'bin', 'initdb.exe'))) cpSync(dirname(bin), short, { recursive: true });
    bin = join(short, 'bin');
  }
  const exe = (name) => join(bin, process.platform === 'win32' ? `${name}.exe` : name);
  return { initdb: exe('initdb'), pgCtl: exe('pg_ctl') };
}

function freePort() {
  return new Promise((resolve, reject) => {
    const s = createServer();
    s.once('error', reject);
    s.listen(0, '127.0.0.1', () => {
      const { port } = s.address();
      s.close(() => resolve(port));
    });
  });
}

function check(result, what) {
  if (result.error) throw new Error(`${what}: ${result.error.message}`);
  if (result.status !== 0) throw new Error(`${what} failed (${result.status}):\n${result.stdout}\n${result.stderr}`);
}

/** @returns {Promise<{ url: string, stop: () => Promise<void> }>} */
export async function startPostgres() {
  if (process.env.TEST_DATABASE_URL) return { url: process.env.TEST_DATABASE_URL, stop: async () => {} };
  const { initdb, pgCtl } = await binaries();
  const dir = mkdtempSync(join(tmpdir(), 'mr-pg-'));
  const data = join(dir, 'data');
  const port = await freePort();
  check(spawnSync(initdb, ['-D', data, '-U', 'postgres', '--auth=trust', '-E', 'UTF8', '--no-locale'], { encoding: 'utf8' }), 'initdb');
  const opts = `-p ${port} -c listen_addresses=127.0.0.1 -c unix_socket_directories= -c fsync=off -c synchronous_commit=off -c full_page_writes=off`;
  // stdio must be ignored: the server inherits pg_ctl's handles, and piped handles would
  // keep spawnSync waiting for the server to exit.
  const log = join(dir, 'log.txt');
  const started = spawnSync(pgCtl, ['start', '-D', data, '-w', '-t', '60', '-l', log, '-o', opts], { stdio: 'ignore' });
  if (started.error || started.status !== 0) {
    const text = existsSync(log) ? readFileSync(log, 'utf8') : '(no log)';
    throw new Error(`pg_ctl start failed (${started.error?.message ?? started.status}):\n${text}`);
  }
  const url = `postgres://postgres@127.0.0.1:${port}/postgres`;
  const c = new pg.Client({ connectionString: url });
  await c.connect();
  await c.end();
  return {
    url,
    stop: async () => {
      spawnSync(pgCtl, ['stop', '-D', data, '-m', 'immediate', '-w'], { stdio: 'ignore' });
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    },
  };
}
