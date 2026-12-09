import { existsSync, readdirSync } from "node:fs";
import { basename, join } from "node:path";
import type { DatabaseSync } from "node:sqlite";

import { openStandaloneLcmConnection } from "./db/connection.js";
import { loadDaemonConfig } from "./daemon/config.js";
import { projectDir } from "./daemon/project.js";
import type { LcmPaths } from "./lcm-paths.js";
import { ScrubEngine } from "./scrub.js";

/** A stored text column, and the SQL expression that names its rows in the report. */
type ScannedColumn = { table: string; column: string; id: string; scrubbedOnWrite: boolean; activeOnly?: true };

const SCANNED_COLUMNS: readonly ScannedColumn[] = [
  { table: "messages", column: "content", id: "message_id", scrubbedOnWrite: true },
  // Only compaction event parts carry text, and they are generated rather than captured.
  { table: "message_parts", column: "text_content", id: "part_id", scrubbedOnWrite: false },
  { table: "message_parts", column: "tool_input", id: "part_id", scrubbedOnWrite: true },
  { table: "transcript_tool_calls", column: "input", id: "session_id || '/' || call_id", scrubbedOnWrite: true },
  // The summarizer's input is scrubbed, its output is stored as written.
  { table: "summaries", column: "content", id: "summary_id", scrubbedOnWrite: false },
  // An archived memory never reaches recall again. Promotion copies summaries and passive
  // events as they are; only lcm_store scrubs what it writes.
  { table: "promoted", column: "content", id: "id", scrubbedOnWrite: false, activeOnly: true },
  { table: "session_instructions", column: "content", id: "id", scrubbedOnWrite: false },
];

// Short read statements let the daemon checkpoint its WAL while a large store is scanned.
export const PAGE_ROWS = 500;

export type ColumnScan = {
  column: string;
  /**
   * True when captured text is scrubbed before it is stored here, so a row should already be
   * what a write under the current rules would store; false when stored text was never scrubbed.
   */
  scrubbedOnWrite: boolean;
  /** False when the store predates the column; a read-only scan never migrates it. */
  present: boolean;
  rows: number;
  /**
   * Rows one scrub would change. In a column scrubbed on write, the row was stored under other
   * rules or the rules are not idempotent on what the write stored; elsewhere, the stored text
   * was never scrubbed and a rule matches it.
   */
  drift: Array<string | number>;
  /** Rows a second scrub would change again: the rules are not idempotent on them. */
  residual: Array<string | number>;
  driftRules: Record<string, number>;
  residualRules: Record<string, number>;
};

export type StoreScan = {
  project: string;
  invalidPatterns: number;
  columns: ColumnScan[];
  /** Conversations whose capture checkpoint carries another rules key: context, not a finding. */
  keyMismatchConversations: number[];
  chars: number;
  ms: number;
};

export type SensitiveScanReport = {
  stores: StoreScan[];
  errors: Array<{ project: string; error: string }>;
  /** `scrubbedOnWriteDrift` is the part of `drift` that a capture-time idempotence failure could explain. */
  totals: { rows: number; drift: number; scrubbedOnWriteDrift: number; residual: number };
};

/** `lcm sensitive scan [--all] [--json]`: exit 1 only for residual rows, 2 when a store was not scanned or `--all` found none. */
export async function sensitiveScan(
  args: string[],
  cwd: string,
  configPath: string,
  paths: LcmPaths,
): Promise<{ exitCode: number; stdout: string }> {
  if (args.some((arg) => arg !== "--all" && arg !== "--json")) {
    return { exitCode: 2, stdout: "Usage: lcm sensitive scan [--all] [--json]\n" };
  }
  let globalPatterns: string[];
  try {
    globalPatterns = loadDaemonConfig(configPath).security?.sensitivePatterns ?? [];
  } catch (error) {
    return { exitCode: 2, stdout: `Error: ${error instanceof Error ? error.message : String(error)}\n` };
  }
  let storeDirs: string[];
  try {
    storeDirs = args.includes("--all")
      ? allStoreDirs(paths)
      : [projectDir(cwd, paths)].filter((dir) => existsSync(join(dir, "db.sqlite")));
    // A mistyped LCM_HOME must not pass a gate without scanning anything, as in `lcm verify --all`.
    if (args.includes("--all") && storeDirs.length === 0) throw new Error(`no lcm stores under ${paths.projectsDir}`);
  } catch (error) {
    return { exitCode: 2, stdout: `Error: ${error instanceof Error ? error.message : String(error)}\n` };
  }

  const report: SensitiveScanReport = {
    stores: [], errors: [], totals: { rows: 0, drift: 0, scrubbedOnWriteDrift: 0, residual: 0 },
  };
  for (const dir of storeDirs) {
    try {
      const store = scanStore(join(dir, "db.sqlite"), basename(dir), await ScrubEngine.forProject(globalPatterns, dir));
      report.stores.push(store);
      for (const column of store.columns) {
        report.totals.rows += column.rows;
        report.totals.drift += column.drift.length;
        if (column.scrubbedOnWrite) report.totals.scrubbedOnWriteDrift += column.drift.length;
        report.totals.residual += column.residual.length;
      }
    } catch (error) {
      report.errors.push({ project: basename(dir), error: error instanceof Error ? error.message : String(error) });
    }
  }
  const exitCode = report.errors.length > 0 ? 2 : report.totals.residual > 0 ? 1 : 0;
  return { exitCode, stdout: args.includes("--json") ? JSON.stringify(report, null, 2) + "\n" : formatReport(report) };
}

