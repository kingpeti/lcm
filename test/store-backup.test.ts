import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Command } from "commander";
import { registerBackupCommand } from "../src/cli/backup.js";
import { backupStores } from "../src/store-backup.js";
import { createLcmPaths, type LcmPaths } from "../src/lcm-paths.js";
import { projectDbPath } from "../src/daemon/project.js";
import { groupIndexPath } from "../src/daemon/project-group.js";
import { eventsDbPath } from "../src/db/events-path.js";
import { checkStaleProjectStores } from "../src/doctor/store-hygiene.js";

const freeSpace = vi.hoisted(() => ({ bytes: undefined as number | undefined }));
const manifestWrite = vi.hoisted(() => ({ fails: false }));
vi.mock("node:fs", async (original) => {
  const actual = await original<typeof import("node:fs")>();
  return {
    ...actual,
    statfsSync: (...args: Parameters<typeof actual.statfsSync>) => {
      const stats = actual.statfsSync(...args);
      return freeSpace.bytes === undefined ? stats : { ...stats, bavail: freeSpace.bytes, bsize: 1 };
    },
    writeFileSync: (...args: Parameters<typeof actual.writeFileSync>) => {
      if (manifestWrite.fails && String(args[0]).endsWith("manifest.json.tmp")) throw new Error("ENOSPC: no space left on device, write");
      return actual.writeFileSync(...args);
    },
  };
});

const damagedCopy = vi.hoisted(() => ({ path: undefined as string | undefined }));
vi.mock("../src/db/connection.js", async (original) => {
  const actual = await original<typeof import("../src/db/connection.js")>();
  return {
    ...actual,
    openStandaloneLcmConnection: (...args: Parameters<typeof actual.openStandaloneLcmConnection>) => {
      const db = actual.openStandaloneLcmConnection(...args);
      if (args[0] === damagedCopy.path) {
        const prepare = db.prepare.bind(db);
        db.prepare = (sql: string) => prepare(sql === "PRAGMA integrity_check" ? "SELECT 'row 1 missing from index' AS integrity_check" : sql);
      }
      return db;
    },
  };
});

const platform = process.platform;
let root: string;
let paths: LcmPaths;
let cwd: string;
let open: DatabaseSync[];

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "lcm-backup-"));
  paths = createLcmPaths(join(root, "home"));
  cwd = join(root, "checkout");
  mkdirSync(cwd);
  open = [];
});
afterEach(() => {
  freeSpace.bytes = undefined;
  manifestWrite.fails = false;
  damagedCopy.path = undefined;
  vi.restoreAllMocks();
  process.exitCode = undefined;
  Object.defineProperty(process, "platform", { value: platform, writable: true });
  vi.unstubAllEnvs();
  for (const db of open) db.close();
  rmSync(root, { recursive: true, force: true });
});

/** A WAL database whose committed rows stay in the write-ahead log while the handle is open. */
function database(path: string, rows: string[]): DatabaseSync {
  mkdirSync(resolve(path, ".."), { recursive: true });
  const db = new DatabaseSync(path);
  open.push(db);
  db.exec("PRAGMA journal_mode = WAL; PRAGMA wal_autocheckpoint = 0; CREATE TABLE notes (body TEXT); CREATE VIRTUAL TABLE notes_fts USING fts5(body)");
  for (const body of rows) db.prepare("INSERT INTO notes (body) VALUES (?)").run(body);
  return db;
}

function bodies(path: string): string[] {
  const copy = new DatabaseSync(path, { readOnly: true });
  try {
    return (copy.prepare("SELECT body FROM notes ORDER BY rowid").all() as { body: string }[]).map((row) => row.body);
  } finally {
    copy.close();
  }
}

const sha = (path: string): string => createHash("sha256").update(readFileSync(path)).digest("hex");

