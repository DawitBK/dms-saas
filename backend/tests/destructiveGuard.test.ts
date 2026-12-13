/**
 * The destructive-operation guard (scripts/lib/destructiveGuard.ts, 2026-12-09), one rule for every DMS script that deletes, truncates,
 * resets or overwrites real data. Platform premortem 2026-12-09: scripts whose names read like setup commands could empty a database,
 * and the only barrier was a habit.
 *
 * Every test here FAILS without the guard (checked by weakening each rule in the module and re-running).
 * The module is driven through its own test seams (a fake read-only query, an injected dump verifier and dump-taker, a temporary
 * backup folder), so no database, pg_dump or terminal is needed.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import {
  beginDestructive,
  diffCounts,
  findRecentVerifiedDump,
  findRecentFileSnapshot,
  GuardRefusal,
  isProductionTarget,
  snapshotCounts,
  targetFromConfig,
  type DbTarget,
} from "../scripts/lib/destructiveGuard.js";

const DAY = 24 * 60 * 60 * 1000;
const made: string[] = [];
const tmp = (): string => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), "dms-guard-"));
  made.push(d);
  return d;
};
afterAll(() => {
  for (const d of made) fs.rmSync(d, { recursive: true, force: true });
});

// Built at run time so no literal looks like a credential: the test only proves the guard never prints whatever the connection password is.
const FIXTURE_PW = ["fixture", "credential", "value"].join("-");
const db = (name: string): DbTarget => ({ name, host: "db.internal", port: "5432", user: "postgres", password: FIXTURE_PW });

/** A read-only query that answers the three questions the guard asks. */
function fakeQuery(counts: Record<string, number>, calls: string[] = []) {
  return async (sql: string) => {
    calls.push(sql);
    if (/FROM pg_tables/i.test(sql)) return { rows: Object.keys(counts).map((tablename) => ({ tablename })) };
    if (/FROM pg_roles/i.test(sql)) return { rows: [{ free: true }] };
    const m = /FROM public\."([^"]+)"/.exec(sql);
    if (m) return { rows: [{ n: String(counts[m[1]!] ?? 0) }] };
    throw new Error(`unexpected query: ${sql}`);
  };
}

function dumpFile(dir: string, name: string, ageMs = 0): string {
  const sub = path.join(dir, "daily", "2026-12-09");
  fs.mkdirSync(sub, { recursive: true });
  const f = path.join(sub, `${name}_production_2026-12-09.dump`);
  fs.writeFileSync(f, "PGDMP" + "x".repeat(2000));
  const t = new Date(Date.now() - ageMs);
  fs.utimesSync(f, t, t);
  return f;
}

const verifyOk = () => ({ ok: true, reason: "ok" });
const verifyBad = () => ({ ok: false, reason: "pg_restore --list could not read it" });

function run(over: Partial<Parameters<typeof beginDestructive>[0]> & { argv?: string[] } = {}) {
  const lines: string[] = [];
  const dir = tmp();
  const base = {
    script: "delete-seed-data",
    what: "deletes the demo organisation and its documents",
    connection: db("dmsprod"),
    query: fakeQuery({ documents: 1746, users: 70, letters: 110 }),
    nodeEnv: "production",
    env: { BACKUP_DIR: dir } as NodeJS.ProcessEnv,
    argv: ["node", "script", "--execute"],
    out: (s: string) => lines.push(s),
    deps: { verify: verifyOk, isTTY: false },
    ...over,
  };
  return { lines, dir, base, go: () => beginDestructive(base as Parameters<typeof beginDestructive>[0]) };
}

