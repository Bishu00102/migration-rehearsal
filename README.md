# migration-rehearsal

[![CI](https://github.com/Bishu00102/migration-rehearsal/actions/workflows/ci.yml/badge.svg)](https://github.com/Bishu00102/migration-rehearsal/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

**Rehearse your Postgres migrations on a copy of real-sized data before production does.**

A migration that passes on an empty CI database can still:

- lock a big table for minutes, and take your app down with it;
- fail on real rows, for example a `NOT NULL` on a column that has nulls;
- have a `down` that doesn't really undo it: an index left behind, or a column that comes back empty.

migration-rehearsal copies your data into a throwaway database, then runs

```
up  →  down  →  up again
```

and tells you what went wrong. The copy is dropped at the end, and the source database is only read.

```
migration-rehearsal 0.1.0: FAIL: 4 problem(s)
Source: copy of database "shop" (1 tables, 300000 rows)

Steps:
  ✓ up          329 ms  SQL file migrations/0042_up.sql
  ✓ down         31 ms  SQL file migrations/0042_down.sql
  ✗ up again    408 ms  SQL file migrations/0042_up.sql

Findings:
  ✗ [DOWN_SCHEMA_DRIFT] "down" did not restore the original schema
      + index public.users_email_idx: CREATE INDEX users_email_idx ON public.users USING btree (email) (left behind after down)
  ✗ [DOWN_DATA_LOSS] "down" did not restore the original data
      public.users: same 300000 rows, but their contents changed
      Rolling back in production would lose or alter this data.
  ✗ [REAPPLY_FAILED] "up again" failed
      relation "users_email_idx" already exists
  ✗ [LONG_LOCK] "up" locked public.users for about 251 ms, blocking reads and writes
      Lock: AccessExclusiveLock. Limit: 200 ms (--max-lock).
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

It also warns when:

- `UP_NO_CHANGE`: `up` changed nothing, which usually means your tool migrated a different database;
- `REAPPLY_DATA_DIFF`: the second `up` produced different data than the first;
- `EMPTY_DATA`: the source has no rows.

Migration-history tables of common tools (Rails, Prisma, Django, Alembic, Flyway, Liquibase, Knex, golang-migrate, goose, Sequelize, TypeORM, Drizzle, Entity Framework and more) are skipped, since they change on every run.

## Install

Requires Node.js 20 or newer.

```
npm install -g github:Bishu00102/migration-rehearsal
```

Or run it without installing: `npx github:Bishu00102/migration-rehearsal --help`.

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

Your commands get the scratch database in `DATABASE_URL`, `REHEARSAL_DATABASE_URL` and `PGHOST` / `PGPORT` / `PGUSER` / `PGPASSWORD` / `PGDATABASE`, and `{url}` in a command is replaced with it. If your tool reads another variable, add `--url-env NAME`.

<details>
<summary>Commands for common tools</summary>

| Tool | `--up` | `--down` |
|---|---|---|
| Knex | `npx knex migrate:latest` | `npx knex migrate:rollback` |
| Rails | `bin/rails db:migrate` | `bin/rails db:rollback STEP=1` |
| Django | `python manage.py migrate` | `python manage.py migrate myapp 0041` |
| Alembic | `alembic upgrade head` | `alembic downgrade -1` |
| golang-migrate | `migrate -path db/migrations -database {url} up` | `migrate -path db/migrations -database {url} down 1` |
| dbmate | `dbmate up` | `dbmate rollback` |
| node-pg-migrate | `npx node-pg-migrate up` | `npx node-pg-migrate down` |
| Prisma | `npx prisma migrate deploy` | (no down migrations) |
| Flyway (Community) | `flyway -url=jdbc:postgresql://$PGHOST:$PGPORT/$PGDATABASE -user=$PGUSER -password=$PGPASSWORD migrate` | (undo is a paid feature) |

`down` should undo exactly what `up` applied. If a branch adds two migrations, roll back two (`STEP=2`, `down 2`, `downgrade -2`).

Without `--down`, only `up` is checked: errors, locks, slow statements and invalid indexes.

</details>

### Options

```
--server <url>        Postgres server for the scratch database ($REHEARSAL_SERVER_URL)
--template <db>       Source: copy a database on that server
--dump <file>         Source: restore a pg_dump file
--from-url <url>      Source: pg_dump this database first
--up <cmd> | --up-file <file>       Applies the migrations
--down <cmd> | --down-file <file>   Rolls them back (optional)
--no-reapply          Skip running up again after down
--data <mode>         checksum (default), count or off
--max-lock <ms>       Lock limit, default 5000
--max-statement <ms>  Statement limit, default off
--ignore-table <t>    Skip a table (repeatable)
--url-env <NAME>      Extra variable that gets the scratch URL (repeatable)
--format <f>          text, json or markdown
--json <file>         Also write a JSON report
--markdown <file>     Also write a Markdown report
--fail-on <level>     error (default) or warning
--keep                Keep the scratch database to inspect it
--verbose             Show command output live
```

Exit codes: `0` passed, `1` problems found, `2` could not run.

## GitHub Action

Rehearse every pull request that touches migrations against a snapshot. The report lands in the job summary.

```yaml
name: Rehearse migrations
on:
  pull_request:
    paths: ['db/migrations/**']

jobs:
  rehearse:
    runs-on: ubuntu-latest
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
          up: npx knex migrate:latest
          down: npx knex migrate:rollback
          max-lock: 2000
```

Inputs mirror the CLI options (`template`, `dump`, `from-url`, `up`, `up-file`, `down`, `down-file`, `reapply`, `data`, `max-lock`, `max-statement`, `ignore-tables`, `url-env`, `working-directory`, `fail-on`). Outputs: `verdict` (`pass` or `fail`), `report-json` and `report-markdown`, the latter ready to post as a PR comment.

## How it works

1. **Copy.** It creates `rehearsal_<time>_<random>` on `--server`, with `CREATE DATABASE … TEMPLATE`, `pg_restore`/`psql`, or `pg_dump` then restore.
2. **Snapshot.** It reads the schema from the system catalogs, and a row count plus an order-independent fingerprint of every table's rows. Rows are hashed through `to_jsonb`, so a column that is dropped and re-added in a different position still matches if its data survived.
3. **Run and watch.** While each step runs, a second connection samples `pg_locks` and `pg_stat_activity` every 50 ms. It records locks that block reads (`ACCESS EXCLUSIVE`) or writes (`EXCLUSIVE`, `SHARE ROW EXCLUSIVE`, `SHARE`) and how long each was held, plus how long statements ran.
4. **Compare.** It compares start against after `down`, and after the first `up` against after the second.
5. **Clean up.** It drops the scratch database, including after a failure or Ctrl-C, unless you pass `--keep`.

## Limits

- **Postgres only** for now. MySQL is the next candidate.
- **No traffic.** Lock times are measured on an idle copy. In production a migration may also wait behind long-running queries before it gets its lock, and everything queues behind it meanwhile. Treat the times as a floor and keep `--max-lock` well under your app's timeouts.
- **Hardware matters.** Run it on a server sized like production to get comparable times.
- **It doesn't mask data.** Use a masked snapshot, or a replica you are allowed to copy. Personal data should not end up on CI runners.
- **Sampling.** Locks shorter than the poll interval (`--poll`, 50 ms) may not appear; they're also too short to matter.
- **Checksums read every row.** On very large tables use `--data count`, or `--data off` for schema only.
- **Your commands are trusted.** They run with your permissions. If one ignores `DATABASE_URL` and migrates some other database, `UP_NO_CHANGE` warns you, but only afterwards. Make sure your migration config reads the URL from the environment.

## Development

```
npm install
npm test        # builds, then starts a real Postgres 17 from the embedded-postgres binaries
```

Set `TEST_DATABASE_URL` to test against a server you already run. The Action runs the committed `dist/`, so commit it after `npm run build`.

## License

[MIT](LICENSE)
