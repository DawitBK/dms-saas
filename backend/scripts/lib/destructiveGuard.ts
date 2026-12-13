/**
 * The destructive-operation guard (2026-12-09). One rule for every DMS script that deletes, truncates, resets or overwrites real data.
 * SSO, GMS and DCC use the same names and the same sequence, so an operator learns it once.
 *
 *   1. DRY RUN is the default. `--execute` applies. (`--dry-run` is accepted and means the default.)
 *   2. In production (NODE_ENV production or mirror, or a database whose name contains "prod") `--execute` is refused unless
 *      I_UNDERSTAND_THIS_DESTROYS equals the database name the script actually resolved. A script that touches two databases
 *      takes the names comma-separated; each name must be in the list.
 *   3. In production `--execute` is also refused unless a VERIFIED pg_dump of that database, newer than 24 hours, is in the backup folder
 *      (BACKUP_DIR; default B:\EXAMPLECORP-BACKUP when it exists, else DMS\backups), or the operator passed `--dump-first`: the guard then
 *      takes one itself (into BACKUP_DIR\guard) and verifies it. "Verified" = more than 1 KB, the custom-format header "PGDMP",
 *      `pg_restore --list` exits 0, AND the archive says it is a dump of THIS database (a dump of another database never counts).
 *      DMS also keeps document FILES on disk. A script that deletes files (`deletesFiles: true`) is refused in production without a file
 *      snapshot of the same age: the `dms-documents` folder of a complete daily set, or one `--dump-first` copies itself.
 *   4. A before and after row count of EVERY table is written to a log file next to the dump
 *      (<script>_<database>_<time>.counts.log) and the difference is printed at the end.
 *   5. Before anything is applied the guard prints the database, the host and the row counts (and, when the script knows it, the counts that
 *      will die); at a terminal in production the operator must also type the database name.
 *
 * Why DMS needs the extra care: row-level security is FORCED on the tables, so `pg_dump` as the application role `edams_app` is refused
 * (CLAUDE.md, "pg_dump as edams_app is refused"). Dumps and counts therefore use BACKUP_DB_USER / BACKUP_DB_PASSWORD when set, else
 * DB_MIGRATE_USER / DB_MIGRATE_PASSWORD, else DB_USER. If the counts come from a role that RLS narrows, the guard says so instead of
 * printing zeros as if they were facts.
 *
 * Nothing here ever prints a password. A test that FAILS without this module: tests/destructiveGuard.test.ts (units) and
 * tests/destructiveScripts.test.ts (the real scripts in child processes against throw-away databases).
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { Client } from 'pg';

export const CONFIRM_VAR = 'I_UNDERSTAND_THIS_DESTROYS';
export const MAX_DUMP_AGE_MS = 24 * 60 * 60 * 1000;
const MIN_DUMP_BYTES = 1024;

export class GuardRefusal extends Error {
  exitCode: number;
  constructor(message: string, exitCode = 2) {
    super(message);
    this.name = 'GuardRefusal';
    this.exitCode = exitCode;
  }
}

export interface DbTarget {
  name: string;
  host: string;
  port: string;
  user: string;
  password: string;
}

type Env = NodeJS.ProcessEnv;
type Query = (sql: string) => Promise<{ rows: any[] }>;

/** The database a script resolved from its config, with the credentials a DUMP and a row count need (see the header). */
export function targetFromConfig(cfg: { DB_NAME: unknown; DB_HOST: unknown; DB_PORT: unknown; DB_USER: unknown; DB_PASSWORD: unknown; DB_MIGRATE_USER?: unknown; DB_MIGRATE_PASSWORD?: unknown }, env: Env = process.env): DbTarget {
  const backupUser = env.BACKUP_DB_USER || '';
  const migrateUser = cfg.DB_MIGRATE_USER ? String(cfg.DB_MIGRATE_USER) : '';
  const user = backupUser || migrateUser || String(cfg.DB_USER);
  const password = backupUser ? env.BACKUP_DB_PASSWORD || '' : migrateUser ? String(cfg.DB_MIGRATE_PASSWORD ?? '') : String(cfg.DB_PASSWORD ?? '');
  return { name: String(cfg.DB_NAME), host: String(cfg.DB_HOST || 'localhost'), port: String(cfg.DB_PORT || '5432'), user, password };
}

