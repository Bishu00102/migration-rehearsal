export type Severity = 'error' | 'warning' | 'info';
export type PhaseKind = 'up' | 'down' | 'reapply';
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

/** Physical storage of one table or index. A new filenode with the same oid means it was rewritten. */
export interface Relation {
  kind: 'table' | 'index';
  table: string;
  oid: string;
  filenode: string;
  bytes: number;
}

export interface Snapshot {
  schema: SchemaSnapshot;
  data: Record<string, TableData>;
  /** Fingerprints of the skipped migration-history tables, to notice that a step did something. */
  history: Record<string, string>;
  storage: Record<string, Relation>;
  dbBytes: number;
}

export interface SchemaDiff {
  added: { key: string; def: string; table?: string }[];
  removed: { key: string; def: string; table?: string }[];
  changed: { key: string; before: string; after: string; table?: string }[];
}

export interface DataDiff {
  table: string;
  before: TableData;
  after: TableData;
}

export interface LockObservation {
  phase: string;
  table: string;
  mode: string;
  blocks: 'reads and writes' | 'writes';
  heldMs: number;
  query: string;
}

export interface StatementObservation {
  phase: string;
  query: string;
  ms: number;
}

export interface Rewrite {
  kind: 'table' | 'index';
  name: string;
  table: string;
  bytesBefore: number;
  bytesAfter: number;
  rows: number;
}

export interface TrafficStats {
  table: string;
  reads: number;
  writes: number;
  timeouts: number;
  errors: number;
  maxMs: number;
  /** Queries that waited longer than 100 ms. */
  slow: number;
  firstError?: string;
}

export interface PhaseResult {
  kind: PhaseKind;
  label: string;
  step: number;
  name: string;
  command: string;
  ok: boolean;
  durationMs: number;
  exitCode: number | null;
  output: string;
  walBytes: number | null;
  dbBytesBefore: number;
  dbBytesAfter: number;
  peakDbBytes: number;
  rewrites: Rewrite[];
  traffic: TrafficStats[];
}

export interface Finding {
  id: string;
  severity: Severity;
  title: string;
  details: string[];
  phase?: string;
  /** File the finding is about, when known (SQL migration files). */
  file?: string;
}

export type Step = { kind: 'command'; command: string } | { kind: 'sql'; file: string };

export interface MigrationStep {
  name: string;
  up: Step;
  down?: Step;
}

export type Source =
  | { kind: 'template'; database: string }
  | { kind: 'dump'; file: string }
  | { kind: 'url'; url: string };

export type MaskStrategy = 'email' | 'name' | 'phone' | 'address' | 'hash' | 'redact' | 'null' | 'ip' | 'date' | 'keep';

export interface MaskOptions {
  defaults: boolean;
  columns: Record<string, MaskStrategy>;
  salt: string;
}

export interface CheckQuery {
  name: string;
  sql: string;
}

export interface Options {
  serverUrl: string;
  source: Source;
  /** Fixed list of migrations, or null to discover them one at a time with `iterate`. */
  steps: MigrationStep[] | null;
  iterate?: { up: Step; down?: Step; max: number };
  reapply: boolean;
  data: DataMode;
  ignoreTables: string[];
  maxLockMs: number;
  maxStatementMs: number;
  maxWalBytes: number;
  maxDiskGrowthBytes: number;
  pollMs: number;
  timeoutMs: number;
  keep: boolean;
  cwd: string;
  urlEnv: string[];
  verbose: boolean;
  migrationsDir: string;
  hints: boolean;
  hintMinRows: number;
  checkQueries: CheckQuery[];
  checkQueriesFile?: string;
  checkMode: 'explain' | 'run';
  planFactor: number;
  traffic?: { workers: number; timeoutMs: number; tables: string[]; writeRatio: number; pauseMs: number };
  sample?: { percent: number; seed: number; fullCopyBelowRows: number };
  mask?: MaskOptions;
  cache?: { refresh: boolean; ttlMs: number };
}

export interface Estimate {
  factor: number;
  sourceRows: number;
  copiedRows: number;
  phases: { label: string; measuredMs: number; estimatedMs: number }[];
  locks: { phase: string; table: string; mode: string; measuredMs: number; estimatedMs: number }[];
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
  thresholds: { maxLockMs: number; maxStatementMs: number; pollMs: number; maxWalBytes: number; maxDiskGrowthBytes: number };
  migrations: string[];
  phases: PhaseResult[];
  locks: LockObservation[];
  statements: StatementObservation[];
  tables: number;
  rows: number;
  copy: { sampledPercent?: number; masked: boolean; cached?: 'hit' | 'built' };
  checks: { name: string; status: 'ok' | 'invalid' | 'broken'; detail?: string }[];
  estimate?: Estimate;
  findings: Finding[];
  verdict: 'pass' | 'fail';
}
