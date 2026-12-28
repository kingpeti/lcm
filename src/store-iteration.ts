import { readdirSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { projectDbPath } from "./daemon/project.js";
import { groupIndexPath } from "./daemon/project-group.js";
import { eventsDbPath } from "./db/events-path.js";
import type { LcmPaths } from "./lcm-paths.js";

/** One SQLite database lcm owns: its absolute path and its path inside the lcm home. */
export type StoreDatabase = { readonly path: string; readonly relativePath: string };

export type StoreScope = { readonly all: true } | { readonly cwd: string };

/**
 * The databases a store-wide command covers, existing files only, in a stable order.
 * `all`: every project store, every events sidecar and the group index.
 * `cwd`: that project's store and its events sidecar; the group index spans projects.
 */
export function listStoreDatabases(paths: LcmPaths, scope: StoreScope): StoreDatabase[] {
  const candidates = "cwd" in scope
    ? [projectDbPath(scope.cwd, paths), eventsDbPath(scope.cwd, paths)]
    : [
        ...childNames(paths.projectsDir).map((name) => join(paths.projectsDir, name, "db.sqlite")),
        ...childNames(paths.eventsDir).filter((name) => name.endsWith(".db")).map((name) => join(paths.eventsDir, name)),
        groupIndexPath(paths),
      ];
  return candidates
    .filter((path) => statSync(path, { throwIfNoEntry: false })?.isFile() ?? false)
    .map((path) => ({ path, relativePath: relative(paths.home, path) }));
}

function childNames(dir: string): string[] {
  try {
    return readdirSync(dir).sort();
  } catch (error) {
    // A missing directory holds no stores; any other listing failure must not read as "none".
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
}
