export type Severity = 'error' | 'warning' | 'info';
export type Phase = 'up' | 'down' | 'reapply';
export type DataMode = 'checksum' | 'count' | 'off';
export type Format = 'text' | 'json' | 'markdown';

/** One schema object. `table` is "schema.table" when the object belongs to a table. */
export interface SchemaObject {
  def: string;
  table?: string;
}

export type SchemaSnapshot = Record<string, SchemaObject>;

export interface TableData {
  rows: number;
  /** null when data mode is "count". */
  checksum: string | null;
}

export interface Snapshot {
  schema: SchemaSnapshot;
  data: Record<string, TableData>;
}

export interface SchemaDiff {
  added: { key: string; def: string }[];
  removed: { key: string; def: string }[];
  changed: { key: string; before: string; after: string }[];
}

export interface DataDiff {
  table: string;
  before: TableData;
  after: TableData;
}

export interface LockObservation {
  phase: Phase;
  table: string;
  mode: string;
  blocks: 'reads and writes' | 'writes';
  heldMs: number;
  query: string;
}

export interface StatementObservation {
  phase: Phase;
  query: string;
  ms: number;
}

export interface PhaseResult {
  phase: Phase;
  step: string;
  ok: boolean;
  durationMs: number;
  exitCode: number | null;
  output: string;
}

export interface Finding {
  id: string;
  severity: Severity;
  title: string;
  details: string[];
}

export type Step = { kind: 'command'; command: string } | { kind: 'sql'; file: string };

export type Source =
  | { kind: 'template'; database: string }
  | { kind: 'dump'; file: string }
  | { kind: 'url'; url: string };

export interface Options {
  serverUrl: string;
  source: Source;
  up: Step;
  down?: Step;
  reapply: boolean;
  data: DataMode;
  ignoreTables: string[];
  maxLockMs: number;
  maxStatementMs: number;
  pollMs: number;
  timeoutMs: number;
  keep: boolean;
  cwd: string;
  urlEnv: string[];
  verbose: boolean;
}

export interface Report {
  tool: string;
  version: string;
  startedAt: string;
  finishedAt: string;
  source: string;
  scratchDatabase: string;
  kept: boolean;
  dataMode: DataMode;
  thresholds: { maxLockMs: number; maxStatementMs: number; pollMs: number };
  phases: PhaseResult[];
  locks: LockObservation[];
  statements: StatementObservation[];
  tables: number;
  rows: number;
  findings: Finding[];
  verdict: 'pass' | 'fail';
}
