import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { diffData, diffSchema } from '../dist/diff.js';
import { mergeLocks } from '../dist/rehearse.js';
import { startPostgres } from './pg-server.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));
const fx = (name) => join(root, 'test', 'fixtures', name);
const cli = join(root, 'dist', 'cli.js');

let server;
let out;

function withDb(url, db) {
  const u = new URL(url);
  u.pathname = '/' + db;
  return u.toString();
}

async function sql(db, text, params) {
  const c = new pg.Client({ connectionString: withDb(server.url, db) });
  await c.connect();
  try {
    return (await c.query(text, params)).rows;
  } finally {
    await c.end();
  }
}

/** Runs the CLI (asynchronously, so a test can hold a connection open meanwhile). */
function rehearse(args) {
  const json = join(out, `report-${Math.random().toString(36).slice(2)}.json`);
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [cli, '--json', json, ...args], {
      env: { ...process.env, REHEARSAL_SERVER_URL: server.url },
      cwd: root,
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => (stdout += d));
    child.stderr.on('data', (d) => (stderr += d));
    child.on('close', (code) => {
      let report;
      try {
        report = JSON.parse(readFileSync(json, 'utf8'));
      } catch {
        report = undefined;
      }
      resolve({ code, stdout, stderr, report });
    });
  });
}

const ids = (r) => r.report.findings.map((f) => f.id);
const finding = (r, id) => r.report.findings.find((f) => f.id === id);

async function leftoverScratch() {
  return (await sql('postgres', "SELECT datname FROM pg_database WHERE datname LIKE 'rehearsal\\_%'")).map((r) => r.datname);
}

before(async () => {
  out = mkdtempSync(join(tmpdir(), 'mr-test-'));
  server = await startPostgres();
  await sql('postgres', 'DROP DATABASE IF EXISTS source');
  await sql('postgres', 'CREATE DATABASE source');
  await sql(
    'source',
    `CREATE TABLE users (id serial PRIMARY KEY, email text NOT NULL UNIQUE, name text);
     CREATE TABLE orders (id bigserial PRIMARY KEY, user_id int NOT NULL REFERENCES users, amount numeric(10,2), created_at timestamptz DEFAULT now());
     INSERT INTO users (email, name) SELECT 'user' || g || '@example.test', 'User ' || g FROM generate_series(1, 2000) g;
     INSERT INTO orders (user_id, amount) SELECT 1 + g % 2000, (g % 500) / 3.0 FROM generate_series(1, 6000) g;`,
  );
});

after(async () => {
  await server?.stop();
  rmSync(out, { recursive: true, force: true });
});

