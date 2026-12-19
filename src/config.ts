// rehearsal.yml: the same options as the command line, kept in the repo.
//
//   server: postgres://postgres:pw@localhost:5432/postgres
//   template: prod_snapshot
//   preset: knex
//   max-lock: 2000
//   ignore-table: [audit_log]
//   mask:
//     columns:
//       public.users.email: email
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import YAML from 'yaml';
import type { MaskStrategy } from './types.js';

export const CONFIG_NAMES = ['rehearsal.yml', 'rehearsal.yaml', 'rehearsal.json', '.rehearsal.yml'];

export interface LoadedConfig {
  file: string;
  argv: string[];
  mask?: { defaults?: boolean; columns?: Record<string, MaskStrategy>; salt?: string };
}

const NEGATED: Record<string, string> = { reapply: '--no-reapply', hints: '--no-hints' };

export function findConfig(cwd: string): string | undefined {
  return CONFIG_NAMES.map((n) => resolve(cwd, n)).find((p) => existsSync(p));
}

/** Turns a config file into command-line arguments that go before the real ones, so the command line wins. */
export function loadConfig(file: string, known: Set<string>): LoadedConfig {
  const text = readFileSync(file, 'utf8');
  const data = (file.endsWith('.json') ? JSON.parse(text) : YAML.parse(text)) ?? {};
  if (typeof data !== 'object' || Array.isArray(data)) throw new Error(`${file}: expected a mapping of option names to values`);
  const argv: string[] = [];
  let mask: LoadedConfig['mask'];
  for (const [key, value] of Object.entries(data as Record<string, unknown>)) {
    if (key === 'mask') {
      if (value === true) mask = { defaults: true };
      else if (value && typeof value === 'object') mask = value as LoadedConfig['mask'];
      continue;
    }
    if (NEGATED[key] && typeof value === 'boolean') {
      // reapply / hints are on by default; only false changes anything.
      if (value === false) argv.push(NEGATED[key]);
      continue;
    }
    if (!known.has(key)) throw new Error(`${file}: unknown option "${key}"`);
    if (value === true) argv.push(`--${key}`);
    else if (value === false || value === null || value === undefined) continue;
    else if (Array.isArray(value)) for (const v of value) argv.push(`--${key}`, String(v));
    else argv.push(`--${key}`, String(value));
  }
  return { file, argv, mask };
}