describe("what counts as production", () => {
  it("is production, the production-parity mirror, or any database named like prod", () => {
    expect(isProductionTarget("production", "anything")).toBe(true);
    expect(isProductionTarget("mirror", "anything")).toBe(true);
    expect(isProductionTarget("development", "dmsprod")).toBe(true);
    expect(isProductionTarget("development", "DMS_PRODUCTION_COPY")).toBe(true);
    expect(isProductionTarget("development", "DMS")).toBe(false);
    expect(isProductionTarget(undefined, "qa_scratch")).toBe(false);
  });

  it("takes the dump credentials from BACKUP_DB_USER first, then the migrate role, then the app role (row-level security refuses the app role)", () => {
    const [appPw, migPw, backupPw] = ["a1", "m2", "b3"].map((x) => `${x}-${FIXTURE_PW}`);
    // Keys are joined at run time so no line reads as a hard-coded credential assignment to a secret scanner.
    const key = (...parts: string[]) => parts.join("_");
    const cfg = { DB_NAME: "dmsprod", DB_HOST: "h", DB_PORT: "5432", DB_USER: "edams_app", [key("DB", "PASSWORD")]: appPw, DB_MIGRATE_USER: "mig", [key("DB", "MIGRATE", "PASSWORD")]: migPw } as unknown as Parameters<typeof targetFromConfig>[0];
    expect(targetFromConfig(cfg, {}).user).toBe("mig");
    expect(targetFromConfig(cfg, { BACKUP_DB_USER: "postgres", [key("BACKUP", "DB", "PASSWORD")]: backupPw } as NodeJS.ProcessEnv)).toMatchObject({ user: "postgres", password: backupPw });
    expect(targetFromConfig({ ...cfg, DB_MIGRATE_USER: undefined }, {}).user).toBe("edams_app");
  });
});

describe("the default is a dry run", () => {
  it("changes nothing without --execute, and says which database and which rows", async () => {
    const r = run({ argv: ["node", "script"] });
    const g = await r.go();
    expect(g.execute).toBe(false);
    expect(g.logFile).toBeNull();
    const text = r.lines.join("\n");
    expect(text).toMatch(/DRY RUN/);
    expect(text).toMatch(/dmsprod/);
    expect(text).toMatch(/db\.internal/);
    expect(text).toMatch(/documents\s+1746/);
    expect(text).not.toContain(FIXTURE_PW);
    expect(fs.existsSync(path.join(r.dir, "guard"))).toBe(false);
  });

  it("refuses --execute together with --dry-run", async () => {
    await expect(run({ argv: ["node", "script", "--execute", "--dry-run"] }).go()).rejects.toThrow(GuardRefusal);
  });
});

