// Ready-made commands for common migration tools. {url}, {dir} and {steps} are filled in
// at run time; {steps} is the number of migrations the up step applied.
export interface Preset {
  description: string;
  /** Apply all pending migrations. */
  up?: string;
  /** Roll back everything `up` applied. */
  down?: string;
  /** Apply the next pending migration only. */
  stepUp?: string;
  /** Roll back the most recent migration only. */
  stepDown?: string;
  /** Default for {dir}. */
  dir?: string;
  /** Rehearse one migration at a time by default (when there is no reliable "roll back all"). */
  each?: boolean;
}

export const PRESETS: Record<string, Preset> = {
  knex: {
    description: 'Knex (knexfile must read DATABASE_URL)',
    up: 'npx knex migrate:latest',
    down: 'npx knex migrate:rollback',
    stepUp: 'npx knex migrate:up',
    stepDown: 'npx knex migrate:down',
  },
  rails: {
    description: 'Rails / Active Record',
    up: 'bin/rails db:migrate',
    down: 'bin/rails db:rollback STEP={steps}',
    stepUp: 'bin/rails db:forward',
    stepDown: 'bin/rails db:rollback',
  },
  'node-pg-migrate': {
    description: 'node-pg-migrate',
    up: 'npx node-pg-migrate up',
    down: 'npx node-pg-migrate down {steps}',
    stepUp: 'npx node-pg-migrate up 1',
    stepDown: 'npx node-pg-migrate down 1',
  },
  alembic: {
    description: 'Alembic (env.py must read DATABASE_URL); one migration at a time',
    up: 'alembic upgrade head',
    stepUp: 'alembic upgrade +1',
    stepDown: 'alembic downgrade -1',
    each: true,
  },
  'golang-migrate': {
    description: 'golang-migrate; one migration at a time; --migrations-dir defaults to db/migrations',
    up: 'migrate -path {dir} -database "{url}" up',
    stepUp: 'migrate -path {dir} -database "{url}" up 1',
    stepDown: 'migrate -path {dir} -database "{url}" down 1',
    dir: 'db/migrations',
    each: true,
  },
  goose: {
    description: 'goose; one migration at a time; --migrations-dir defaults to migrations',
    up: 'goose -dir {dir} postgres "{url}" up',
    stepUp: 'goose -dir {dir} postgres "{url}" up-by-one',
    stepDown: 'goose -dir {dir} postgres "{url}" down',
    dir: 'migrations',
    each: true,
  },
  django: {
    description: 'Django (settings must read DATABASE_URL); up only',
    up: 'python manage.py migrate',
  },
  prisma: {
    description: 'Prisma Migrate (no down migrations); up only',
    up: 'npx prisma migrate deploy',
  },
  flyway: {
    description: 'Flyway (reads FLYWAY_URL, FLYWAY_USER, FLYWAY_PASSWORD, which are set for you); up only',
    up: 'flyway migrate',
  },
};

export function presetHelp(): string {
  return Object.entries(PRESETS)
    .map(([name, p]) => `  ${name.padEnd(16)} ${p.description}`)
    .join('\n');
}