/** Production-like: the live server and the production-parity mirror (NODE_ENV production or mirror), or any database named *prod*. */
export function isProductionTarget(nodeEnv: string | undefined, dbName: string): boolean {
  return nodeEnv === 'production' || nodeEnv === 'mirror' || /prod/i.test(String(dbName));
}

export function defaultBackupDir(env: Env = process.env, platform: string = process.platform, exists: (p: string) => boolean = fs.existsSync): string {
  if (env.BACKUP_DIR) return env.BACKUP_DIR;
  const live = 'B:\\EXAMPLECORP-BACKUP';
  if (platform === 'win32' && exists(live)) return live;
  // DMS\backups, where db-backup.ts writes. Found from the working directory (every npm script runs in DMS\backend; a run from the repo root works too)
  // rather than from this file's own URL: that needs import.meta, which the CommonJS test runner refuses to compile.
  const here = process.cwd();
  const root = path.basename(here).toLowerCase() === 'backend' ? path.dirname(here) : here;
  return path.resolve(root, 'backups');
}

export function findPgBinary(name: string, env: Env = process.env): string | null {
  const exe = process.platform === 'win32' ? `${name}.exe` : name;
  if (env.PG_BIN_DIR) {
    const p = path.join(env.PG_BIN_DIR, exe);
    if (fs.existsSync(p)) return p;
  }
  for (const dir of String(env.PATH || env.Path || '').split(path.delimiter)) {
    if (dir && fs.existsSync(path.join(dir, exe))) return path.join(dir, exe);
  }
  if (process.platform === 'win32') {
    for (const v of [18, 17, 16, 15]) {
      const p = `C:\\Program Files\\PostgreSQL\\${v}\\bin\\${exe}`;
      if (fs.existsSync(p)) return p;
    }
  }
  return null;
}

export interface Verdict {
  ok: boolean;
  reason: string;
}
export type VerifyFn = (file: string, dbName: string, env?: Env) => Verdict;

/** Non-empty, custom-format header, readable by pg_restore, and made from the database named `dbName`. */
export const verifyDump: VerifyFn = (file, dbName, env = process.env) => {
  let st: fs.Stats;
  try {
    st = fs.statSync(file);
  } catch {
    return { ok: false, reason: 'the file is missing' };
  }
  if (st.size < MIN_DUMP_BYTES) return { ok: false, reason: `only ${st.size} bytes` };
  const fd = fs.openSync(file, 'r');
  const head = Buffer.alloc(5);
  try {
    fs.readSync(fd, head, 0, 5, 0);
  } finally {
    fs.closeSync(fd);
  }
  if (head.toString('latin1') !== 'PGDMP') return { ok: false, reason: 'not a pg_dump custom-format file' };
  const restore = findPgBinary('pg_restore', env);
  if (!restore) return { ok: false, reason: 'pg_restore was not found, so the dump cannot be verified (set PG_BIN_DIR)' };
  const r = spawnSync(restore, ['--list', file], { encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 });
  if (r.status !== 0) return { ok: false, reason: 'pg_restore --list could not read it' };
  const m = /^;\s*dbname:\s*(.+)$/im.exec(String(r.stdout));
  if (m && m[1]!.trim() !== dbName) return { ok: false, reason: `it is a dump of "${m[1]!.trim()}", not of "${dbName}"` };
  return { ok: true, reason: 'ok' };
};

function* walk(dir: string, depth: number): Generator<string> {
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const e of entries) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) {
      if (depth > 0 && !/\.partial$/i.test(e.name)) yield* walk(p, depth - 1);
    } else yield p;
  }
}

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