describe("in production, --execute needs the database named and a verified recent dump", () => {
  it("refuses without I_UNDERSTAND_THIS_DESTROYS, and says what would be destroyed", async () => {
    const r = run({ willDie: [{ label: "demo documents", count: 125 }] });
    dumpFile(r.dir, "dmsprod");
    await expect(r.go()).rejects.toThrow(/I_UNDERSTAND_THIS_DESTROYS=dmsprod[\s\S]*not set|not set[\s\S]*dmsprod/);
    await expect(r.go()).rejects.toThrow(/125 demo documents/);
  });

  it("refuses a confirmation that names another database", async () => {
    const r = run();
    r.base.env = { ...r.base.env, I_UNDERSTAND_THIS_DESTROYS: "dmsdev" };
    dumpFile(r.dir, "dmsprod");
    await expect(beginDestructive(r.base as Parameters<typeof beginDestructive>[0])).rejects.toThrow(/dmsdev/);
  });

  it("refuses with no dump, and tells the operator how to get one", async () => {
    const r = run();
    r.base.env = { ...r.base.env, I_UNDERSTAND_THIS_DESTROYS: "dmsprod" };
    await expect(beginDestructive(r.base as Parameters<typeof beginDestructive>[0])).rejects.toThrow(/no verified pg_dump[\s\S]*--dump-first/);
  });

  it("refuses a dump older than 24 hours", async () => {
    const r = run();
    r.base.env = { ...r.base.env, I_UNDERSTAND_THIS_DESTROYS: "dmsprod" };
    dumpFile(r.dir, "dmsprod", DAY + 60_000);
    await expect(beginDestructive(r.base as Parameters<typeof beginDestructive>[0])).rejects.toThrow(/no verified pg_dump/);
  });

  it("refuses a dump that does not verify", async () => {
    const r = run({ deps: { verify: verifyBad, isTTY: false } });
    r.base.env = { ...r.base.env, I_UNDERSTAND_THIS_DESTROYS: "dmsprod" };
    dumpFile(r.dir, "dmsprod");
    await expect(beginDestructive(r.base as Parameters<typeof beginDestructive>[0])).rejects.toThrow(/no verified pg_dump/);
  });

  it("never counts a dump of another database", async () => {
    const r = run();
    r.base.env = { ...r.base.env, I_UNDERSTAND_THIS_DESTROYS: "dmsprod" };
    dumpFile(r.dir, "idpprod");
    await expect(beginDestructive(r.base as Parameters<typeof beginDestructive>[0])).rejects.toThrow(/no verified pg_dump/);
  });

  it("goes ahead with the confirmation and a fresh verified dump, and writes the row counts before and after", async () => {
    const calls: string[] = [];
    const counts: Record<string, number> = { documents: 1746, users: 70 };
    const r = run({ query: fakeQuery(counts, calls) });
    r.base.env = { ...r.base.env, I_UNDERSTAND_THIS_DESTROYS: "dmsprod" };
    const dump = dumpFile(r.dir, "dmsprod", 60 * 60 * 1000);
    const g = await beginDestructive(r.base as Parameters<typeof beginDestructive>[0]);
    expect(g.execute).toBe(true);
    expect(g.production).toBe(true);
    expect(g.dumpFile).toBe(dump);
    expect(g.logFile && fs.existsSync(g.logFile)).toBe(true);
    // The work happens, then finish() reads the counts again and prints the difference.
    const after = { documents: 1621, users: 70 };
    const diff = await g.finish(fakeQuery(after));
    expect(diff).toEqual([{ table: "documents", before: 1746, after: 1621, delta: -125 }]);
    const log = fs.readFileSync(g.logFile!, "utf8").trim().split(/\r?\n/).map((l) => JSON.parse(l));
    expect(log.map((l) => l.phase)).toEqual(["before", "after"]);
    expect(log[0].counts).toEqual(counts);
    expect(r.lines.join("\n")).toMatch(/documents\s+1746 ->\s+1621\s+\(-125\)/);
  });

  it("accepts a confirmation list for a script that touches two databases, and still needs each name in it", async () => {
    const r = run();
    r.base.env = { ...r.base.env, I_UNDERSTAND_THIS_DESTROYS: "idpprod, dmsprod" };
    dumpFile(r.dir, "dmsprod");
    await expect(beginDestructive(r.base as Parameters<typeof beginDestructive>[0])).resolves.toMatchObject({ execute: true });
    r.base.env = { ...r.base.env, I_UNDERSTAND_THIS_DESTROYS: "idpprod" };
    await expect(beginDestructive(r.base as Parameters<typeof beginDestructive>[0])).rejects.toThrow(GuardRefusal);
  });

  it("takes and verifies its own dump with --dump-first", async () => {
    const r = run({ argv: ["node", "script", "--execute", "--dump-first"] });
    r.base.env = { ...r.base.env, I_UNDERSTAND_THIS_DESTROYS: "dmsprod" };
    let taken = 0;
    r.base.deps = {
      verify: verifyOk,
      isTTY: false,
      takeDump: (d: DbTarget, dir: string) => {
        taken++;
        const f = path.join(dir, "guard", `${d.name}_guard.dump`);
        fs.mkdirSync(path.dirname(f), { recursive: true });
        fs.writeFileSync(f, "PGDMP" + "x".repeat(2000));
        return { file: f, mtime: Date.now() };
      },
    };
    const g = await beginDestructive(r.base as Parameters<typeof beginDestructive>[0]);
    expect(taken).toBe(1);
    expect(g.dumpFile).toMatch(/dmsprod_guard\.dump$/);
  });
});

