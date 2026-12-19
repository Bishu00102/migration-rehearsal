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
import { parse } from '../dist/args.js';
import { parseCheckQueries, splitSql } from '../dist/checks.js';
import { parseBytes } from '../dist/format.js';
import { maskExpression, planMasks } from '../dist/mask.js';
import { writeFileSync } from 'node:fs';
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
     INSERT INTO orders (user_id, amount) SELECT 1 + g % 2000, (g % 500) / 3.0 FROM generate_series(1, 6000) g;
     CREATE INDEX orders_user_idx ON orders (user_id);`,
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
    assert.deepEqual(r.report.phases.map((p) => [p.kind, p.ok]), [['up', true], ['down', true], ['reapply', true]]);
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
    assert.ok(f.details.some((d) => d.includes('public.users: same 2,000 rows, but their contents changed')), f.details.join('\n'));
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

describe('masking, caching and sampling', () => {
  const maskUp = ['--up', 'node test/fixtures/assert-masked.mjs', '--down', 'node test/fixtures/apply.mjs test/fixtures/drop-masked-ok.sql'];

  test('default mask rules pick personal columns and leave others alone', () => {
    const col = (table, column, type = 'text') => ({ table, column, type, notNull: false, generated: false });
    const plan = planMasks(
      [col('public.users', 'email'), col('public.users', 'name'), col('public.products', 'name'), col('public.users', 'phone_number'),
       col('public.users', 'password_hash'), col('public.users', 'birth_date', 'date'), col('public.users', 'last_ip', 'inet'), col('public.orders', 'amount', 'numeric(10,2)'),
       col('public.users', 'notes')],
      { defaults: true, columns: { 'users.notes': 'redact', 'public.users.phone_number': 'keep' }, salt: 's' },
    );
    assert.deepEqual(plan.map((m) => `${m.table}.${m.column}=${m.strategy}`), [
      'public.users.email=email', 'public.users.name=name', 'public.users.password_hash=hash',
      'public.users.birth_date=date', 'public.users.last_ip=ip', 'public.users.notes=redact',
    ]);
  });

  test('masks are deterministic and keep 100,000 distinct phone numbers distinct', async () => {
    const phone = maskExpression('v', 'text', 'phone', 'salt');
    const [r] = await sql('postgres', `SELECT count(DISTINCT ${phone})::int AS n, max(length(${phone}))::int AS len,
      bool_and(${phone} = ${phone}) AS same FROM (SELECT '+44 20 7946 ' || g AS v FROM generate_series(1, 100000) g) t`);
    assert.deepEqual(r, { n: 100000, len: 15, same: true });
    const [n] = await sql('postgres', `SELECT ${maskExpression('NULL::text', 'text', 'email', 's')} AS e`);
    assert.equal(n.e, null);
  });

  test('--mask masks personal data in the copy before the migration runs, keeping values unique', async () => {
    const r = await rehearse(['--template', 'source', '--mask', ...maskUp]);
    assert.equal(r.code, 0, r.stdout + r.stderr);
    assert.equal(r.report.copy.masked, true);
    const m = finding(r, 'MASKED');
    assert.ok(m.details.includes('public.users.email: email'), m.details.join());
    assert.ok(m.details.includes('public.users.name: name'), m.details.join());
    // The source itself is untouched.
    assert.equal((await sql('source', "SELECT count(*)::int AS n FROM users WHERE email LIKE '%@example.test'"))[0].n, 2000);
  });

  test('without --mask the copy has the real data', async () => {
    const r = await rehearse(['--template', 'source', ...maskUp]);
    assert.equal(r.code, 1);
    assert.match(r.report.phases[0].output, /not masked/);
  });

  test('--cache builds a reusable copy once, then reuses it; cache list and clear manage it', async () => {
    const first = await rehearse(['--template', 'source', '--mask', '--cache', ...maskUp]);
    assert.equal(first.code, 0, first.stdout + first.stderr);
    assert.equal(first.report.copy.cached, 'built');
    const second = await rehearse(['--template', 'source', '--mask', '--cache', ...maskUp]);
    assert.equal(second.code, 0, second.stdout + second.stderr);
    assert.equal(second.report.copy.cached, 'hit');
    assert.match(second.stderr, /Using the cached copy rehearsal_cache_/);
    assert.ok(finding(second, 'MASKED'));
    const refreshed = await rehearse(['--template', 'source', '--mask', '--cache', '--cache-refresh', ...maskUp]);
    assert.equal(refreshed.report.copy.cached, 'built');

    const env = { ...process.env, REHEARSAL_SERVER_URL: server.url };
    const list = spawnSync(process.execPath, [cli, 'cache', 'list'], { env, encoding: 'utf8' });
    assert.equal(list.status, 0, list.stderr);
    assert.match(list.stdout, /rehearsal_cache_\w+ .*copy of database "source", masked/);
    const clear = spawnSync(process.execPath, [cli, 'cache', 'clear'], { env, encoding: 'utf8' });
    assert.match(clear.stdout, /Dropped 1 cached copy/);
    assert.deepEqual(await leftoverScratch(), []);
  });

  test('--sample copies part of each big table, keeps foreign keys intact, and estimates full-size times', async (t) => {
    const major = (cmd) => Number((spawnSync(cmd, ['--version'], { encoding: 'utf8' }).stdout ?? '').match(/(\d+)\./)?.[1] ?? 0);
    const serverMajor = Math.floor(Number((await sql('postgres', 'SHOW server_version_num'))[0].server_version_num) / 10000);
    if (major('pg_dump') < serverMajor || major('pg_restore') < serverMajor) {
      t.skip(`needs pg_dump and pg_restore ${serverMajor}+ on PATH`);
      return;
    }
    const r = await rehearse(['--template', 'source', '--sample', '20', '--sample-min-rows', '100', '--mask',
      '--up-file', fx('good-up.sql'), '--down-file', fx('good-down.sql')]);
    assert.equal(r.code, 0, r.stdout + r.stderr);
    assert.equal(r.report.copy.sampledPercent, 20);
    assert.ok(r.report.rows > 300 && r.report.rows < 4000, `copied ${r.report.rows} rows`);
    assert.ok(r.report.estimate.factor > 2, JSON.stringify(r.report.estimate));
    assert.match(finding(r, 'SAMPLED').title, /20% sample/);
    assert.ok(finding(r, 'MASKED'));
    assert.match(r.stdout, /Estimated on the full data/);
    // Same seed, same sample.
    const again = await rehearse(['--template', 'source', '--sample', '20', '--sample-min-rows', '100', '--up-file', fx('good-up.sql')]);
    assert.equal(again.report.rows, r.report.rows);

    // Partitioned and inherited tables: each table's own rows only, and foreign keys into a
    // partitioned table still hold after sampling.
    await sql('postgres', 'DROP DATABASE IF EXISTS parts');
    await sql('postgres', 'CREATE DATABASE parts');
    await sql('parts', `
      CREATE TABLE accounts (id int PRIMARY KEY, label text) PARTITION BY RANGE (id);
      CREATE TABLE accounts_a PARTITION OF accounts FOR VALUES FROM (1) TO (1501);
      CREATE TABLE accounts_b PARTITION OF accounts FOR VALUES FROM (1501) TO (3001);
      INSERT INTO accounts SELECT g, 'a' || g FROM generate_series(1, 3000) g;
      CREATE TABLE events (id serial PRIMARY KEY, account_id int NOT NULL REFERENCES accounts (id));
      INSERT INTO events (account_id) SELECT 1 + g % 3000 FROM generate_series(1, 6000) g;
      CREATE TABLE base_log (id int, note text);
      CREATE TABLE child_log () INHERITS (base_log);
      INSERT INTO base_log SELECT g, 'base' FROM generate_series(1, 500) g;
      INSERT INTO child_log SELECT g, 'child' FROM generate_series(1, 500) g;
      ANALYZE;`);
    const p = await rehearse(['--template', 'parts', '--sample', '30', '--sample-min-rows', '100', '--keep', '--up-file', fx('m1-up.sql'), '--down-file', fx('m1-down.sql')]);
    assert.equal(p.code, 0, p.stdout + p.stderr);
    const db = p.report.scratchDatabase;
    try {
      const [c] = await sql(db, `SELECT (SELECT count(*) FROM ONLY base_log)::int AS base, (SELECT count(*) FROM child_log)::int AS child,
        (SELECT count(*) FROM base_log WHERE note = 'child')::int AS child_via_base,
        (SELECT count(*) FROM events e WHERE NOT EXISTS (SELECT 1 FROM accounts a WHERE a.id = e.account_id))::int AS orphans`);
      assert.ok(c.base > 0 && c.base < 500, JSON.stringify(c));
      assert.equal(c.child_via_base, c.child, JSON.stringify(c));
      assert.equal(c.orphans, 0);
    } finally {
      await sql('postgres', `DROP DATABASE "${db}" WITH (FORCE)`);
      await sql('postgres', 'DROP DATABASE parts WITH (FORCE)');
    }
  });
});

describe('measurements and hints', () => {
  const hint = ['--hint-min-rows', '1000'];

  test('each step reports its time, WAL and disk use', async () => {
    const r = await rehearse(['--template', 'source', '--up-file', fx('good-up.sql'), '--down-file', fx('good-down.sql')]);
    assert.equal(r.code, 0, r.stdout);
    for (const p of r.report.phases) {
      assert.equal(typeof p.walBytes, 'number');
      assert.ok(p.walBytes > 0, `${p.label} wrote no WAL`);
      assert.ok(p.peakDbBytes >= p.dbBytesBefore);
    }
    assert.match(r.stdout, /WAL/);
  });

  test('a column type change is reported as a table rewrite with a safer recipe', async () => {
    const r = await rehearse(['--template', 'source', '--up-file', fx('rewrite-up.sql'), '--down-file', fx('rewrite-down.sql'), ...hint]);
    assert.equal(r.code, 0, r.stdout);
    const rw = r.report.phases[0].rewrites.find((x) => x.kind === 'table' && x.table === 'public.orders');
    assert.ok(rw, JSON.stringify(r.report.phases[0].rewrites));
    assert.equal(rw.rows, 6000);
    const f = finding(r, 'RISK_TABLE_REWRITE');
    assert.match(f.title, /changing the type of amount/);
    assert.match(f.details.join(' '), /new column of the new type/);
    assert.match(r.stdout, /Rewrites/);
  });

  test('--max-wal fails a step that writes too much WAL', async () => {
    const r = await rehearse(['--template', 'source', '--up-file', fx('rewrite-up.sql'), '--max-wal', '1KB']);
    assert.equal(r.code, 1);
    assert.ok(finding(r, 'MAX_WAL'));
  });

  test('an index built without CONCURRENTLY is flagged with the measured write block', async () => {
    const r = await rehearse(['--template', 'source', '--up-file', fx('index-up.sql'), '--down-file', fx('index-down.sql'), ...hint]);
    const f = finding(r, 'RISK_INDEX_BLOCKS_WRITES');
    assert.ok(f, ids(r).join());
    assert.match(f.details.join(' '), /CREATE INDEX CONCURRENTLY/);
    assert.match(f.details.join(' '), /blocked writes for [~<]\d/);
  });

  test('a foreign key validated in the same step is flagged', async () => {
    const r = await rehearse(['--template', 'source', '--up-file', fx('fk-up.sql'), '--down-file', fx('fk-down.sql'), ...hint]);
    const f = finding(r, 'RISK_CONSTRAINT_VALIDATION');
    assert.ok(f, ids(r).join());
    assert.match(f.details.join(' '), /NOT VALID/);
  });

  test('SET NOT NULL on a big table is flagged', async () => {
    const r = await rehearse(['--template', 'source', '--up-file', fx('notnull-up.sql'), '--down-file', fx('notnull-down.sql'), ...hint]);
    assert.ok(finding(r, 'RISK_SET_NOT_NULL'), ids(r).join());
  });

  test('simulated traffic times out behind a long lock', async () => {
    const r = await rehearse(['--template', 'source', '--up-file', fx('slow-up.sql'), '--traffic', '--traffic-timeout', '300', '--traffic-tables', 'orders', '--max-lock', '60000']);
    assert.equal(r.code, 1);
    const t = r.report.phases[0].traffic.find((x) => x.table === 'public.orders');
    assert.ok(t, JSON.stringify(r.report.phases[0].traffic));
    assert.ok(t.timeouts > 0, JSON.stringify(t));
    assert.ok(t.reads > 0 && t.writes > 0, JSON.stringify(t));
    assert.match(finding(r, 'TRAFFIC_TIMEOUTS').title, /public\.orders timed out/);
  });

  test('simulated traffic changes no data and passes a harmless migration', async () => {
    const r = await rehearse(['--template', 'source', '--up-file', fx('good-up.sql'), '--down-file', fx('good-down.sql'), '--traffic']);
    assert.equal(r.code, 0, r.stdout);
    const queries = r.report.phases.flatMap((p) => p.traffic).reduce((n, t) => n + t.reads + t.writes, 0);
    assert.ok(queries > 0);
    assert.equal(finding(r, 'DOWN_DATA_LOSS'), undefined);
    assert.equal(finding(r, 'TRAFFIC_TIMEOUTS'), undefined);
  });

  test('hints stay quiet below --hint-min-rows', async () => {
    const r = await rehearse(['--template', 'source', '--up-file', fx('fk-up.sql'), '--down-file', fx('fk-down.sql')]);
    assert.equal(finding(r, 'RISK_CONSTRAINT_VALIDATION'), undefined);
  });

  test('a quick index build on a small table is not flagged, even if a sample catches its lock', async () => {
    const r = await rehearse(['--template', 'source', '--up-file', fx('good-up.sql'), '--down-file', fx('good-down.sql'), '--poll', '10']);
    assert.equal(finding(r, 'RISK_INDEX_BLOCKS_WRITES'), undefined);
  });
});

describe('current-app queries', () => {
  test('a rename breaks the running app: flagged as a rename and as a broken query', async () => {
    const r = await rehearse(['--template', 'source', '--up-file', fx('rename-up.sql'), '--down-file', fx('rename-down.sql'), '--check-queries', fx('app-queries.sql')]);
    assert.equal(r.code, 1);
    assert.ok(finding(r, 'RISK_RENAME'));
    const broken = finding(r, 'APP_COMPAT_BROKEN');
    assert.match(broken.title, /"user by email"/);
    assert.match(broken.details[0], /column "name" does not exist/);
    // After rolling back, the queries work again.
    assert.equal(finding(r, 'ROLLBACK_COMPAT_BROKEN'), undefined);
    const invalid = finding(r, 'CHECK_QUERY_INVALID');
    assert.match(invalid.title, /broken from the start/);
    assert.deepEqual(r.report.checks.map((c) => c.status), ['broken', 'ok', 'invalid']);
  });

  test('dropping an index the app relies on shows up as a plan regression', async () => {
    const r = await rehearse(['--template', 'source', '--up-file', fx('dropidx-up.sql'), '--down-file', fx('dropidx-down.sql'), '--check-queries', fx('app-queries.sql')]);
    const f = finding(r, 'PLAN_REGRESSION');
    assert.ok(f, ids(r).join());
    assert.match(f.title, /"orders of a user"/);
    assert.match(f.details[0], /orders_user_idx/);
  });

  test('check queries are split on semicolons but not inside strings or dollar quotes', () => {
    const parts = splitSql(`SELECT 'a;b'; -- c;\nSELECT $x$ ; $x$; SELECT "we;ird" FROM t`);
    assert.deepEqual(parts.map((p) => p.sql), ["SELECT 'a;b'", 'SELECT $x$ ; $x$', 'SELECT "we;ird" FROM t']);
    assert.deepEqual(splitSql("INSERT INTO t VALUES (E'it\\'s; fine'); SELECT 'a\\'; SELECT 2").map((p) => p.sql), ["INSERT INTO t VALUES (E'it\\'s; fine')", "SELECT 'a\\'", 'SELECT 2']);
    const named = parseCheckQueries('-- name: first\nSELECT 1;\nSELECT 2');
    assert.equal(named[0].name, 'first');
    assert.match(named[1].name, /^query 2/);
  });
});

describe('one migration at a time', () => {
  test('several SQL files are rehearsed separately and the leaky one is named', async () => {
    const r = await rehearse([
      '--template', 'source',
      '--up-file', fx('m1-up.sql'), '--up-file', fx('m2-up.sql'),
      '--down-file', fx('m1-down.sql'), '--down-file', fx('m2-down.sql'),
    ]);
    assert.equal(r.code, 1);
    assert.deepEqual(r.report.migrations, ['m1-up', 'm2-up']);
    assert.deepEqual(r.report.phases.map((p) => p.label), ['up 1/2', 'up 2/2', 'down 2/2', 'down 1/2', 'up again 1/2', 'up again 2/2']);
    const drift = r.report.findings.filter((f) => f.id === 'DOWN_SCHEMA_DRIFT');
    assert.equal(drift.length, 1);
    assert.equal(drift[0].phase, 'down 2/2');
    assert.ok(drift[0].details.some((d) => d.startsWith('+ index public.tags_label_idx')));
    assert.equal(drift[0].file, 'test/fixtures/m2-down.sql');
  });

  test('--each runs step commands until nothing is pending', async () => {
    const dir = 'test/fixtures/steps';
    const r = await rehearse([
      '--template', 'source',
      '--step-up', `node test/fixtures/step.mjs up ${dir}`,
      '--step-down', `node test/fixtures/step.mjs down ${dir}`,
      '--ignore-table', 'step_migrations',
    ]);
    assert.equal(r.code, 0, r.stdout + r.stderr);
    assert.deepEqual(r.report.phases.map((p) => p.label), ['up #1', 'up #2', 'down #2', 'down #1', 'up again #1', 'up again #2']);
    assert.match(r.report.phases[0].output, /applied 001_tags/);
    assert.match(r.report.phases[1].output, /applied 002_tag_color/);
  });
});

describe('regressions found by testing on a real project', () => {
  test('SQL files run statement by statement, so CREATE INDEX CONCURRENTLY works', async () => {
    const r = await rehearse(['--template', 'source', '--up-file', fx('concurrently-up.sql'), '--down-file', fx('concurrently-down.sql')]);
    assert.equal(r.code, 0, r.stdout + r.stderr);
  });

  test('a failing statement is named in the error', async () => {
    const r = await rehearse(['--template', 'source', '--up-file', fx('broken-up.sql')]);
    assert.equal(r.code, 1);
    assert.ok(finding(r, 'UP_FAILED').details.length > 0);
  });

  test('one leaky rollback is blamed on its own migration only, not on older ones', async () => {
    const r = await rehearse([
      '--template', 'source',
      '--up-file', fx('cascade1-up.sql'), '--up-file', fx('cascade2-up.sql'),
      '--down-file', fx('cascade1-down.sql'), '--down-file', fx('cascade2-down.sql'),
    ]);
    assert.equal(r.code, 1);
    const loss = r.report.findings.filter((f) => f.id === 'DOWN_DATA_LOSS');
    assert.deepEqual(loss.map((f) => f.phase), ['down 2/2']);
    assert.match(loss[0].details[0], /public\.orders: 6,000 rows before, 5,400 after/);
    assert.deepEqual(r.report.findings.filter((f) => f.id === 'REAPPLY_DATA_DIFF').map((f) => f.phase), []);
  });

  test('a broken app query is reported once, by the migration that broke it', async () => {
    const r = await rehearse([
      '--template', 'source',
      '--up-file', fx('rename-up.sql'), '--up-file', fx('cascade1-up.sql'),
      '--down-file', fx('rename-down.sql'), '--down-file', fx('cascade1-down.sql'),
      '--check-queries', fx('app-queries.sql'),
    ]);
    const broken = r.report.findings.filter((f) => f.id === 'APP_COMPAT_BROKEN');
    assert.deepEqual(broken.map((f) => f.phase), ['up 1/2']);
  });
});

describe('config file, presets and SARIF', () => {
  test('options can come from rehearsal.yml; the command line wins', async () => {
    const dir = mkdtempSync(join(out, 'cfg-'));
    writeFileSync(
      join(dir, 'rehearsal.yml'),
      `template: source\nup-file: ${JSON.stringify(fx('leaky-up.sql'))}\ndown-file: ${JSON.stringify(fx('leaky-down.sql'))}\nmax-lock: 1234\nreapply: false\nhints: true\n`,
    );
    const r = await rehearse(['--cwd', dir, '--max-lock', '4321']);
    assert.match(r.stderr, /Using rehearsal\.yml/);
    assert.equal(r.report.thresholds.maxLockMs, 4321);
    assert.deepEqual(r.report.phases.map((p) => p.kind), ['up', 'down']);
    assert.ok(finding(r, 'DOWN_SCHEMA_DRIFT'));
  });

  test('presets fill in the commands, and --each switches to one at a time', () => {
    const env = process.env.REHEARSAL_SERVER_URL;
    process.env.REHEARSAL_SERVER_URL = 'postgres://localhost/postgres';
    try {
      const knex = parse(['--template', 't', '--preset', 'knex']);
      assert.equal(knex.options.steps[0].up.command, 'npx knex migrate:latest');
      assert.equal(knex.options.steps[0].down.command, 'npx knex migrate:rollback');
      const each = parse(['--template', 't', '--preset', 'knex', '--each']);
      assert.equal(each.options.steps, null);
      assert.equal(each.options.iterate.up.command, 'npx knex migrate:up');
      const gm = parse(['--template', 't', '--preset', 'golang-migrate']);
      assert.equal(gm.options.iterate.up.command, 'migrate -path {dir} -database "{url}" up 1');
      assert.equal(gm.options.migrationsDir, 'db/migrations');
      const own = parse(['--template', 't', '--preset', 'rails', '--down', 'my-down']);
      assert.equal(own.options.steps[0].down.command, 'my-down');
      assert.throws(() => parse(['--template', 't', '--preset', 'nope']), /Unknown --preset/);
    } finally {
      process.env.REHEARSAL_SERVER_URL = env;
    }
  });

  test('SARIF points findings at the migration file', async () => {
    const sarif = join(out, 'out.sarif');
    const r = await rehearse(['--template', 'source', '--up-file', fx('leaky-up.sql'), '--down-file', fx('leaky-down.sql'), '--sarif', sarif]);
    assert.equal(r.code, 1);
    const doc = JSON.parse(readFileSync(sarif, 'utf8'));
    assert.equal(doc.version, '2.1.0');
    const res = doc.runs[0].results.find((x) => x.ruleId === 'DOWN_SCHEMA_DRIFT');
    assert.equal(res.level, 'error');
    assert.equal(res.locations[0].physicalLocation.artifactLocation.uri, 'test/fixtures/leaky-down.sql');
    assert.ok(doc.runs[0].tool.driver.rules.some((x) => x.id === 'DOWN_SCHEMA_DRIFT'));
  });

  test('sizes parse with units', () => {
    assert.equal(parseBytes('2GB'), 2 * 1024 ** 3);
    assert.equal(parseBytes('512 mb'), 512 * 1024 ** 2);
    assert.equal(parseBytes('100'), 100);
    assert.throws(() => parseBytes('lots'));
  });
});

describe('command line', () => {
  test('clear messages for common slips', async () => {
    const run = (args, env = {}) => spawnSync(process.execPath, [cli, ...args], { encoding: 'utf8', env: { ...process.env, REHEARSAL_SERVER_URL: '', ...env } });
    // A missing SQL file is a usage error, caught before any database is created.
    const missing = run(['--server', 'postgres://localhost/postgres', '--template', 't', '--up-file', 'no-such-file.sql']);
    assert.equal(missing.status, 2);
    assert.match(missing.stderr, /--up-file no-such-file\.sql: file not found/);
    // cache: a bad option or an unreachable server gives a message, not a stack trace.
    const badFlag = run(['cache', 'list', '--bogus']);
    assert.equal(badFlag.status, 2);
    assert.match(badFlag.stderr, /Unknown option '--bogus'/);
    assert.doesNotMatch(badFlag.stderr, /\n\s+at /);
    const down = run(['cache', 'list', '--server', 'postgres://u:secret@127.0.0.1:1/postgres']);
    assert.equal(down.status, 2);
    assert.match(down.stderr, /could not list cached copies on postgres:\/\/u:\*\*\*@127\.0\.0\.1:1/);
    assert.doesNotMatch(down.stderr, /secret|\n\s+at /);
    // An unreachable scratch server says which one.
    const unreachable = run(['--server', 'postgres://u@127.0.0.1:1/postgres', '--template', 't', '--up-file', fx('good-up.sql'), '--format', 'json']);
    assert.equal(unreachable.status, 2);
    assert.match(unreachable.stdout, /Could not reach the scratch server postgres:\/\/u@127\.0\.0\.1:1/);
  });

  test('SQL passed to --up gets a hint to use --up-file', async () => {
    const r = await rehearse(['--template', 'source', '--up', 'SELECT 1']);
    assert.equal(r.code, 1);
    assert.match(finding(r, 'UP_FAILED').details.join('\n'), /--up runs a shell command\. To run SQL, put it in a file and use --up-file/);
  });

  test('the no-change warning explains ignored tables and --data count', async () => {
    const r = await rehearse(['--template', 'source', '--up-file', fx('cascade1-up.sql'), '--down-file', fx('cascade1-down.sql'), '--ignore-table', 'users']);
    const f = finding(r, 'UP_NO_CHANGE');
    assert.ok(f, ids(r).join());
    assert.match(f.details.join('\n'), /The SQL ran but changed no schema or data/);
    assert.match(f.details.join('\n'), /Changes to ignored tables \(users\) are not compared/);
  });

  test('missing options are usage errors with exit code 2', () => {
    const run = (args, env = {}) => spawnSync(process.execPath, [cli, ...args], { encoding: 'utf8', env: { ...process.env, REHEARSAL_SERVER_URL: '', ...env } });
    assert.equal(run(['--up', 'x', '--template', 't']).status, 2);
    const noSource = run(['--server', 'postgres://localhost/postgres', '--up', 'x']);
    assert.equal(noSource.status, 2);
    assert.match(noSource.stderr, /exactly one source/);
    assert.match(run(['--server', 'postgres://localhost/postgres', '--template', 't']).stderr, /--up, --up-file, --step-up or --preset/);
    assert.match(run(['--server', 'http://localhost/db', '--template', 't', '--up', 'x']).stderr, /postgres:\/\/.*mysql:\/\//);
    const my = run(['--server', 'mysql://localhost/db', '--template', 't', '--up', 'x', '--traffic', '--mask']);
    assert.equal(my.status, 2);
    assert.match(my.stderr, /--mask, --traffic are Postgres-only for now/);
    assert.match(run(['--server', 'mysql://localhost/db', '--from-url', 'postgres://h/db', '--up', 'x']).stderr, /must be a mysql:\/\/ URL too/);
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