function allStoreDirs(paths: LcmPaths): string[] {
  if (!existsSync(paths.projectsDir)) return [];
  return readdirSync(paths.projectsDir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && existsSync(join(paths.projectsDir, entry.name, "db.sqlite")))
    .map((entry) => join(paths.projectsDir, entry.name))
    .sort();
}

function columnNames(db: DatabaseSync, table: string): string[] {
  return (db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).map((column) => column.name);
}

function scanStore(dbPath: string, project: string, engine: ScrubEngine): StoreScan {
  const started = performance.now();
  const db = openStandaloneLcmConnection(dbPath, { readOnly: true });
  try {
    let chars = 0;
    const columns = SCANNED_COLUMNS.map((spec) => {
      const names = columnNames(db, spec.table);
      const scan: ColumnScan = {
        column: `${spec.table}.${spec.column}`, scrubbedOnWrite: spec.scrubbedOnWrite, present: names.includes(spec.column),
        rows: 0, drift: [], residual: [], driftRules: {}, residualRules: {},
      };
      if (!scan.present) return scan;
      const filter = spec.activeOnly && names.includes("archived_at") ? " AND archived_at IS NULL" : "";
      const page = db.prepare(`SELECT rowid AS cursor, ${spec.id} AS id, ${spec.column} AS text FROM ${spec.table}
        WHERE rowid > ? AND ${spec.column} IS NOT NULL${filter} ORDER BY rowid LIMIT ${PAGE_ROWS}`);
      let cursor = Number.MIN_SAFE_INTEGER;
      for (;;) {
        const rows = page.all(cursor) as Array<{ cursor: number; id: string | number; text: string }>;
        for (const row of rows) {
          scan.rows++;
          chars += row.text.length;
          const once = engine.scrubWithCounts(row.text);
          // Text the rules leave unchanged is already a fixpoint.
          if (once.text === row.text) continue;
          tally(scan.drift, scan.driftRules, row.id, once.rules, engine);
          const twice = engine.scrubWithCounts(once.text);
          if (twice.text !== once.text) tally(scan.residual, scan.residualRules, row.id, twice.rules, engine);
        }
        if (rows.length < PAGE_ROWS) break;
        cursor = rows[rows.length - 1].cursor;
      }
      return scan;
    });
    const keyMismatchConversations = columnNames(db, "codex_ingest_cursors").includes("claude_redaction_key")
      ? (db.prepare(`SELECT conversation_id AS id FROM codex_ingest_cursors
          WHERE claude_redaction_key IS NOT NULL AND claude_redaction_key <> ? ORDER BY conversation_id`)
        .all(engine.rulesKey) as Array<{ id: number }>).map((row) => row.id)
      : [];
    return {
      project, invalidPatterns: engine.invalidPatterns.length, columns, keyMismatchConversations,
      chars, ms: Math.round(performance.now() - started),
    };
  } finally {
    db.close();
  }
}

function tally(
  ids: Array<string | number>, byRule: Record<string, number>, id: string | number, rules: number[], engine: ScrubEngine,
): void {
  ids.push(id);
  for (const rule of new Set(rules)) {
    const label = engine.ruleLabel(rule);
    byRule[label] = (byRule[label] ?? 0) + 1;
  }
}

function formatRules(byRule: Record<string, number>): string {
  return Object.entries(byRule).sort(([, left], [, right]) => right - left)
    .map(([label, rows]) => `${label} ${rows}`).join(", ");
}

function formatReport(report: SensitiveScanReport): string {
  const lines: string[] = [];
  for (const store of report.stores) {
    lines.push(`Store ${store.project}`);
    for (const column of store.columns) {
      if (!column.present) {
        lines.push(`  ${column.column}: absent`);
        continue;
      }
      const kind = column.scrubbedOnWrite ? "scrubbed on write" : "stored unscrubbed";
      lines.push(`  ${column.column} (${kind}): ${column.rows} rows, ${column.drift.length} drift, ${column.residual.length} residual`);
      if (column.drift.length > 0) lines.push(`    drift by rule: ${formatRules(column.driftRules)}`);
      if (column.residual.length > 0) lines.push(`    residual by rule: ${formatRules(column.residualRules)}`);
    }
    if (store.keyMismatchConversations.length > 0) {
      lines.push(`  ${store.keyMismatchConversations.length} conversations were last captured under other rules`);
    }
    if (store.invalidPatterns > 0) lines.push(`  ${store.invalidPatterns} invalid patterns were skipped`);
  }
  for (const failure of report.errors) lines.push(`Store ${failure.project}: not scanned: ${failure.error}`);
  const { rows, drift, scrubbedOnWriteDrift, residual } = report.totals;
  lines.push(`Scanned ${report.stores.length} stores (${report.errors.length} failed): ${rows} rows, `
    + `${drift} drift (${scrubbedOnWriteDrift} in columns scrubbed on write), ${residual} residual.`);
  if (drift + residual > 0) lines.push("Row ids: lcm sensitive scan --json");
  return lines.join("\n") + "\n";
}
