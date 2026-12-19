// MySQL tests. They need a MySQL 8 server: set TEST_MYSQL_URL, e.g.
//   TEST_MYSQL_URL=mysql://root:pw@127.0.0.1:3306/mysql
// Without it they are skipped (CI runs them against a mysql:8.4 service).
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import mysql from 'mysql2/promise';
import { retarget } from '../dist/mysql.js';

const URL_ = process.env.TEST_MYSQL_URL;
const root = fileURLToPath(new URL('..', import.meta.url));
const fx = (name) => join('test', 'fixtures', 'mysql', name);
const cli = join(root, 'dist', 'cli.js');
let out;

async function q(sql, params) {
  const c = await mysql.createConnection({ uri: URL_, multipleStatements: true });
  try {
    const [r] = await c.query(sql, params);
    return r;
  } finally {
    await c.end();
  }
}

function rehearse(args) {
  const json = join(out, `report-${Math.random().toString(36).slice(2)}.json`);
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [cli, '--server', URL_, '--json', json, ...args], { cwd: root });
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

test('copied routines and views point at the copy, not the source', () => {
  assert.equal(
    retarget('SELECT * FROM `shop`.users JOIN shop.orders o ON 1 WHERE x.shop.y = 1 AND myshop.t = 2', 'shop', 'rehearsal_1'),
    'SELECT * FROM `rehearsal_1`.users JOIN `rehearsal_1`.orders o ON 1 WHERE x.shop.y = 1 AND myshop.t = 2',
  );
});

const finding = (r, id) => r.report.findings.find((f) => f.id === id);
const ids = (r) => r.report.findings.map((f) => f.id);

