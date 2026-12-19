# migration-rehearsal

[![CI](https://github.com/Bishu00102/migration-rehearsal/actions/workflows/ci.yml/badge.svg)](https://github.com/Bishu00102/migration-rehearsal/actions/workflows/ci.yml)
[![npm](https://img.shields.io/npm/v/@bishu00102/migration-rehearsal.svg)](https://www.npmjs.com/package/@bishu00102/migration-rehearsal)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

**Rehearse your Postgres and MySQL migrations on a copy of real-sized data before production does.**

A migration that passes on an empty CI database can still:

- lock a big table for minutes, and take your app down with it;
- fail on real rows, for example a `NOT NULL` on a column that has nulls;
- have a `down` that doesn't really undo it: an index left behind, or a column that comes back empty.

migration-rehearsal copies your data into a throwaway database, then runs

```
up  →  down  →  up again
```

and tells you what went wrong: a rollback that leaves schema behind or loses data, tables locked long enough to stall your app, table rewrites and the disk and WAL they cost, risky patterns with a safer recipe, and queries of the app you are running now that would break. The copy is dropped at the end, and the source database is only read.

```
migration-rehearsal 0.2.0: FAIL: 6 problem(s), 1 warning(s)
Source: copy of database "shop" (1 tables, 300,000 rows)

Steps:
    step          time       WAL  peak disk  command
  ✓ up          678 ms   47.9 MB   +29.6 MB  SQL file migrations/0042_up.sql
  ✓ down         86 ms    2.4 KB   +96.0 KB  SQL file migrations/0042_down.sql
  ✗ up again    666 ms   47.9 MB   +38.3 MB  SQL file migrations/0042_up.sql

Findings:
  ✗ [TRAFFIC_TIMEOUTS] During "up", 12 of 37 simulated app queries on public.users timed out
      Timeout: 150 ms (--traffic-timeout). Worst wait: 167 ms.
  ✗ [DOWN_SCHEMA_DRIFT] "down" did not restore the original schema
      + index public.users_plan_idx: CREATE INDEX users_plan_idx ON public.users USING btree (plan) (left behind after down)
  ✗ [REAPPLY_FAILED] "up again" failed
      relation "users_plan_idx" already exists
  ✗ [LONG_LOCK] "up" locked public.users for about 572 ms, blocking reads and writes
      Lock: AccessExclusiveLock. Limit: 200 ms (--max-lock).
  ! [RISK_TABLE_REWRITE] up: public.users was rewritten (300,000 rows, 42.1 MB) by changing the type of plan
      Measured: public.users: 300,000 rows, 42.1 MB; blocked reads and writes for ~572 ms (AccessExclusiveLock).
      Safer: Add a new column of the new type, backfill it in batches, switch the app to it, then drop the old column.

Rewrites (every row copied to new files):
  up         table public.users: 48.8 MB → 42.1 MB, 300,000 rows
  up         index public.users_email_key: 20.4 MB → 11.6 MB
  up         index public.users_pkey: 6.4 MB → 6.4 MB

Current-app queries:
  ✓ user by email
```

It works with any migration tool, because it just runs your tool's commands.

## What it checks

| Check | Fails when |
|---|---|
| `UP_FAILED`, `DOWN_FAILED`, `REAPPLY_FAILED` | A step exits non-zero or its SQL errors, for example on rows your test data never had. |
| `DOWN_SCHEMA_DRIFT` | After `down`, the schema differs from the start: tables, columns, types, defaults, constraints, indexes, views, sequences, enums, domains, functions, triggers, policies or extensions. |
| `DOWN_DATA_LOSS` | After `down`, a table has different row counts or different row contents than at the start. |
| `REAPPLY_SCHEMA_DRIFT` | Running `up` again after `down` gives a different schema than the first `up`. |
| `LONG_LOCK` | A table was locked against reads, or against writes, for longer than `--max-lock` (default 5 s). |
| `SLOW_STATEMENT` | One statement ran longer than `--max-statement` (off by default). |
| `INVALID_INDEX` | `up` left an invalid index, typically from a failed `CREATE INDEX CONCURRENTLY`. |
| `APP_COMPAT_BROKEN` | A query from `--check-queries` (what your deployed app runs) fails after `up`. During a deploy the old code keeps running against the new schema. |
| `ROLLBACK_COMPAT_BROKEN` | A query from `--check-queries` fails after rolling back. |
| `TRAFFIC_TIMEOUTS` | With `--traffic`, simulated app queries timed out while a step ran. |
| `MAX_WAL` | A step wrote more WAL than `--max-wal`. Replicas and backups have to ship all of it. |
| `DISK_GROWTH` | A step needed more extra disk at its peak than `--max-disk-growth`. |

It also warns when:

- `UP_NO_CHANGE`: `up` changed nothing, which usually means your tool migrated a different database;
- `REAPPLY_DATA_DIFF`: the second `up` produced different data than the first;
- `EMPTY_DATA`: the source has no rows;
- `PLAN_REGRESSION`: a `--check-queries` query's plan got more than `--plan-factor` (2×) more expensive, for example because an index it used is gone;
- `TRAFFIC_ERRORS`: simulated app queries failed while a step ran;
- `CHECK_QUERY_INVALID`: a check query fails even before migrating.

### Risk hints

Each hint is backed by what was measured on your data, not just by the SQL text, and comes with a safer way to do it. They only fire for tables with at least `--hint-min-rows` rows (10,000), and `--no-hints` turns them off.

| Hint | When | Safer |
|---|---|---|
| `RISK_INDEX_BLOCKS_WRITES` | An index build held a lock that blocked writes | `CREATE INDEX CONCURRENTLY` |
| `RISK_CONSTRAINT_INDEX` | A `UNIQUE` or primary key built its index under a full lock | Build the index concurrently, then `ADD CONSTRAINT … USING INDEX` |
| `RISK_CONSTRAINT_VALIDATION` | A foreign key or check was validated while the table was locked | `ADD CONSTRAINT … NOT VALID`, then `VALIDATE CONSTRAINT` |
| `RISK_SET_NOT_NULL` | `SET NOT NULL` scanned the table under an exclusive lock | Add a `CHECK (col IS NOT NULL) NOT VALID`, validate it, then set `NOT NULL` |
| `RISK_TABLE_REWRITE` | The table's files were rewritten (type change, volatile default…) | Add a new column, backfill in batches, switch over |
| `RISK_RENAME` | A column was dropped and an identical one added under a new name | Expand and contract over two releases |

Table and index rewrites are detected from the storage itself: a rewritten relation gets new files. The report lists each one with its size before and after.

Migration-history tables of common tools (Rails, Prisma, Django, Alembic, Flyway, Liquibase, Knex, golang-migrate, goose, Sequelize, TypeORM, Drizzle, Entity Framework and more) are skipped, since they change on every run.

## MySQL

Point `--server` at a MySQL 8 server and everything above works the same, with `mysql://` URLs:

```bash
migration-rehearsal --server mysql://root:pw@localhost:3306/mysql \
  --template shop --preset rails
```

- **Checks:** failed steps, schema left behind by `down` (tables, columns, indexes, foreign keys, checks, views, triggers, routines), lost data, data that differs on reapply, long metadata locks, slow statements, one migration at a time, config files, presets, SARIF and the PR comment.
- **Sources:**
  - `--template` copies a database on the same server with `SHOW CREATE TABLE` and `INSERT … SELECT`. No client tools are needed.
  - `--dump` restores a `mysqldump` file with the `mysql` client.
  - `--from-url` runs `mysqldump` first.
- **Locks:** read from `performance_schema.metadata_locks`, which is on by default.
  - `EXCLUSIVE` and `SHARED_NO_READ_WRITE` locks (`LOCK TABLES … WRITE`, the start and end of most `ALTER TABLE`s) block reads and writes.
  - `SHARED_NO_WRITE` (`ALTER TABLE … ALGORITHM=COPY`) and `SHARED_READ_ONLY` block writes.
- **Environment:** commands get `DATABASE_URL` (`mysql://…`), `MYSQL_HOST` / `MYSQL_TCP_PORT` / `MYSQL_PWD`, and `DB_HOST` / `DB_PORT` / `DB_USERNAME` / `DB_PASSWORD` / `DB_DATABASE`.
- **Postgres-only for now:** sampling, masking, caching, traffic simulation, check queries, risk hints, rewrite detection and WAL measurement.
- **MySQL DDL is not transactional:** a migration that fails halfway leaves the copy half-migrated. That's what would happen in production too, and the rehearsal shows it.

## Install

Requires Node.js 20 or newer.

```
npm install -g @bishu00102/migration-rehearsal
```

Or run it without installing: `npx @bishu00102/migration-rehearsal --help`. The command it installs is `migration-rehearsal`.

To run the latest code from GitHub instead: `npx github:Bishu00102/migration-rehearsal`.

## Use

You need a Postgres server where it may create a throwaway database (a local or CI container, or a staging server, **never production**), and a source of data:

```bash
# 1. Copy a database already on that server (fastest)
migration-rehearsal --server postgres://postgres:pw@localhost:5432/postgres \
  --template prod_snapshot \
  --up "npx knex migrate:latest" --down "npx knex migrate:rollback"

# 2. Restore a pg_dump file (needs psql or pg_restore on PATH)
migration-rehearsal --server "$SCRATCH_URL" --dump nightly-masked.dump \
  --up "alembic upgrade head" --down "alembic downgrade -1"

# 3. Dump from a replica or masked copy first (reads every table)
migration-rehearsal --server "$SCRATCH_URL" --from-url "$REPLICA_URL" \
  --up-file migrations/0042_up.sql --down-file migrations/0042_down.sql
```

### Sample, mask and cache

```bash
# A masked 5% sample of a replica, kept on the scratch server for the next run
migration-rehearsal --server "$SCRATCH_URL" --from-url "$REPLICA_URL" \
  --sample 5 --mask --cache --preset rails
```

- `--sample <percent>` copies that share of every table with at least `--sample-min-rows` (10,000) rows, and smaller tables whole. Sampled rows whose foreign-key parent was not sampled are dropped, so constraints still hold. The report scales times and locks up to the full size, and fails with `LONG_LOCK_ESTIMATED` when a scaled lock goes over `--max-lock`. The same `--sample-seed` gives the same sample. Needs `pg_dump` and `pg_restore`, at least as new as the source server.
- `--mask` replaces personal data before any migration runs. With `--from-url` or `--sample`, masks run inside the source's `SELECT`, so unmasked rows never leave it. Otherwise the copy is masked in place. Masks are deterministic: the same value always gets the same mask, so unique constraints and joins keep working. The default rules cover emails, phone numbers, names (person-like tables only for a bare `name`), street addresses, IP addresses, birth dates, and secrets such as passwords, tokens, API keys, SSNs, IBANs and card numbers. Add or override a column with `--mask-column public.users.notes=redact`, or turn a default off with `=keep`. The report lists every masked column. JSON columns and free text are not scanned.
- `--cache` keeps the prepared copy on `--server` as `rehearsal_cache_<hash>`, and the next run clones it in seconds. A copy is reused for `--cache-ttl` hours (24) while the source, sample and mask settings stay the same. `--cache-refresh` rebuilds it. `migration-rehearsal cache list` and `cache clear` show and drop cached copies.

Your commands get the scratch database in `DATABASE_URL`, `REHEARSAL_DATABASE_URL`, `JDBC_DATABASE_URL`, `FLYWAY_URL` / `FLYWAY_USER` / `FLYWAY_PASSWORD` and `PGHOST` / `PGPORT` / `PGUSER` / `PGPASSWORD` / `PGDATABASE`. In a command, `{url}`, `{jdbc_url}`, `{host}`, `{port}`, `{user}`, `{password}`, `{database}` and `{dir}` (`--migrations-dir`) are filled in, and `{steps}` is how many migrations `up` applied, so `down` can roll back exactly those. If your tool reads another variable, add `--url-env NAME`.

Without a down step, only `up` is checked: errors, locks, rewrites, cost, hints and app queries.

### Presets

`--preset <tool>` fills in the commands:

| Preset | up | down | One at a time (`--each`) |
|---|---|---|---|
| `knex` | `npx knex migrate:latest` | `npx knex migrate:rollback` | `migrate:up` / `migrate:down` |
| `rails` | `bin/rails db:migrate` | `bin/rails db:rollback STEP={steps}` | `db:forward` / `db:rollback` |
| `node-pg-migrate` | `npx node-pg-migrate up` | `npx node-pg-migrate down {steps}` | `up 1` / `down 1` |
| `alembic` | | | `alembic upgrade +1` / `alembic downgrade -1` (default) |
| `golang-migrate` | | | `migrate -path {dir} -database "{url}" up 1` / `down 1` (default) |
| `goose` | | | `goose -dir {dir} postgres "{url}" up-by-one` / `down` (default) |
| `django` | `python manage.py migrate` | (up only) | |
| `prisma` | `npx prisma migrate deploy` | (no down migrations) | |
| `flyway` | `flyway migrate` | (undo is a paid feature) | |

Your own `--up`, `--down`, `--step-up` or `--step-down` win over the preset's. Your tool's config must read the database URL from the environment.

### One migration at a time

A branch often adds several migrations. Rehearsing them one by one tells you which one leaks.

- SQL files: repeat `--up-file` (and `--down-file`, in the same order). Down files run newest first, and each is compared with the state before its own up.
- Commands: `--each` with `--step-up` / `--step-down` (or a preset). It applies one migration at a time until nothing changes any more (at most `--max-steps`, 50), rolls them back one at a time, and applies them again.

```
Steps:
    step           time       WAL  peak disk  command
  ✓ up 1/2        12 ms     41 kB      +0 B  SQL file migrations/0041_tags.sql
  ✓ up 2/2         9 ms     22 kB      +0 B  SQL file migrations/0042_tag_color.sql
  ✓ down 2/2       6 ms     12 kB      +0 B  SQL file migrations/0042_tag_color.down.sql
  ...
Findings:
  ✗ [DOWN_SCHEMA_DRIFT] "down 2/2" did not restore the schema from before "up 2/2"
```

### Check the app you are running now

During a deploy, the old version of your app keeps serving requests against the new schema, and after a rollback the new version may still be running. Put the queries your app runs in a file:

```sql
-- name: user by email
SELECT id, name FROM users WHERE email = 'someone@example.com';

-- name: recent orders
SELECT * FROM orders WHERE user_id = 42 ORDER BY created_at DESC LIMIT 20;
```

and pass `--check-queries app-queries.sql`. Each query is planned (`EXPLAIN`) before the migration, after `up` and after rolling back. A query that fails fails the rehearsal, and one whose plan cost grows more than `--plan-factor` gives a warning that shows both plans. `--check-mode run` also runs them, inside a transaction that is rolled back.

### Simulate traffic

`--traffic` keeps reads and writes going against the 20 biggest tables (or `--traffic-tables`) while each step runs, from `--traffic-workers` (4) connections, each query with a `--traffic-timeout` (2000 ms) like your app's. Queries that time out fail the rehearsal. The writes take the same table lock an `UPDATE` takes, then commit without changing anything.

### Config file

Options can live in `rehearsal.yml` (or `.yaml` / `.json`) in the working directory, or in a file given with `--config`. Keys are the option names without `--`; lists repeat an option. The command line wins.

```yaml
server: postgres://postgres:pw@localhost:5432/postgres
template: prod_snapshot
preset: knex
max-lock: 2000
max-wal: 2GB
check-queries: db/app-queries.sql
ignore-table: [audit_log]
reapply: true
```

### Options

```
--server <url>          Postgres server for the scratch database ($REHEARSAL_SERVER_URL)
--config <file>         Options file (default: rehearsal.yml in the working directory)
--template <db>         Source: copy a database on that server
--dump <file>           Source: restore a pg_dump file
--from-url <url>        Source: pg_dump this database first
--sample <percent>      Copy a sample of big tables (--sample-seed, --sample-min-rows)
--mask                  Mask personal data (--mask-column t.c=how, --mask-salt)
--cache                 Reuse a prepared copy (--cache-refresh, --cache-ttl <hours>)
--preset <tool>         Commands for knex, rails, node-pg-migrate, alembic, golang-migrate, goose, django, prisma, flyway
--up <cmd> | --up-file <file>...       Applies the migrations
--down <cmd> | --down-file <file>...   Rolls them back (optional)
--each, --step-up <cmd>, --step-down <cmd>, --max-steps <n>   One migration at a time
--migrations-dir <dir>  Value for {dir}
--no-reapply            Skip running up again after down
--data <mode>           checksum (default), count or off
--max-lock <ms>         Lock limit, default 5000
--max-statement <ms>    Statement limit, default off
--max-wal <size>        WAL limit per step, e.g. 2GB
--max-disk-growth <size> Peak extra disk limit per step
--check-queries <file>  Queries of your deployed app that must keep working
--check-mode <m>        explain (default) or run
--plan-factor <x>       Plan cost growth that warns, default 2
--traffic               Simulate app traffic (--traffic-workers, --traffic-timeout, --traffic-tables, --traffic-write-ratio)
--no-hints, --hint-min-rows <n>   Risk hints
--ignore-table <t>      Skip a table (repeatable)
--url-env <NAME>        Extra variable that gets the scratch URL (repeatable)
--format <f>            text, json or markdown
--json <file>           Also write a JSON report
--markdown <file>       Also write a Markdown report
--sarif <file>          Also write SARIF for GitHub code scanning
--fail-on <level>       error (default) or warning
--keep                  Keep the scratch database to inspect it
--verbose               Show command output live
```

Exit codes: `0` passed, `1` problems found, `2` could not run.

## GitHub Action

Rehearse every pull request that touches migrations against a snapshot. The report lands in the job summary and, with `comment: true`, in one comment on the pull request that is updated on every push.

```yaml
name: Rehearse migrations
on:
  pull_request:
    paths: ['db/migrations/**']

jobs:
  rehearse:
    runs-on: ubuntu-latest
    permissions:
      contents: read
      pull-requests: write   # for comment: true
    services:
      postgres:
        image: postgres:17
        env: { POSTGRES_PASSWORD: pw }
        ports: ['5432:5432']
        options: --health-cmd pg_isready --health-interval 2s --health-retries 30
    steps:
      - uses: actions/checkout@v4

      # Fetch a masked snapshot of production however you store it: S3, an artifact, a release asset...
      - run: aws s3 cp s3://my-bucket/snapshots/latest-masked.dump snapshot.dump

      - uses: Bishu00102/migration-rehearsal@v0
        with:
          server-url: postgres://postgres:pw@localhost:5432/postgres
          dump: snapshot.dump
          preset: knex
          max-lock: 2000
          check-queries: db/app-queries.sql
          comment: true
```

Inputs mirror the CLI options: `config`, `template`, `dump`, `from-url`, `sample`, `mask`, `cache`, `preset`, `each`, `up`, `up-file`, `down`, `down-file` (several files one per line), `step-up`, `step-down`, `reapply`, `data`, `max-lock`, `max-statement`, `max-wal`, `max-disk-growth`, `check-queries`, `traffic`, `ignore-tables`, `url-env`, `working-directory`, `fail-on`, and `args` for any other option, one per line. Options you leave out come from `rehearsal.yml` if there is one.

- `comment: true` posts the report on the pull request and updates the same comment later. Give each rehearsal in a workflow its own `comment-key`.
- Outputs: `verdict` (`pass` or `fail`), `report-json`, `report-markdown` and `report-sarif`. To see findings in the Security tab, upload the SARIF:

```yaml
      - uses: github/codeql-action/upload-sarif@v3
        if: always()
        with:
          sarif_file: ${{ steps.rehearse.outputs.report-sarif }}
```

## How it works

1. **Copy.** It creates `rehearsal_<time>_<random>` on `--server`, with `CREATE DATABASE … TEMPLATE`, `pg_restore`/`psql`, or `pg_dump` then restore. When sampling, it restores the schema without indexes, streams rows with `COPY (SELECT … TABLESAMPLE BERNOULLI …)`, applies masks inside that `SELECT`, removes orphaned rows, then creates indexes and constraints and sets sequences.
2. **Snapshot.** It reads the schema from the system catalogs, and a row count plus an order-independent fingerprint of every table's rows. Rows are hashed through `to_jsonb`, so a column that is dropped and re-added in a different position still matches if its data survived.
3. **Run and watch.** While each step runs, a second connection samples `pg_locks` and `pg_stat_activity` every 50 ms. It records locks that block reads (`ACCESS EXCLUSIVE`) or writes (`EXCLUSIVE`, `SHARE ROW EXCLUSIVE`, `SHARE`) and how long each was held, plus how long statements ran. It also reads the WAL position before and after, samples the database size for the peak, and with `--traffic` runs app-like queries alongside.
4. **Compare.** It compares start against after `down`, and after the first `up` against after the second, per migration. Storage file numbers before and after show which tables and indexes were rewritten. Check queries are planned at each point.
5. **Clean up.** It drops the scratch database, including after a failure or Ctrl-C, unless you pass `--keep`.

## Limits

- **Postgres and MySQL 8+.** MySQL has the core checks; see [MySQL](#mysql) for what is Postgres-only.
- **Traffic is simulated.** Without `--traffic`, lock times are measured on an idle copy. Even with it, production has long-running queries a migration must wait behind before it gets its lock, and everything queues behind it meanwhile. Treat the times as a floor and keep `--max-lock` well under your app's timeouts.
- **Hardware matters.** Run it on a server sized like production to get comparable times.
- **Masking is rule-based.** `--mask` catches columns by name and type. It can't find personal data inside JSON or free text, so check the list in the report, add `--mask-column` rules, and prefer an already-masked snapshot when you have one. Personal data should not end up on CI runners.
- **Estimates from a sample are rough.** They assume time grows linearly with rows. Index builds grow a little faster, and a sample has no hot spots or bloat.
- **Sampling.** Locks shorter than the poll interval (`--poll`, 50 ms) may not appear; they're also too short to matter.
- **Checksums read every row.** On very large tables use `--data count`, or `--data off` for schema only.
- **WAL and disk are for the database being rehearsed.** If other databases on the same server are busy, their WAL is counted too. Use a quiet server.
- **Your commands are trusted.** They run with your permissions. If one ignores `DATABASE_URL` and migrates some other database, `UP_NO_CHANGE` warns you, but only afterwards. Make sure your migration config reads the URL from the environment.

## Development

```
npm install
npm test        # builds, then starts a real Postgres 17 from the embedded-postgres binaries
```

Set `TEST_DATABASE_URL` to test against a server you already run, and `TEST_MYSQL_URL` (for example `mysql://root:pw@127.0.0.1:3306/mysql`) to run the MySQL tests. The Action runs the committed `dist/`, so commit it after `npm run build`.

## License

[MIT](LICENSE)