export interface Found {
  file: string;
  mtime: number;
}

/** The newest dump of `dbName` under `dir` (daily\<date>\<system>\, guard\, or flat) that is under 24 hours old and verifies, else null. */
export function findRecentVerifiedDump(dir: string, dbName: string, o: { now?: number; verify?: VerifyFn; env?: Env } = {}): Found | null {
  const { now = Date.now(), verify = verifyDump, env = process.env } = o;
  const re = new RegExp(`^${escapeRe(dbName)}_.*\\.dump$`, 'i');
  const candidates: Found[] = [];
  for (const f of walk(dir, 4)) {
    if (!re.test(path.basename(f))) continue;
    try {
      candidates.push({ file: f, mtime: fs.statSync(f).mtimeMs });
    } catch {
      /* vanished */
    }
  }
  candidates.sort((a, b) => b.mtime - a.mtime);
  for (const c of candidates) {
    if (now - c.mtime > MAX_DUMP_AGE_MS) return null; // newest first: every later one is older still
    if (verify(c.file, dbName, env).ok) return c;
  }
  return null;
}

export function takeDump(db: DbTarget, dir: string, o: { env?: Env; verify?: VerifyFn; now?: number } = {}): Found {
  const { env = process.env, verify = verifyDump, now = Date.now() } = o;
  const pgDump = findPgBinary('pg_dump', env);
  if (!pgDump) throw new GuardRefusal('--dump-first needs pg_dump and it was not found (set PG_BIN_DIR to the PostgreSQL bin folder). Nothing was changed.');
  const outDir = path.join(dir, 'guard');
  fs.mkdirSync(outDir, { recursive: true });
  const stamp = new Date(now).toISOString().replace(/[:.]/g, '-').slice(0, 19);
  const file = path.join(outDir, `${db.name}_guard_${stamp}.dump`);
  const part = `${file}.part`;
  const r = spawnSync(pgDump, ['--format=custom', '--compress=6', '-h', db.host, '-p', db.port, '-U', db.user, '-d', db.name, '-f', part], {
    env: { ...env, PGPASSWORD: db.password }, encoding: 'utf8',
  });
  if (r.status !== 0) {
    try { fs.unlinkSync(part); } catch { /* none */ }
    const why = String(r.stderr || '').trim().split('\n')[0] || `exit ${r.status}`;
    const rls = /row-level security/i.test(why) ? ' DMS forces row-level security, so the dump must run as a role that bypasses it: set BACKUP_DB_USER and BACKUP_DB_PASSWORD (the postgres user).' : '';
    throw new GuardRefusal(`pg_dump of "${db.name}" failed (${why}).${rls} Nothing was changed.`);
  }
  fs.renameSync(part, file);
  const v = verify(file, db.name, env);
  if (!v.ok) throw new GuardRefusal(`The dump just taken (${file}) did not verify: ${v.reason}. Nothing was changed.`);
  return { file, mtime: now };
}

// --------------------------------------------------------------------------------------------- document files

export interface FileSnapshot {
  dir: string;
  fileCount: number;
  finishedAt: number;
}

function countFiles(dir: string): number {
  let n = 0;
  for (const _ of walk(dir, 64)) n++;
  return n;
}

function readJson(file: string): any | null {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
  } catch {
    return null;
  }
}

/**
 * A snapshot of the DOCUMENT FILES newer than 24 hours: the `dms-documents` folder of a COMPLETE daily set (deploy\backup-all.ps1 writes MANIFEST.json with
 * documentFileCount and finishedAt), or one the guard copied itself (guard\<db>_files_<stamp>\ with SNAPSHOT.json). The number of files found must equal
 * the number recorded, so a half-copied folder never counts.
 */
