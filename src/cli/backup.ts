import { resolve } from "node:path";
import { stdout } from "node:process";
import type { Command } from "commander";
import { lcmHome } from "../lcm-home.js";
import { createLcmPaths } from "../lcm-paths.js";
import { fail, showHelpAndExit } from "./support.js";

type BackupOptions = { all?: boolean; project?: string; out?: string; json?: boolean; help?: boolean };

export function registerBackupCommand(program: Command): void {
  // ─── backup ────────────────────────────────────────────────────────────────
  program
    .command("backup")
    .description("Snapshot lcm databases with VACUUM INTO while the daemon runs")
    .option("--all", "Back up every project store, events database and the group index")
    .option("--project <cwd>", "Back up this directory's project store (default: the current directory)")
    .option("--out <dir>", "Write into this new directory (default: <lcm-home>/backups/<timestamp>)")
    .option("--json", "Output structured JSON")
    .helpOption(false)
    .option("-h, --help", "Show help")
    .action(async (opts: BackupOptions) => {
      if (opts.help) await showHelpAndExit("backup");
      if (opts.all && opts.project) fail("--all and --project cannot be combined");
      const { backupStores, formatBackupResult } = await import("../store-backup.js");
      const scope = opts.all ? { all: true } as const : { cwd: resolve(opts.project ?? process.cwd()) };
      let result;
      try {
        result = backupStores(createLcmPaths(lcmHome()), { scope, out: opts.out });
      } catch (error) {
        fail(`lcm backup: ${error instanceof Error ? error.message : String(error)}`);
      }
      stdout.write(opts.json ? JSON.stringify(result, null, 2) + "\n" : formatBackupResult(result));
      // fail() exits 1 for a refusal; 2 tells a script that copies may exist but the backup is incomplete.
      // exitCode rather than exit(): a large result written to a pipe is flushed first.
      process.exitCode = result.failures.length > 0 ? 2 : 0;
    });
}