describe('MySQL', { skip: URL_ ? false : 'set TEST_MYSQL_URL to run the MySQL tests' }, () => {
  before(async () => {
    out = mkdtempSync(join(tmpdir(), 'mr-mysql-'));
    await q('DROP DATABASE IF EXISTS mr_source');
    await q('CREATE DATABASE mr_source');
    await q(`
      USE mr_source;
      SET SESSION cte_max_recursion_depth = 100000;
      CREATE TABLE users (id int AUTO_INCREMENT PRIMARY KEY, email varchar(100) NOT NULL UNIQUE, name varchar(100), active tinyint NOT NULL DEFAULT 1,
        created_at datetime NOT NULL DEFAULT CURRENT_TIMESTAMP, avatar blob);
      CREATE TABLE orders (id bigint AUTO_INCREMENT PRIMARY KEY, user_id int NOT NULL, amount decimal(10,2),
        total_cents bigint GENERATED ALWAYS AS (amount * 100) STORED,
        CONSTRAINT orders_user_fk FOREIGN KEY (user_id) REFERENCES users (id));
      INSERT INTO users (email, name)
        WITH RECURSIVE seq(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM seq WHERE n < 2000)
        SELECT CONCAT('user', n, '@example.test'), CONCAT('User ', n) FROM seq;
      UPDATE users SET created_at = '2001-02-03 04:05:06', avatar = UNHEX(MD5(email));
      INSERT INTO orders (user_id, amount)
        WITH RECURSIVE seq(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM seq WHERE n < 6000)
        SELECT 1 + n % 2000, (n % 500) / 3 FROM seq;
      CREATE VIEW active_users AS SELECT id, email FROM users WHERE active = 1;
      CREATE PROCEDURE count_users(OUT n int) SELECT COUNT(*) INTO n FROM mr_source.users;
      CREATE TRIGGER orders_amount_check BEFORE INSERT ON orders FOR EACH ROW SET NEW.amount = GREATEST(NEW.amount, 0);`);
  });

  after(async () => {
    if (URL_) await q('DROP DATABASE IF EXISTS mr_source');
  });

  test('a reversible migration passes; the copy has the data, views, routines and triggers', async () => {
    const r = await rehearse(['--template', 'mr_source', '--up-file', fx('good-up.sql'), '--down-file', fx('good-down.sql'), '--keep']);
    assert.equal(r.code, 0, r.stdout + r.stderr);
    const db = r.report.scratchDatabase;
    try {
      // Expression defaults keep the source's values; the routine counts the copy's rows.
      const [row] = await q(`SELECT DATE_FORMAT(MIN(created_at), '%Y') AS y, COUNT(avatar) AS a FROM \`${db}\`.users`);
      assert.deepEqual(row, { y: '2001', a: 2000 });
      await q(`DELETE FROM \`${db}\`.orders WHERE user_id = 1; DELETE FROM \`${db}\`.users WHERE id = 1`);
      const [[n]] = await q(`CALL \`${db}\`.count_users(@n); SELECT @n AS n`).then((x) => [x.slice(-1)[0]]);
      assert.equal(Number(n.n), 1999);
    } finally {
      await q(`DROP DATABASE \`${db}\``);
    }
    assert.deepEqual(r.report.phases.map((p) => [p.kind, p.ok]), [['up', true], ['down', true], ['reapply', true]]);
    assert.equal(r.report.rows, 8000);
    assert.equal(r.report.tables, 2);
    assert.match(r.stdout, /^migration-rehearsal [\d.]+: PASS/m);
  });

  test('a down that leaves a table behind is caught', async () => {
    const r = await rehearse(['--template', 'mr_source', '--up-file', fx('leaky-up.sql'), '--down-file', fx('leaky-down.sql')]);
    assert.equal(r.code, 1);
    const f = finding(r, 'DOWN_SCHEMA_DRIFT');
    assert.ok(f, ids(r).join());
    assert.ok(f.details.some((d) => d.startsWith('+ table tags')), f.details.join('\n'));
    assert.ok(finding(r, 'REAPPLY_FAILED'));
  });

  test('a rollback that brings back a column but not its data is caught', async () => {
    const r = await rehearse(['--template', 'mr_source', '--up-file', fx('lossy-up.sql'), '--down-file', fx('lossy-down.sql'), '--no-reapply']);
    assert.equal(r.code, 1);
    const f = finding(r, 'DOWN_DATA_LOSS');
    assert.ok(f, ids(r).join());
    assert.match(f.details[0], /users: same 2,000 rows, but their contents changed/);
  });

  test('a table locked against reads and writes is caught', async () => {
    const r = await rehearse(['--template', 'mr_source', '--up-file', fx('lock-up.sql'), '--max-lock', '500']);
    assert.equal(r.code, 1, r.stdout);
    const f = finding(r, 'LONG_LOCK');
    assert.ok(f, ids(r).join() + '\n' + r.stdout);
    assert.match(f.title, /locked orders for about .*blocking reads and writes/);
  });

  test('commands get the scratch database in MySQL-style variables', async () => {
    const r = await rehearse([
      '--template', 'mr_source',
      '--up', `node test/fixtures/mysql-apply.mjs ${fx('good-up.sql')}`,
      '--down', `node test/fixtures/mysql-apply.mjs ${fx('good-down.sql')}`,
    ]);
    assert.equal(r.code, 0, r.stdout + r.stderr);
    assert.match(r.report.phases[0].output, /applied .* to rehearsal_/);
  });

  test('a failing migration is reported', async () => {
    const r = await rehearse(['--template', 'mr_source', '--up-file', fx('broken-up.sql')]);
    assert.equal(r.code, 1);
    assert.match(finding(r, 'UP_FAILED').details.join(' '), /no_such_table/);
  });

  test('restores a mysqldump file as the source', async (t) => {
    if (spawnSync('mysqldump', ['--version']).status !== 0) {
      t.skip('needs mysqldump and mysql on PATH');
      return;
    }
    const u = new URL(URL_);
    const file = join(out, 'source.sql');
    const d = spawnSync('mysqldump', ['--host', u.hostname, '--port', u.port || '3306', '--user', decodeURIComponent(u.username), '--protocol=TCP', '--single-transaction', '--routines', '--triggers', '--no-tablespaces', '--result-file', file, 'mr_source'], {
      env: { ...process.env, MYSQL_PWD: decodeURIComponent(u.password) },
      encoding: 'utf8',
    });
    assert.equal(d.status, 0, d.stderr);
    const r = await rehearse(['--dump', file, '--up-file', fx('good-up.sql'), '--down-file', fx('good-down.sql')]);
    assert.equal(r.code, 0, r.stdout + r.stderr);
    assert.equal(r.report.rows, 8000);
  });

  test('every scratch database is dropped', async () => {
    const left = await q(`SELECT SCHEMA_NAME AS n FROM information_schema.SCHEMATA WHERE SCHEMA_NAME LIKE 'rehearsal\\_%'`);
    assert.deepEqual(left, []);
  });
});