export function findRecentFileSnapshot(dir: string, dbName: string, o: { now?: number } = {}): FileSnapshot | null {
  const now = o.now ?? Date.now();
  const found: FileSnapshot[] = [];
  const daily = path.join(dir, 'daily');
  let sets: fs.Dirent[] = [];
  try { sets = fs.readdirSync(daily, { withFileTypes: true }); } catch { /* no daily sets */ }
  for (const s of sets) {
    if (!s.isDirectory() || /\.partial$/i.test(s.name)) continue;
    const m = readJson(path.join(daily, s.name, 'MANIFEST.json'));
    const docs = path.join(daily, s.name, 'dms-documents');
    if (!m || m.status !== 'COMPLETE' || !fs.existsSync(docs)) continue;
    const at = Date.parse(m.finishedAt);
    const want = Number(m.documentFileCount);
    if (!Number.isFinite(at) || !Number.isFinite(want) || want < 0) continue;
    if (countFiles(docs) !== want) continue;
    found.push({ dir: docs, fileCount: want, finishedAt: at });
  }
  const guardDir = path.join(dir, 'guard');
  let own: fs.Dirent[] = [];
  try { own = fs.readdirSync(guardDir, { withFileTypes: true }); } catch { /* none */ }
  for (const s of own) {
    if (!s.isDirectory() || !s.name.startsWith(`${dbName}_files_`)) continue;
    const m = readJson(path.join(guardDir, s.name, 'SNAPSHOT.json'));
    const files = path.join(guardDir, s.name, 'files');
    if (!m || m.status !== 'COMPLETE' || !fs.existsSync(files)) continue;
    const at = Date.parse(m.finishedAt);
    if (!Number.isFinite(at) || countFiles(files) !== Number(m.fileCount)) continue;
    found.push({ dir: files, fileCount: Number(m.fileCount), finishedAt: at });
  }
  found.sort((a, b) => b.finishedAt - a.finishedAt);
  const newest = found[0];
  return newest && now - newest.finishedAt <= MAX_DUMP_AGE_MS ? newest : null;
}

/** Copies the document store into guard\<db>_files_<stamp>\files and seals it with SNAPSHOT.json. Local disk only. */
export function takeFileSnapshot(dbName: string, storageRoot: string | null, dir: string, o: { now?: number } = {}): FileSnapshot {
  const now = o.now ?? Date.now();
  if (!storageRoot) throw new GuardRefusal('--dump-first cannot copy the document files: the storage driver is not the local disk (STORAGE_DRIVER=minio). Take a storage backup first (npm run storage:backup:prod or deploy\\backup-all.ps1). Nothing was changed.');
  if (!fs.existsSync(storageRoot)) throw new GuardRefusal(`The document store ${storageRoot} does not exist, so it cannot be snapshotted. Nothing was changed.`);
  const stamp = new Date(now).toISOString().replace(/[:.]/g, '-').slice(0, 19);
  const base = path.join(dir, 'guard', `${dbName}_files_${stamp}`);
  const files = path.join(base, 'files');
  fs.mkdirSync(files, { recursive: true });
  fs.cpSync(storageRoot, files, { recursive: true });
  const fileCount = countFiles(files);
  const expected = countFiles(storageRoot);
  if (fileCount !== expected) throw new GuardRefusal(`The file snapshot is incomplete (${fileCount} of ${expected} files copied). Nothing was changed.`);
  fs.writeFileSync(path.join(base, 'SNAPSHOT.json'), JSON.stringify({ status: 'COMPLETE', database: dbName, source: storageRoot, fileCount, finishedAt: new Date().toISOString() }) + os.EOL);
  return { dir: files, fileCount, finishedAt: Date.now() };
}

// --------------------------------------------------------------------------------------------- counts

const qi = (t: string) => `"${String(t).replace(/"/g, '""')}"`;

/** { table: rowCount } for every ordinary table in the public schema. */
export async function snapshotCounts(query: Query): Promise<Record<string, number>> {
  const { rows } = await query(`SELECT tablename FROM pg_tables WHERE schemaname = 'public' ORDER BY tablename`);
  const out: Record<string, number> = {};
  for (const r of rows) {
    const c = await query(`SELECT count(*)::text AS n FROM public.${qi(r.tablename)}`);
    out[r.tablename] = Number(c.rows[0].n);
  }
  return out;
}