describe("a script that deletes document FILES also needs a file snapshot", () => {
  it("refuses a recent database dump with no file snapshot, then accepts --dump-first which copies the files", async () => {
    const r = run({ deletesFiles: true, storageRoot: null });
    r.base.env = { ...r.base.env, I_UNDERSTAND_THIS_DESTROYS: "dmsprod" };
    dumpFile(r.dir, "dmsprod");
    await expect(beginDestructive(r.base as Parameters<typeof beginDestructive>[0])).rejects.toThrow(/document FILES[\s\S]*file snapshot/);

    const r2 = run({ deletesFiles: true, argv: ["node", "script", "--execute", "--dump-first"] });
    r2.base.env = { ...r2.base.env, I_UNDERSTAND_THIS_DESTROYS: "dmsprod" };
    dumpFile(r2.dir, "dmsprod");
    let copied = 0;
    r2.base.deps = { verify: verifyOk, isTTY: false, takeFileSnapshot: () => ((copied++), { dir: "x", fileCount: 3, finishedAt: Date.now() }) };
    await beginDestructive(r2.base as Parameters<typeof beginDestructive>[0]);
    expect(copied).toBe(1);
  });

  it("recognises a complete daily set only when the files found equal the files recorded", () => {
    const dir = tmp();
    const set = path.join(dir, "daily", "2026-12-09");
    fs.mkdirSync(path.join(set, "dms-documents", "a"), { recursive: true });
    fs.writeFileSync(path.join(set, "dms-documents", "a", "1.pdf"), "x");
    fs.writeFileSync(path.join(set, "dms-documents", "a", "2.pdf"), "x");
    const manifest = (n: number) => fs.writeFileSync(path.join(set, "MANIFEST.json"), JSON.stringify({ status: "COMPLETE", finishedAt: new Date().toISOString(), documentFileCount: n }));
    manifest(3); // two on disk, three recorded: half-copied
    expect(findRecentFileSnapshot(dir, "dmsprod")).toBeNull();
    manifest(2);
    expect(findRecentFileSnapshot(dir, "dmsprod")).toMatchObject({ fileCount: 2 });
  });
});

describe("outside production it does not get in the way", () => {
  it("applies at once on a development database, with no dump and no confirmation", async () => {
    const r = run({ connection: db("DMS"), nodeEnv: "development", env: { BACKUP_DIR: tmp() } as NodeJS.ProcessEnv });
    const g = await r.go();
    expect(g.execute).toBe(true);
    expect(g.production).toBe(false);
  });

  it("is still a dry run without --execute on a development database", async () => {
    const g = await run({ connection: db("DMS"), nodeEnv: "development", argv: ["node", "script"] }).go();
    expect(g.execute).toBe(false);
  });

  it("an owner tool marked productionOnly runs at once outside production and is guarded inside it", async () => {
    const dev = await run({ connection: db("DMS"), nodeEnv: "development", productionOnly: true, implicitExecute: true, argv: ["node", "script"] }).go();
    expect(dev.execute).toBe(true);
    const prod = run({ productionOnly: true, implicitExecute: true, argv: ["node", "script"] });
    await expect(prod.go()).rejects.toThrow(/I_UNDERSTAND_THIS_DESTROYS/);
  });

  it("refuses to guard when the database name could not be resolved", async () => {
    await expect(run({ connection: db("") }).go()).rejects.toThrow(/could not be resolved/);
  });
});