describe("lcm backup", () => {
  it("copies committed rows, write-ahead log included, and leaves out an uncommitted write", () => {
    const writer = database(projectDbPath(cwd, paths), ["committed"]);
    writer.exec("BEGIN; INSERT INTO notes (body) VALUES ('uncommitted')");

    const result = backupStores(paths, { scope: { cwd } });
    writer.exec("ROLLBACK");

    expect(result.failures).toEqual([]);
    expect(bodies(join(result.outDir, result.copies[0].path))).toEqual(["committed"]);
  });

  it("refuses an existing directory and writes nothing into it", () => {
    database(projectDbPath(cwd, paths), ["committed"]);
    const out = join(root, "taken");
    mkdirSync(out);

    expect(() => backupStores(paths, { scope: { cwd }, out })).toThrow(/already exists/);
    expect(readdirSync(out)).toEqual([]);
  });

  it("mirrors the lcm home and records each copy's size, source and row counts in the manifest", () => {
    database(projectDbPath(cwd, paths), ["one", "two"]);
    database(eventsDbPath(cwd, paths), ["event"]);
    database(groupIndexPath(paths), []);
    const now = new Date("2026-11-30T10:11:12.345Z");

    const result = backupStores(paths, { scope: { all: true }, now });

    expect(result.outDir).toBe(join(paths.home, "backups", "2026-11-30T10-11-12-345Z"));
    const relative = (path: string) => path.slice(paths.home.length + 1);
    expect(result.copies.map((copy) => copy.path).sort())
      .toEqual([projectDbPath(cwd, paths), eventsDbPath(cwd, paths), groupIndexPath(paths)].map(relative).sort());
    for (const copy of result.copies) {
      const target = join(result.outDir, copy.path);
      expect(copy.source).toBe(join(paths.home, copy.path));
      expect(copy.bytes).toBe(readFileSync(target).length);
      expect(copy.rows).toEqual({ notes: bodies(target).length });
    }
    expect(result.copies.find((copy) => copy.source === projectDbPath(cwd, paths))?.rows).toEqual({ notes: 2 });
    const manifest = JSON.parse(readFileSync(join(result.outDir, "manifest.json"), "utf8"));
    expect(manifest).toMatchObject({ createdAt: now.toISOString(), lcmHome: paths.home, scope: { all: true } });
    expect(manifest.databases).toEqual(result.copies);
  });

  it("refuses before writing when the free space cannot hold the copies", () => {
    database(projectDbPath(cwd, paths), ["committed"]);
    freeSpace.bytes = 0;

    expect(() => backupStores(paths, { scope: { cwd } })).toThrow(/not enough free space/);
    expect(existsSync(join(paths.home, "backups"))).toBe(false);
  });

  it("needs room for every copy plus SQLite's temp spill of the largest when both share a device", () => {
    // POSIX SQLite reads SQLITE_TMPDIR first; Windows uses os.tmpdir(), which already holds root.
    vi.stubEnv("SQLITE_TMPDIR", root);
    const sources = [projectDbPath(cwd, paths), eventsDbPath(cwd, paths)];
    database(sources[0], ["one", "two"]);
    database(sources[1], ["event"]);
    const sizes = sources.map((path) => statSync(path).size + statSync(`${path}-wal`).size);
    const need = sizes[0] + sizes[1] + Math.max(...sizes);

    freeSpace.bytes = need - 1;
    expect(() => backupStores(paths, { scope: { cwd } })).toThrow(/not enough free space/);
    freeSpace.bytes = need;
    expect(backupStores(paths, { scope: { cwd } }).failures).toEqual([]);
  });

  it("refuses before writing on Windows when a copy's path is longer than SQLite can open", () => {
    database(projectDbPath(cwd, paths), ["committed"]);
    database(eventsDbPath(cwd, paths), ["event"]);
    const deepest = relative(paths.home, projectDbPath(cwd, paths));
    const outFor = (length: number) => join(root, "o".repeat(length - root.length - deepest.length - 2));
    Object.defineProperty(process, "platform", { value: "win32", writable: true });

    expect(() => backupStores(paths, { scope: { cwd }, out: outFor(252) })).toThrow(/would be 252 characters; .* longer than 251/);
    expect(readdirSync(root).sort()).toEqual(["checkout", "home"]);
    expect(backupStores(paths, { scope: { cwd }, out: outFor(251) }).failures).toEqual([]);
  });

  it("fails a copy whose integrity check reports damage and writes no manifest", () => {
    database(projectDbPath(cwd, paths), ["committed"]);
    const out = join(root, "checked");
    damagedCopy.path = join(out, relative(paths.home, projectDbPath(cwd, paths)));

    const result = backupStores(paths, { scope: { cwd }, out });

    expect(result.failures).toEqual([expect.objectContaining({ source: projectDbPath(cwd, paths), error: expect.stringContaining("row 1 missing from index") })]);
    expect(result.manifest).toBeNull();
  });

  it("keeps going past a failed database, reports it, and writes no manifest", () => {
    database(projectDbPath(cwd, paths), ["committed"]);
    mkdirSync(paths.eventsDir, { recursive: true });
    writeFileSync(eventsDbPath(cwd, paths), "not a database, but long enough to have a header ".repeat(4));

    const result = backupStores(paths, { scope: { cwd } });

    expect(result.manifest).toBeNull();
    expect(result.failures.map((failure) => failure.source)).toEqual([eventsDbPath(cwd, paths)]);
    expect(result.copies.map((copy) => copy.source)).toEqual([projectDbPath(cwd, paths)]);
    expect(readdirSync(result.outDir).filter((name) => name.startsWith("manifest"))).toEqual([]);
  });

  it("reports the copies as an incomplete backup when the manifest cannot be written", () => {
    database(projectDbPath(cwd, paths), ["committed"]);
    manifestWrite.fails = true;

    const result = backupStores(paths, { scope: { cwd } });

    expect(result.manifest).toBeNull();
    expect(result.copies.map((copy) => copy.source)).toEqual([projectDbPath(cwd, paths)]);
    expect(result.failures).toEqual([{ path: "manifest.json", source: join(result.outDir, "manifest.json"), error: expect.stringContaining("ENOSPC") }]);
  });

  it("leaves the source database, its write-ahead log and the store hygiene report unchanged", async () => {
    // A stopped daemon leaves committed rows in the write-ahead log and no connection open, so a
    // writable backup connection would close last and checkpoint them into db.sqlite.
    const staging = join(root, "staging.sqlite");
    database(staging, ["committed"]);
    const dbPath = projectDbPath(cwd, paths);
    mkdirSync(dirname(dbPath), { recursive: true });
    copyFileSync(staging, dbPath);
    copyFileSync(`${staging}-wal`, `${dbPath}-wal`);
    const before = { db: sha(dbPath), wal: sha(`${dbPath}-wal`), hygiene: await checkStaleProjectStores(paths) };

    const result = backupStores(paths, { scope: { all: true } });

    expect(bodies(join(result.outDir, result.copies[0].path))).toEqual(["committed"]);
    expect({ db: sha(dbPath), wal: sha(`${dbPath}-wal`), hygiene: await checkStaleProjectStores(paths) }).toEqual(before);
  });

  it("exits 0 with a JSON result, 1 when refused and 2 when a database fails", () => {
    database(projectDbPath(cwd, paths), ["committed"]);
    const run = (...args: string[]) => spawnSync(process.execPath, [resolve("dist/bin/lcm.js"), "backup", ...args], {
      cwd, env: { ...process.env, LCM_HOME: paths.home }, encoding: "utf8", timeout: 15_000,
    });
    const out = join(root, "cli");

    const complete = run("--json", "--out", out);
    expect(complete.status).toBe(0);
    expect(JSON.parse(complete.stdout)).toMatchObject({ outDir: out, manifest: join(out, "manifest.json"), failures: [] });

    const refused = run("--out", out);
    expect(refused.status).toBe(1);
    expect(refused.stderr).toContain("already exists");
    expect(run("--all", "--project", cwd).status).toBe(1);

    mkdirSync(paths.eventsDir, { recursive: true });
    writeFileSync(eventsDbPath(cwd, paths), "not a database, but long enough to have a header ".repeat(4));
    expect(run("--project", cwd).status).toBe(2);
  });

  it("sets the exit code instead of exiting, so a --json result written to a pipe is flushed first", async () => {
    database(projectDbPath(cwd, paths), ["committed"]);
    mkdirSync(paths.eventsDir, { recursive: true });
    writeFileSync(eventsDbPath(cwd, paths), "not a database, but long enough to have a header ".repeat(4));
    vi.stubEnv("LCM_HOME", paths.home);
    const exit = vi.spyOn(process, "exit").mockImplementation(() => { throw new Error("process.exit called"); });
    const write = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    const program = new Command();
    registerBackupCommand(program);

    await program.parseAsync(["backup", "--project", cwd, "--json"], { from: "user" });

    expect(exit).not.toHaveBeenCalled();
    expect(process.exitCode).toBe(2);
    expect(JSON.parse(String(write.mock.calls[0][0]))).toMatchObject({ manifest: null, failures: [{ source: eventsDbPath(cwd, paths) }] });
  });
});