export interface CountDiff {
  table: string;
  before: number | null;
  after: number | null;
  delta: number;
}

export function diffCounts(before: Record<string, number>, after: Record<string, number>): CountDiff[] {
  const names = [...new Set([...Object.keys(before), ...Object.keys(after)])].sort();
  return names
    .map((t) => ({ table: t, before: before[t] ?? null, after: after[t] ?? null, delta: (after[t] ?? 0) - (before[t] ?? 0) }))
    .filter((d) => d.delta !== 0 || d.before === null || d.after === null);
}

function askTyped(question: string): Promise<string> {
  return new Promise((resolve) => {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    rl.question(question, (a) => {
      rl.close();
      resolve(a.trim());
    });
  });
}

// --------------------------------------------------------------------------------------------- the guard

export interface BeginOptions {
  /** Short name, used in the log file name. */
  script: string;
  /** One sentence: what dies. */
  what: string;
  connection: DbTarget;
  /** Read-only queries on that database. Default: the guard opens its own connection with `connection`. */
  query?: Query;
  /** The counts the script itself knows will die (shown in the confirmation text and in a refusal). */
  willDie?: { label: string; count: number }[];
  /** The script deletes document FILES: production then also needs a file snapshot of the same age. */
  deletesFiles?: boolean;
  /** The local document store (needed for --dump-first together with deletesFiles). null when the driver is not local disk. */
  storageRoot?: string | null;
  /** For an interactive owner tool that has no --execute: a refusal still applies in production, and it runs once the checks pass. */
  implicitExecute?: boolean;
  /** Only risky in production-like targets (an owner tool that is already interactive): elsewhere it runs at once with no counts and no log. */
  productionOnly?: boolean;
  argv?: string[];
  env?: Env;
  nodeEnv?: string;
  out?: (s: string) => void;
  /** Test seams. */
  deps?: {
    verify?: VerifyFn;
    confirm?: (q: string) => Promise<string>;
    isTTY?: boolean;
    now?: number;
    takeDump?: (db: DbTarget, dir: string) => Found;
    takeFileSnapshot?: (db: DbTarget, dir: string) => FileSnapshot;
  };
}

export interface Guard {
  execute: boolean;
  production: boolean;
  db: DbTarget;
  dumpFile: string | null;
  logFile: string | null;
  before: Record<string, number> | null;
  /** Writes the after-counts to the log and prints the difference. Call it after the work, in the same process. */
  finish: (queryAfter?: Query) => Promise<CountDiff[]>;
}

async function withQuery<T>(db: DbTarget, supplied: Query | undefined, fn: (q: Query) => Promise<T>): Promise<T> {
  if (supplied) return fn(supplied);
  const c = new Client({ host: db.host, port: Number(db.port), database: db.name, user: db.user, password: db.password || undefined });
  await c.connect();
  try {
    return await fn((sql) => c.query(sql));
  } finally {
    await c.end().catch(() => undefined);
  }
}

/**
 * Starts a guarded operation. Call it BEFORE the first write.
 * Returns { execute, ... }; when execute is false the caller must write nothing (the dry run).
 * Throws GuardRefusal (exit code 2) for every refusal; wrap main in runGuarded() to turn that into a printed message.
 */