describe('rehearsing migrations', () => {
  test('a reversible migration passes all three steps', async () => {
    const r = await rehearse(['--template', 'source', '--up-file', fx('good-up.sql'), '--down-file', fx('good-down.sql')]);
    assert.equal(r.code, 0, r.stdout + r.stderr);
    assert.equal(r.report.verdict, 'pass');
    assert.deepEqual(r.report.phases.map((p) => [p.phase, p.ok]), [['up', true], ['down', true], ['reapply', true]]);
    assert.equal(r.report.tables, 2);
    assert.equal(r.report.rows, 8000);
    assert.deepEqual(r.report.findings.filter((f) => f.severity !== 'info'), []);
    assert.match(r.stdout, /PASS/);
  });

  test('a down migration that leaves an index behind is caught', async () => {
    const r = await rehearse(['--template', 'source', '--up-file', fx('leaky-up.sql'), '--down-file', fx('leaky-down.sql')]);
    assert.equal(r.code, 1);
    const f = finding(r, 'DOWN_SCHEMA_DRIFT');
    assert.ok(f, ids(r).join());
    assert.ok(f.details.some((d) => d.startsWith('+ index public.users_name_idx')), f.details.join('\n'));
  });

  test('a rollback that brings back a column but not its data is caught', async () => {
    const r = await rehearse(['--template', 'source', '--up-file', fx('lossy-up.sql'), '--down-file', fx('lossy-down.sql')]);
    assert.equal(r.code, 1);
    // The column comes back with the same definition, so only the data differs.
    assert.equal(finding(r, 'DOWN_SCHEMA_DRIFT'), undefined);
    const f = finding(r, 'DOWN_DATA_LOSS');
    assert.ok(f, ids(r).join());
    assert.ok(f.details.some((d) => d.includes('public.users: same 2000 rows, but their contents changed')), f.details.join('\n'));
  });

  test('a table locked longer than --max-lock fails the run', async () => {
    const r = await rehearse(['--template', 'source', '--up-file', fx('slow-up.sql'), '--max-lock', '400', '--data', 'count']);
    assert.equal(r.code, 1);
    const lock = r.report.locks.find((l) => l.table === 'public.orders' && l.mode === 'AccessExclusiveLock');
    assert.ok(lock, JSON.stringify(r.report.locks));
    assert.ok(lock.heldMs >= 800, `held ${lock.heldMs} ms`);
    assert.equal(lock.blocks, 'reads and writes');
    assert.ok(finding(r, 'LONG_LOCK'));
    assert.ok(finding(r, 'NO_DOWN'));
  });

  test('--max-statement flags slow statements', async () => {
    const r = await rehearse(['--template', 'source', '--up-file', fx('slow-up.sql'), '--max-statement', '500', '--max-lock', '60000']);
    assert.equal(r.code, 1);
    const f = finding(r, 'SLOW_STATEMENT');
    assert.ok(f, ids(r).join());
    assert.match(f.details.join(' '), /pg_sleep/);
  });

  test('a failing up migration is reported with its error', async () => {
    const r = await rehearse(['--template', 'source', '--up-file', fx('broken-up.sql'), '--down-file', fx('good-down.sql')]);
    assert.equal(r.code, 1);
    const f = finding(r, 'UP_FAILED');
    assert.ok(f);
    assert.match(f.details.join(' '), /no_such_table/);
    assert.equal(r.report.phases.length, 1);
  });

  test('shell commands get the scratch database in DATABASE_URL and PG variables', async () => {
    const up = `node test/fixtures/apply.mjs test/fixtures/good-up.sql`;
    const down = `node test/fixtures/apply.mjs test/fixtures/good-down.sql`;
    const r = await rehearse(['--template', 'source', '--up', up, '--down', down]);
    assert.equal(r.code, 0, r.stdout + r.stderr);
    assert.match(r.report.phases[0].output, /applied test\/fixtures\/good-up\.sql to rehearsal_/);
  });

  test('a command that migrates some other database is flagged', async () => {
    const r = await rehearse(['--template', 'source', '--up', 'node -e "0"']);
    assert.equal(r.code, 0);
    assert.ok(finding(r, 'UP_NO_CHANGE'));
    const strict = await rehearse(['--template', 'source', '--up', 'node -e "0"', '--fail-on', 'warning']);
    assert.equal(strict.code, 1);
  });

  test('a failing command reports its exit code and output', async () => {
    const r = await rehearse(['--template', 'source', '--up', 'node -e "console.error(\'migration exploded\'); process.exit(3)"']);
    assert.equal(r.code, 1);
    const f = finding(r, 'UP_FAILED');
    assert.match(f.title, /exit code 3/);
    assert.match(f.details.join(' '), /migration exploded/);
  });

  test('the source database is never changed and scratch databases are dropped', async () => {
    const cols = await sql('source', "SELECT column_name FROM information_schema.columns WHERE table_name = 'users' ORDER BY 1");
    assert.deepEqual(cols.map((c) => c.column_name), ['email', 'id', 'name']);
    const names = await sql('source', "SELECT count(*)::int AS n FROM users WHERE name IS NOT NULL");
    assert.equal(names[0].n, 2000);
    assert.deepEqual(await leftoverScratch(), []);
  });

  test('--keep leaves the scratch database for inspection', async () => {
    const r = await rehearse(['--template', 'source', '--up-file', fx('good-up.sql'), '--keep']);
    assert.equal(r.code, 0);
    assert.equal(r.report.kept, true);
    assert.deepEqual(await leftoverScratch(), [r.report.scratchDatabase]);
    await sql('postgres', `DROP DATABASE "${r.report.scratchDatabase}"`);
  });

  test('copying a template that has open connections gives a clear error', async () => {
    const holder = new pg.Client({ connectionString: withDb(server.url, 'source') });
    await holder.connect();
    try {
      const r = await rehearse(['--template', 'source', '--up-file', fx('good-up.sql')]);
      assert.equal(r.code, 2);
      assert.match(finding(r, 'SETUP_FAILED').details.join(' '), /other sessions are connected/);
    } finally {
      await holder.end();
    }
  });

  test('markdown output summarises the result', async () => {
    const r = await rehearse(['--template', 'source', '--up-file', fx('leaky-up.sql'), '--down-file', fx('leaky-down.sql'), '--format', 'markdown']);
    assert.match(r.stdout, /^### Migration rehearsal: ❌ FAIL/m);
    assert.match(r.stdout, /did not restore the original schema/);
    assert.match(r.stdout, /\| up \| ✅ \|/);
  });

  test('restores a plain SQL dump as the source', async (t) => {
    // pg_dump refuses to dump a server newer than itself.
    const major = (cmd) => Number((spawnSync(cmd, ['--version'], { encoding: 'utf8' }).stdout ?? '').match(/(\d+)\./)?.[1] ?? 0);
    const serverMajor = Math.floor(Number((await sql('postgres', 'SHOW server_version_num'))[0].server_version_num) / 10000);
    if (!major('psql') || major('pg_dump') < serverMajor) {
      t.skip(`needs psql and pg_dump ${serverMajor}+ on PATH`);
      return;
    }
    const dump = join(out, 'source.sql');
    const d = spawnSync('pg_dump', ['--no-owner', '--no-acl', '-f', dump, withDb(server.url, 'source')], { encoding: 'utf8' });
    assert.equal(d.status, 0, d.stderr);
    const r = await rehearse(['--dump', dump, '--up-file', fx('good-up.sql'), '--down-file', fx('good-down.sql')]);
    assert.equal(r.code, 0, r.stdout + r.stderr);
    assert.equal(r.report.rows, 8000);
  });
});

describe('command line', () => {
  test('missing options are usage errors with exit code 2', () => {
    const run = (args, env = {}) => spawnSync(process.execPath, [cli, ...args], { encoding: 'utf8', env: { ...process.env, REHEARSAL_SERVER_URL: '', ...env } });
    assert.equal(run(['--up', 'x', '--template', 't']).status, 2);
    const noSource = run(['--server', 'postgres://localhost/postgres', '--up', 'x']);
    assert.equal(noSource.status, 2);
    assert.match(noSource.stderr, /exactly one source/);
    assert.match(run(['--server', 'postgres://localhost/postgres', '--template', 't']).stderr, /--up or --up-file/);
    assert.match(run(['--server', 'mysql://localhost/db', '--template', 't', '--up', 'x']).stderr, /postgres:\/\//);
    assert.match(run(['--help']).stdout, /up {2}→ {2}down {2}→ {2}up again/);
  });
});

describe('lock merging', () => {
  test('keeps the strongest lock per step and table, and weaker ones only if held longer', () => {
    const l = (phase, table, mode, heldMs) => ({ phase, table, mode, heldMs, blocks: 'writes', query: '' });
    const merged = mergeLocks([
      l('up', 'p.t', 'AccessExclusiveLock', 300),
      l('up', 'p.t', 'ShareLock', 120),
      l('up', 'p.t', 'ShareLock', 0),
      l('up', 'p.u', 'AccessExclusiveLock', 10),
      l('up', 'p.u', 'ShareLock', 900),
      l('down', 'p.t', 'ShareLock', 50),
    ]);
    const keys = merged.map((m) => `${m.phase} ${m.table} ${m.mode} ${m.heldMs}`).sort();
    assert.deepEqual(keys, ['down p.t ShareLock 50', 'up p.t AccessExclusiveLock 300', 'up p.u AccessExclusiveLock 10', 'up p.u ShareLock 900']);
  });
});

describe('diffing', () => {
  test('schema diff reports added, removed and changed objects', () => {
    const d = diffSchema(
      { 'column a.t.x': { def: 'int' }, 'index a.i': { def: 'CREATE INDEX i' } },
      { 'column a.t.x': { def: 'bigint' }, 'column a.t.y': { def: 'text' } },
    );
    assert.deepEqual(d.added, [{ key: 'column a.t.y', def: 'text' }]);
    assert.deepEqual(d.removed, [{ key: 'index a.i', def: 'CREATE INDEX i' }]);
    assert.deepEqual(d.changed, [{ key: 'column a.t.x', before: 'int', after: 'bigint' }]);
  });

  test('data diff compares counts, and checksums only when asked', () => {
    const a = { schema: {}, data: { 'p.t': { rows: 2, checksum: '1:2' }, 'p.u': { rows: 1, checksum: '3:4' } } };
    const b = { schema: {}, data: { 'p.t': { rows: 2, checksum: '9:9' }, 'p.u': { rows: 0, checksum: '0:0' } } };
    assert.deepEqual(diffData(a, b).map((d) => d.table), ['p.t', 'p.u']);
    assert.deepEqual(diffData(a, b, false).map((d) => d.table), ['p.u']);
  });
});