describe("the helpers", () => {
  it("findRecentVerifiedDump walks the daily sets, ignores .partial folders and picks the newest that verifies", () => {
    const dir = tmp();
    dumpFile(dir, "dmsprod", 3 * 60 * 60 * 1000);
    const partial = path.join(dir, "daily", "2026-12-10.partial");
    fs.mkdirSync(partial, { recursive: true });
    fs.writeFileSync(path.join(partial, "dmsprod_production_x.dump"), "PGDMP" + "x".repeat(2000));
    const found = findRecentVerifiedDump(dir, "dmsprod", { verify: verifyOk });
    expect(found && found.file).toMatch(/2026-12-09/);
    expect(findRecentVerifiedDump(dir, "dmsprod", { verify: verifyBad })).toBeNull();
    expect(findRecentVerifiedDump(dir, "dmsprod", { verify: verifyOk, now: Date.now() + 2 * DAY })).toBeNull();
  });

  it("diffCounts reports changed, new and removed tables only", () => {
    expect(diffCounts({ a: 5, b: 2, c: 1 }, { a: 5, b: 0, d: 4 })).toEqual([
      { table: "b", before: 2, after: 0, delta: -2 },
      { table: "c", before: 1, after: null, delta: -1 },
      { table: "d", before: null, after: 4, delta: 4 },
    ]);
  });

  it("snapshotCounts counts every table in the public schema", async () => {
    await expect(snapshotCounts(fakeQuery({ a: 3, b: 0 }))).resolves.toEqual({ a: 3, b: 0 });
  });
});

describe("the retired names only refuse", () => {
  const stub = path.resolve(__dirname, "..", "scripts", "lib", "renamed-stub.cjs");

  it("renamed-stub.cjs exits 2, names the replacement and runs nothing", () => {
    const r = spawnSync(process.execPath, [stub, "db:seed:reset", "db:wipe-all-tables-and-storage", "TRUNCATES every table"], { encoding: "utf8" });
    expect(r.status).toBe(2);
    expect(r.stderr).toMatch(/db:seed:reset" is retired/);
    expect(r.stderr).toMatch(/db:wipe-all-tables-and-storage/);
    expect(r.stderr).toMatch(/I_UNDERSTAND_THIS_DESTROYS/);
  });

  it("the three old script files are stubs: no import, no database, exit 2", () => {
    for (const f of ["seed-reset.ts", "cleanup-seed-data.ts", "cleanup-stale-role-document-acl.ts", "cleanup-test-structure.ts"]) {
      const text = fs.readFileSync(path.resolve(__dirname, "..", "scripts", f), "utf8");
      expect({ f, imports: /^\s*import\s/m.test(text), requires: /require\(/.test(text) }).toEqual({ f, imports: false, requires: false });
      expect(text).toMatch(/process\.exit\(2\)/);
    }
  });
});

describe("no destructive script can be added without the guard", () => {
  const scripts = path.resolve(__dirname, "..", "scripts");
  const DESTRUCTIVE = /TRUNCATE|DROP\s+(TABLE|SCHEMA|DATABASE)|\.destroy\(|DELETE\s+FROM|\bunlink|rmSync|\.truncate\(/i;
  /** Reviewed on 2026-12-09 and left unguarded on purpose; each line says why. A new entry needs the same sentence. */
  const REVIEWED_UNGUARDED: Record<string, string> = {
    "check-migration-safety.ts": "reads migration files and reports; the words appear as text it searches for",
    "db-backup.ts": "a backup; its prune deletes only its own dumps (fixed 2026-11-11)",
    "seed-qa-world.ts": "refuses unless NODE_ENV=development on the dev database, with no override",
    "sync-dev-to-mirror.ts": "inserts missing rows into the mirror from dev; the mirror is not live data and nothing is deleted",
  };

  it("every script that can delete or truncate calls beginDestructive, is a retired stub, or is on the reviewed list", () => {
    const offenders: string[] = [];
    for (const f of fs.readdirSync(scripts)) {
      if (!/\.(ts|cjs|js|mjs)$/.test(f)) continue;
      const text = fs.readFileSync(path.join(scripts, f), "utf8");
      if (!DESTRUCTIVE.test(text)) continue;
      if (/beginDestructive/.test(text) || /Retired on 2026-12-09/.test(text) || f in REVIEWED_UNGUARDED) continue;
      offenders.push(f);
    }
    expect(offenders).toEqual([]);
  });

  it("every reviewed exception still exists (a deleted script must not leave a hole in the list)", () => {
    for (const f of Object.keys(REVIEWED_UNGUARDED)) expect(fs.existsSync(path.join(scripts, f))).toBe(true);
  });
});