export async function beginDestructive(opts: BeginOptions): Promise<Guard> {
  const argv = opts.argv ?? process.argv;
  const env = opts.env ?? process.env;
  const out = opts.out ?? ((s: string) => console.log(s));
  const nodeEnv = opts.nodeEnv ?? env.NODE_ENV ?? 'development';
  const deps = { verify: verifyDump, confirm: askTyped, isTTY: Boolean(process.stdin.isTTY), now: Date.now(), ...(opts.deps ?? {}) };
  const db = opts.connection;
  if (!db || !db.name) throw new GuardRefusal('The database name could not be resolved, so the operation cannot be guarded. Nothing was changed.');
  const production = isProductionTarget(nodeEnv, db.name);

  if (opts.productionOnly && !production) {
    return { execute: true, production, db, dumpFile: null, logFile: null, before: null, finish: async () => [] };
  }

  const wantsExecute = opts.implicitExecute ? true : argv.includes('--execute');
  if (argv.includes('--execute') && argv.includes('--dry-run')) throw new GuardRefusal('--execute and --dry-run were both given. Choose one. Nothing was changed.');
  const dumpFirst = argv.includes('--dump-first');

  const before = await withQuery(db, opts.query, snapshotCounts);
  const nonEmpty = Object.entries(before).filter(([, n]) => n > 0);
  const rls = await withQuery(db, opts.query, async (q) => {
    const r = await q(`SELECT (rolsuper OR rolbypassrls) AS free FROM pg_roles WHERE rolname = current_user`);
    return r.rows[0] ? !r.rows[0].free : false;
  }).catch(() => false);

  out('');
  out(`  GUARD  ${opts.script}: ${opts.what}`);
  out(`  database: ${db.name}   host: ${db.host}:${db.port}   NODE_ENV: ${nodeEnv}${production ? '   (production-like)' : ''}`);
  if (rls) out('  WARNING: the connection role is subject to row-level security, so the counts below may be smaller than the real ones (use BACKUP_DB_USER for exact counts).');
  out(`  rows now (${nonEmpty.length} of ${Object.keys(before).length} tables hold data):`);
  for (const [t, n] of nonEmpty) out(`    ${t.padEnd(44)} ${String(n).padStart(9)}`);
  if (opts.willDie && opts.willDie.length) {
    out('  that will die:');
    for (const w of opts.willDie) out(`    ${w.label.padEnd(44)} ${String(w.count).padStart(9)}`);
  }

  if (!wantsExecute) {
    out('');
    out('  DRY RUN (the default). Nothing was changed. Add --execute to apply.');
    return { execute: false, production, db, dumpFile: null, logFile: null, before, finish: async () => [] };
  }

  const dir = defaultBackupDir(env);
  const diedText = (opts.willDie ?? []).map((w) => `${w.count} ${w.label}`).join(', ');
  let dump: Found | null = null;
  let snapshot: FileSnapshot | null = null;

  if (production) {
    const named = String(env[CONFIRM_VAR] ?? '').split(',').map((s) => s.trim()).filter(Boolean);
    if (!named.includes(db.name)) {
      throw new GuardRefusal(
        `Refusing to change "${db.name}" on ${db.host}:${db.port} in production${diedText ? ` (that would destroy: ${diedText})` : ''} without ${CONFIRM_VAR}=${db.name} ` +
        `(it must equal the database name this run resolved${named.length ? `; it is "${String(env[CONFIRM_VAR])}"` : '; it is not set'}). Nothing was changed.`);
    }
    dump = findRecentVerifiedDump(dir, db.name, { now: deps.now, verify: deps.verify, env });
    if (!dump) {
      if (!dumpFirst) {
        throw new GuardRefusal(
          `Refusing: no verified pg_dump of "${db.name}" newer than 24 hours was found under ${dir}. Take one (deploy\\backup-all.ps1) or add --dump-first so this run takes and verifies one itself. Nothing was changed.`);
      }
      out(`  --dump-first: taking a dump of ${db.name} into ${path.join(dir, 'guard')} ...`);
      dump = deps.takeDump ? deps.takeDump(db, dir) : takeDump(db, dir, { env, verify: deps.verify, now: deps.now });
    }
    out(`  verified dump: ${dump.file}`);
    if (opts.deletesFiles) {
      snapshot = findRecentFileSnapshot(dir, db.name, { now: deps.now });
      if (!snapshot) {
        if (!dumpFirst) {
          throw new GuardRefusal(
            `Refusing: this operation deletes document FILES and no file snapshot newer than 24 hours was found under ${dir} (the dms-documents folder of a complete daily set). ` +
            'Take one (deploy\\backup-all.ps1) or add --dump-first so this run copies the files itself. Nothing was changed.');
        }
        out(`  --dump-first: copying the document files into ${path.join(dir, 'guard')} ...`);
        snapshot = deps.takeFileSnapshot ? deps.takeFileSnapshot(db, dir) : takeFileSnapshot(db.name, opts.storageRoot ?? null, dir, { now: deps.now });
      }
      out(`  verified file snapshot: ${snapshot.dir} (${snapshot.fileCount} files)`);
    }
    if (deps.isTTY) {
      const typed = await deps.confirm(`  About to change "${db.name}" on ${db.host}:${db.port}${diedText ? ` (destroys: ${diedText})` : ''}. Type the database name to continue: `);
      if (typed !== db.name) throw new GuardRefusal('The name typed does not match. Nothing was changed.');
    }
  } else if (dumpFirst) {
    out(`  --dump-first: taking a dump of ${db.name} into ${path.join(dir, 'guard')} ...`);
    dump = deps.takeDump ? deps.takeDump(db, dir) : takeDump(db, dir, { env, verify: deps.verify, now: deps.now });
    out(`  verified dump: ${dump.file}`);
  }

  const logDir = dump ? path.dirname(dump.file) : path.join(dir, 'guard');
  fs.mkdirSync(logDir, { recursive: true });
  const stamp = new Date(deps.now).toISOString().replace(/[:.]/g, '-').slice(0, 19);
  const logFile = path.join(logDir, `${opts.script}_${db.name}_${stamp}.counts.log`);
  fs.writeFileSync(logFile, JSON.stringify({
    phase: 'before', at: new Date(deps.now).toISOString(), script: opts.script, database: db.name, host: db.host,
    dump: dump ? dump.file : null, files: snapshot ? snapshot.dir : null, counts: before,
  }) + os.EOL);
  out(`  row-count log: ${logFile}`);
  out('  EXECUTING.');

  return {
    execute: true, production, db, dumpFile: dump ? dump.file : null, logFile, before,
    async finish(queryAfter?: Query) {
      const after = await withQuery(db, queryAfter ?? opts.query, snapshotCounts);
      const diff = diffCounts(before, after);
      fs.appendFileSync(logFile, JSON.stringify({ phase: 'after', at: new Date().toISOString(), counts: after, changed: diff }) + os.EOL);
      out('');
      out(`  ROW COUNTS BEFORE -> AFTER (${diff.length ? diff.length + ' table(s) changed' : 'no table changed'}), log: ${logFile}`);
      for (const d of diff) out(`    ${d.table.padEnd(44)} ${String(d.before).padStart(9)} -> ${String(d.after).padStart(9)}  (${d.delta > 0 ? '+' : ''}${d.delta})`);
      return diff;
    },
  };
}

/** Wraps a script's main(): a refusal prints its message and exits 2; anything else prints and exits 1. */
export function runGuarded(main: () => Promise<unknown>): void {
  Promise.resolve()
    .then(main)
    .then(
      () => process.exit(0),
      (e: unknown) => {
        if (e instanceof GuardRefusal || (e as { name?: string } | null)?.name === 'GuardRefusal') {
          console.error(`\n  ${(e as GuardRefusal).message}\n`);
          process.exit((e as GuardRefusal).exitCode || 2);
        }
        console.error(e instanceof Error ? (process.env.DEBUG_GUARD ? e.stack : e.message) : e);
        process.exit(1);
      },
    );
}

/** Same guard for a script that has no `--execute`: the flag is the whole act (the old `--fix`). Normalises argv so one rule reads it. */
export function argvWithExecuteAliases(argv: string[], aliases: string[] = ['--fix']): string[] {
  return argv.some((a) => aliases.includes(a)) && !argv.includes('--execute') ? [...argv, '--execute'] : argv;
}
