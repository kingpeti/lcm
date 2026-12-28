import { existsSync, mkdirSync, renameSync, statSync, statfsSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { openStandaloneLcmConnection } from "./db/connection.js";
import { formatBytes } from "./doctor/rebuild-backup-check.js";
import type { LcmPaths } from "./lcm-paths.js";
import { listStoreDatabases, type StoreDatabase, type StoreScope } from "./store-iteration.js";

export const backupsDir = (paths: LcmPaths): string => join(paths.home, "backups");

export type BackupCopy = {
  /** Where the copy sits inside the backup directory: the source's path inside the lcm home. */
  path: string;
  source: string;
  bytes: number;
  sourceBytes: number;
  copyMs: number;
  checkMs: number;
  rows: Record<string, number>;
};

export type BackupFailure = { path: string; source: string; error: string };

export type BackupResult = {
  outDir: string;
  /** Written only when every database was copied and checked. */
  manifest: string | null;
  copies: BackupCopy[];
  failures: BackupFailure[];
};

/**
 * One VACUUM INTO snapshot per database, each consistent on its own, into a new
 * directory that mirrors the lcm home. Safe while the daemon runs: sources are opened
 * read-only and a snapshot never sees an uncommitted write. Throws, having written
 * nothing, when there is nothing to copy, the directory exists, a copy's path is too
 * long for SQLite on Windows or space is short.
 */
export function backupStores(paths: LcmPaths, options: { scope: StoreScope; out?: string; now?: Date }): BackupResult {
  const sources = listStoreDatabases(paths, options.scope);
  if (sources.length === 0) {
    throw new Error("cwd" in options.scope ? `no lcm store for ${options.scope.cwd}` : `no lcm databases under ${paths.home}`);
  }
  const now = options.now ?? new Date();
  const outDir = resolve(options.out ?? join(backupsDir(paths), now.toISOString().replace(/[:.]/g, "-")));
  if (existsSync(outDir)) throw new Error(`${outDir} already exists; a backup never writes into an existing directory`);
  preflight(sources, outDir);
  mkdirSync(dirname(outDir), { recursive: true });
  mkdirSync(outDir); // Not recursive: fails if another run created it since the check.

  const copies: BackupCopy[] = [];
  const failures: BackupFailure[] = [];
  for (const source of sources) {
    try {
      copies.push(snapshot(source, join(outDir, source.relativePath)));
    } catch (error) {
      failures.push({ path: source.relativePath, source: source.path, error: error instanceof Error ? error.message : String(error) });
    }
  }
  if (failures.length > 0) return { outDir, manifest: null, copies, failures };

  // Written last and renamed into place, so a manifest exists only for a complete backup.
  const manifest = join(outDir, "manifest.json");
  try {
    writeFileSync(`${manifest}.tmp`, JSON.stringify({ createdAt: now.toISOString(), lcmHome: paths.home, scope: options.scope, databases: copies }, null, 2) + "\n", { flag: "wx" });
    renameSync(`${manifest}.tmp`, manifest);
  } catch (error) {
    // The copies are written: report them as an incomplete backup, not as a refusal.
    return { outDir, manifest: null, copies, failures: [{ path: "manifest.json", source: manifest, error: error instanceof Error ? error.message : String(error) }] };
  }
  return { outDir, manifest, copies, failures };
}

function snapshot(source: StoreDatabase, target: string): BackupCopy {
  const sourceBytes = fileBytes(source.path) + fileBytes(`${source.path}-wal`);
  mkdirSync(dirname(target), { recursive: true });
  const started = Date.now();
  const db = openStandaloneLcmConnection(source.path, { readOnly: true });
  try {
    db.prepare("VACUUM INTO ?").run(target);
  } finally {
    db.close();
  }
  const copyMs = Date.now() - started;
  const copy = openStandaloneLcmConnection(target, { readOnly: true });
  try {
    const problems = (copy.prepare("PRAGMA integrity_check").all() as { integrity_check: string }[]).map((row) => row.integrity_check);
    if (problems.join("\n") !== "ok") throw new Error(`integrity_check: ${problems.slice(0, 3).join("; ")}`);
    const tables = copy.prepare("SELECT name FROM pragma_table_list WHERE schema = 'main' AND type = 'table' AND name NOT LIKE 'sqlite\\_%' ESCAPE '\\' ORDER BY name").all() as { name: string }[];
    const rows = Object.fromEntries(tables.map(({ name }) => [
      name, (copy.prepare(`SELECT count(*) AS n FROM "${name.replaceAll('"', '""')}"`).get() as { n: number }).n,
    ]));
    return { path: source.relativePath, source: source.path, bytes: fileBytes(target), sourceBytes, copyMs, checkMs: Date.now() - started - copyMs, rows };
  } finally {
    copy.close();
  }
}

// SQLite's win32 VFS opens paths without the \\?\ prefix, so MAX_PATH (259 characters plus NUL) binds even with
// long paths enabled, and VACUUM INTO also opens <copy>-journal. A longer copy fails mid-backup as "unable to open".
const WINDOWS_MAX_COPY_PATH = 259 - "-journal".length;

/** Refuses before anything is written when a copy cannot be opened or either location could fill up mid-copy. */
function preflight(sources: StoreDatabase[], outDir: string): void {
  if (process.platform === "win32") {
    const deepest = sources.map(({ relativePath }) => join(outDir, relativePath))
      .reduce((longest, target) => (target.length > longest.length ? target : longest));
    if (deepest.length > WINDOWS_MAX_COPY_PATH) {
      throw new Error(`${deepest} would be ${deepest.length} characters; SQLite on Windows cannot write a database path longer than ${WINDOWS_MAX_COPY_PATH}. Choose a shorter --out`);
    }
  }
  // A vacuumed copy is never larger than its database plus its write-ahead log.
  const sizes = sources.map(({ path }) => fileBytes(path) + fileBytes(`${path}-wal`));
  const outNeed = sizes.reduce((total, size) => total + size, 0);
  // ponytail: VACUUM INTO's transfer optimisation rarely spills to SQLite's temp directory; the largest
  // database bounds a spill, so this can refuse a backup that would fit. Measure spills if it bites.
  const tempNeed = Math.max(...sizes);
  const outBase = existingAncestor(outDir);
  const tempDir = sqliteTempDir();
  const needs: [string, number][] = statSync(outBase).dev === statSync(tempDir).dev
    ? [[outBase, outNeed + tempNeed]]
    : [[outBase, outNeed], [tempDir, tempNeed]];
  for (const [dir, need] of needs) {
    const { bavail, bsize } = statfsSync(dir);
    if (bavail * bsize < need) {
      throw new Error(`not enough free space in ${dir}: the backup may need ${formatBytes(need)}, ${formatBytes(bavail * bsize)} is free`);
    }
  }
}

/** Where SQLite puts temporary files: GetTempPathW's order on Windows (TMP before TEMP, unlike os.tmpdir()); its own search order elsewhere. */
function sqliteTempDir(): string {
  if (process.platform === "win32") return [process.env.TMP, process.env.TEMP, process.env.USERPROFILE].find(Boolean) ?? tmpdir();
  return [process.env.SQLITE_TMPDIR, process.env.TMPDIR, "/var/tmp", "/usr/tmp", "/tmp"]
    .find((dir) => dir !== undefined && dir !== "" && existsSync(dir)) ?? ".";
}

function existingAncestor(path: string): string {
  let dir = path;
  while (!existsSync(dir) && dirname(dir) !== dir) dir = dirname(dir);
  return dir;
}

function fileBytes(path: string): number {
  return statSync(path, { throwIfNoEntry: false })?.size ?? 0;
}

export function formatBackupResult(result: BackupResult): string {
  const lines = result.copies.map((copy) =>
    `  ${copy.path}  ${formatBytes(copy.bytes)}  copy ${(copy.copyMs / 1000).toFixed(1)} s  check ${(copy.checkMs / 1000).toFixed(1)} s`);
  for (const failure of result.failures) lines.push(`  FAILED ${failure.path}: ${failure.error}`);
  const total = result.copies.length + result.failures.length;
  lines.push(result.manifest
    ? `Backed up ${total} database${total === 1 ? "" : "s"} to ${result.outDir}\nManifest: ${result.manifest}`
    : `Backup incomplete: ${result.failures.length} of ${total} databases failed; no manifest written. Copies made so far remain in ${result.outDir}`);
  return lines.join("\n") + "\n";
}
