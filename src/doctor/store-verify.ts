import { existsSync, readdirSync, statSync } from "node:fs";
import type { BigIntStats, Dirent } from "node:fs";
import type { DatabaseSync } from "node:sqlite";
import { basename, dirname, join } from "node:path";
import { projectDbPath } from "../daemon/project.js";
import { openStandaloneLcmConnection } from "../db/connection.js";
import { getLcmDbFeatures } from "../db/features.js";
import type { LcmPaths } from "../lcm-paths.js";
import { countContextCoverage } from "../store/context-coverage.js";
import { SummaryStore } from "../store/summary-store.js";

export type VerifyStatus = "pass" | "warn" | "fail" | "skip";
type Verdict = Exclude<VerifyStatus, "skip">;

export interface VerifyCheck {
  id: string;
  name: string;
  status: VerifyStatus;
  count: number;
  message: string;
  elapsedMs: number;
}

export interface StoreVerification {
  store: string;
  path: string;
  status: Verdict;
  elapsedMs: number;
  checks: VerifyCheck[];
}

export interface VerifyReport {
  pragma: "quick_check" | "integrity_check";
  status: Verdict;
  stores: StoreVerification[];
}

type CheckContext = { full: boolean; fts5: boolean; timelineOwner: (column: string) => string };
type Outcome = { count: number; message: string; status?: VerifyStatus };
type Check = {
  id: string;
  name: string;
  /** What a nonzero count means. Warn checks have legitimate exceptions on real stores. */
  severity: "fail" | "warn";
  tables: string[];
  run: (db: DatabaseSync, context: CheckContext) => Outcome;
};

const FTS_TABLES = ["messages_fts", "summaries_fts", "promoted_fts"];
const SAMPLE_SIZE = 5;

const tableExists = (db: DatabaseSync, table: string): boolean =>
  !!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(table);
const countRows = (db: DatabaseSync, sql: string): number =>
  Number((db.prepare(sql).get() as { count: number }).count);
const ids = (db: DatabaseSync, sql: string): string[] =>
  (db.prepare(sql).all() as Array<{ id: string }>).map(row => row.id);
const sample = (values: string[]): string =>
  values.length ? ` (${values.slice(0, SAMPLE_SIZE).join(", ")}${values.length > SAMPLE_SIZE ? `, … and ${values.length - SAMPLE_SIZE} more` : ""})` : "";
const errorText = (error: unknown): string => error instanceof Error ? error.message : String(error);

// A timeline conversation's summaries cite other conversations by design, so the lineage
// and context checks leave them out, as countContextCoverage and getOrphanSummaryIds do.
const CHECKS: Check[] = [
  {
    id: "S1", name: "SQLite integrity", severity: "fail", tables: [],
    run: (db, { full, fts5 }) => {
      const pragma = full ? "integrity_check" : "quick_check";
      const problems = (db.prepare(`PRAGMA ${pragma}`).all() as Array<Record<string, unknown>>)
        .map(row => String(Object.values(row)[0])).filter(line => line !== "ok");
      const ftsTables = FTS_TABLES.filter(table => tableExists(db, table));
      // Both pragmas run FTS5's xIntegrity check on SQLite 3.44+. FTS5's own
      // 'integrity-check' command is an INSERT, which a read-only connection refuses.
      const fts = !ftsTables.length ? "" : fts5
        ? `; FTS indexes checked: ${ftsTables.join(", ")}`
        : `; FTS index not checked: this runtime's SQLite lacks FTS5 (${ftsTables.join(", ")})`;
      return {
        count: problems.length,
        message: `${pragma}: ` + (problems.length ? `${problems.length} problems: ${problems.slice(0, SAMPLE_SIZE).join("; ")}` : "ok") + fts,
        status: problems.length ? "fail" : ftsTables.length && !fts5 ? "warn" : "pass",
      };
    },
  },
  {
    id: "S2", name: "Foreign keys", severity: "fail", tables: [],
    run: (db) => {
      const byLink = new Map<string, number>();
      for (const row of db.prepare("PRAGMA foreign_key_check").all() as Array<{ table: string; parent: string }>) {
        const link = `${row.table} -> ${row.parent}`;
        byLink.set(link, (byLink.get(link) ?? 0) + 1);
      }
      const total = [...byLink.values()].reduce((sum, rows) => sum + rows, 0);
      return { count: total, message: `${total} rows reference a missing row` + (total ? ` (${[...byLink].map(([link, rows]) => `${link}: ${rows}`).join(", ")})` : "") };
    },
  },
  {
    id: "D1", name: "Summary sources in another conversation", severity: "fail",
    tables: ["summaries", "summary_messages", "summary_parents", "messages"],
    run: (db, { timelineOwner }) => {
      const links = countRows(db, `SELECT
        (SELECT COUNT(*) FROM summary_messages sm JOIN summaries s ON s.summary_id = sm.summary_id
          JOIN messages m ON m.message_id = sm.message_id
          WHERE m.conversation_id <> s.conversation_id AND NOT ${timelineOwner("s.conversation_id")})
        + (SELECT COUNT(*) FROM summary_parents sp JOIN summaries s ON s.summary_id = sp.summary_id
          JOIN summaries source ON source.summary_id = sp.parent_summary_id
          WHERE source.conversation_id <> s.conversation_id AND NOT ${timelineOwner("s.conversation_id")}) AS count`);
      return { count: links, message: `${links} summary source links cross conversations` };
    },
  },
  {
    id: "D2", name: "Summaries without sources", severity: "fail",
    tables: ["summaries", "summary_messages", "summary_parents"],
    run: (db, { timelineOwner }) => {
      const found = ids(db, `SELECT s.summary_id AS id FROM summaries s WHERE NOT ${timelineOwner("s.conversation_id")} AND CASE s.kind
        WHEN 'leaf' THEN NOT EXISTS (SELECT 1 FROM summary_messages sm WHERE sm.summary_id = s.summary_id)
        ELSE NOT EXISTS (SELECT 1 FROM summary_parents sp WHERE sp.summary_id = s.summary_id) END
        ORDER BY s.summary_id`);
      return { count: found.length, message: `${found.length} leaf summaries without source messages or condensed summaries without source summaries${sample(found)}` };
    },
  },
  {
    id: "D3", name: "Summary depth order", severity: "warn", tables: ["summaries", "summary_parents"],
    run: (db, { timelineOwner }) => {
      const links = countRows(db, `SELECT COUNT(*) AS count FROM summary_parents sp
        JOIN summaries s ON s.summary_id = sp.summary_id JOIN summaries source ON source.summary_id = sp.parent_summary_id
        WHERE source.depth >= s.depth AND NOT ${timelineOwner("s.conversation_id")}`);
      return { count: links, message: `${links} summary_parents links whose source is not shallower than the summary` };
    },
  },
  {
    id: "D4", name: "Summary cycles", severity: "fail", tables: ["summaries", "summary_parents"],
    run: (db, { timelineOwner }) => {
      // Depth falls along every sound link, so each cycle contains a D3 link: walking from
      // those alone finds every cycle. UNION stops revisiting, so the walk ends on a cycle.
      const found = ids(db, `WITH RECURSIVE walk(start, current) AS (
          SELECT sp.summary_id, sp.parent_summary_id FROM summary_parents sp
          JOIN summaries s ON s.summary_id = sp.summary_id JOIN summaries source ON source.summary_id = sp.parent_summary_id
          WHERE source.depth >= s.depth AND NOT ${timelineOwner("s.conversation_id")}
          UNION
          SELECT walk.start, sp.parent_summary_id FROM walk JOIN summary_parents sp ON sp.summary_id = walk.current
        )
        SELECT DISTINCT start AS id FROM walk WHERE current = start ORDER BY start`);
      return { count: found.length, message: `${found.length} summaries reach themselves through summary_parents${sample(found)}` };
    },
  },
  {
    id: "C1", name: "Context items in another conversation", severity: "fail",
    tables: ["context_items", "messages", "summaries"],
    run: (db, { timelineOwner }) => {
      const items = countRows(db, `SELECT COUNT(*) AS count FROM context_items ci
        LEFT JOIN messages m ON m.message_id = ci.message_id LEFT JOIN summaries s ON s.summary_id = ci.summary_id
        WHERE COALESCE(m.conversation_id, s.conversation_id) <> ci.conversation_id AND NOT ${timelineOwner("ci.conversation_id")}`);
      return { count: items, message: `${items} context items reference another conversation's message or summary` };
    },
  },
  {
    id: "C2", name: "Context coverage", severity: "fail",
    tables: ["conversations", "messages", "message_parts", "context_items", "summaries", "summary_messages", "summary_parents"],
    run: (db) => {
      const uneven = countContextCoverage(db).filter(row => row.coverage !== 1);
      const lost = uneven.filter(row => row.coverage === 0).length;
      const conversations = new Set(uneven.map(row => row.conversationId)).size;
      return { count: uneven.length, message: `${lost} messages not covered by context and ${uneven.length - lost} covered more than once, in ${conversations} conversations` };
    },
  },
  {
    id: "C3", name: "Orphan summaries", severity: "warn", tables: ["conversations", "summaries", "context_items", "summary_parents"],
    run: (db) => {
      const found = new SummaryStore(db).getOrphanSummaryIds();
      return { count: found.length, message: `${found.length} summaries neither in context nor a source of another summary${sample(found)}` };
    },
  },
  {
    id: "F1", name: "FTS rows", severity: "warn", tables: [],
    run: (db, { fts5 }) => {
      if (!fts5) return { count: 0, status: "skip", message: "skipped: this runtime's SQLite lacks FTS5" };
      const active = (db.prepare("PRAGMA table_info(promoted)").all() as Array<{ name: string }>)
        .some(column => column.name === "archived_at") ? "p.archived_at IS NULL" : "1";
      // summaries_fts keys rows by an UNINDEXED column, so NOT IN builds one lookup instead of a scan per row.
      const pairs: Array<[fts: string, source: string, sql: string]> = [
        ["messages_fts", "messages", `SELECT
          (SELECT COUNT(*) FROM messages m WHERE NOT EXISTS (SELECT 1 FROM messages_fts f WHERE f.rowid = m.message_id)) AS missing,
          (SELECT COUNT(*) FROM messages_fts f WHERE NOT EXISTS (SELECT 1 FROM messages m WHERE m.message_id = f.rowid)) AS extra`],
        ["summaries_fts", "summaries", `SELECT
          (SELECT COUNT(*) FROM summaries WHERE summary_id NOT IN (SELECT summary_id FROM summaries_fts WHERE summary_id IS NOT NULL)) AS missing,
          (SELECT COUNT(*) FROM summaries_fts WHERE summary_id IS NULL OR summary_id NOT IN (SELECT summary_id FROM summaries)) AS extra`],
        ["promoted_fts", "promoted", `SELECT
          (SELECT COUNT(*) FROM promoted p WHERE ${active} AND NOT EXISTS (SELECT 1 FROM promoted_fts f WHERE f.rowid = p.rowid)) AS missing,
          (SELECT COUNT(*) FROM promoted_fts f WHERE NOT EXISTS (SELECT 1 FROM promoted p WHERE p.rowid = f.rowid AND ${active})) AS extra`],
      ];
      const present = pairs.filter(([fts, source]) => tableExists(db, fts) && tableExists(db, source));
      if (!present.length) return { count: 0, status: "skip", message: `skipped: schema lacks ${FTS_TABLES.join(", ")}` };
      let drift = 0;
      const parts = present.map(([fts, , sql]) => {
        const { missing, extra } = db.prepare(sql).get() as { missing: number; extra: number };
        drift += missing + extra;
        return `${fts} ${missing} missing, ${extra} without a source row`;
      });
      return { count: drift, message: parts.join("; ") };
    },
  },
  {
    id: "T1", name: "Transcript cursors", severity: "warn", tables: ["codex_ingest_cursors"],
    run: (db) => {
      const cursors = db.prepare(`SELECT transcript_path AS path, byte_offset AS offset, file_device AS device, file_inode AS inode
        FROM codex_ingest_cursors`).all() as Array<{ path: string; offset: number; device: string; inode: string }>;
      let ahead = 0, replaced = 0, gone = 0, unreadable = 0;
      for (const cursor of cursors) {
        // Stat only, never a transcript read. Capture records the bigint dev and ino as strings.
        let stats: BigIntStats | undefined;
        try { stats = statSync(cursor.path, { bigint: true, throwIfNoEntry: false }); } catch { unreadable++; continue; }
        if (!stats) gone++;
        else if (stats.dev.toString() !== cursor.device || stats.ino.toString() !== cursor.inode) replaced++;
        else if (BigInt(cursor.offset) > stats.size) ahead++;
      }
      return {
        count: ahead,
        message: `${ahead} of ${cursors.length} cursors past the end of their transcript; ${replaced} transcripts replaced, ${gone} gone` +
          (unreadable ? `, ${unreadable} not checked (stat failed)` : ""),
      };
    },
  },
];

function runCheck(db: DatabaseSync, check: Check, context: CheckContext): VerifyCheck {
  const started = performance.now();
  const missing = check.tables.filter(table => !tableExists(db, table));
  let outcome: Outcome;
  if (missing.length) outcome = { count: 0, status: "skip", message: `skipped: schema lacks ${missing.join(", ")}` };
  else {
    try { outcome = check.run(db, context); } catch (error) {
      outcome = { count: 0, status: "fail", message: `could not run: ${errorText(error)}` };
    }
  }
  return {
    id: check.id, name: check.name, status: outcome.status ?? (outcome.count ? check.severity : "pass"),
    count: outcome.count, message: outcome.message, elapsedMs: Math.round(performance.now() - started),
  };
}

function worst(statuses: VerifyStatus[]): Verdict {
  return statuses.includes("fail") ? "fail" : statuses.includes("warn") ? "warn" : "pass";
}

/** Read-only and without migrations, so it is safe while the daemon writes. */
export function verifyStore(store: string, path: string, full: boolean): StoreVerification {
  const started = performance.now();
  const checks: VerifyCheck[] = [];
  let db: DatabaseSync | undefined;
  try { db = openStandaloneLcmConnection(path, { readOnly: true }); } catch (error) {
    checks.push({ id: "S1", name: "SQLite integrity", status: "fail", count: 1, message: `could not open: ${errorText(error)}`, elapsedMs: 0 });
  }
  if (db) {
    try {
      // The FTS5 probe creates a temp table, so it runs before the read transaction.
      const fts5 = getLcmDbFeatures(db).fts5Available;
      const hasTimeline = (db.prepare("PRAGMA table_info(conversations)").all() as Array<{ name: string }>)
        .some(column => column.name === "is_timeline");
      const timelineOwner = (column: string): string => hasTimeline
        ? `EXISTS (SELECT 1 FROM conversations owner WHERE owner.conversation_id = ${column} AND owner.is_timeline = 1)`
        : "0";
      // One snapshot for every check; a WAL reader never blocks the daemon's writer.
      db.exec("BEGIN");
      try {
        for (const check of CHECKS) checks.push(runCheck(db, check, { full, fts5, timelineOwner }));
      } finally {
        // A failing statement can end the transaction on its own.
        try { db.exec("ROLLBACK"); } catch { /* nothing left to end */ }
      }
    } catch (error) {
      checks.push({ id: "S1", name: "SQLite integrity", status: "fail", count: 1, message: `could not read: ${errorText(error)}`, elapsedMs: 0 });
    } finally { db.close(); }
  }
  return { store, path, status: worst(checks.map(check => check.status)), elapsedMs: Math.round(performance.now() - started), checks };
}

/** The current project's store, or every project store with `all`. Throws when there is none to verify. */
export function verifyStores(paths: LcmPaths, options: { cwd: string; all: boolean; full: boolean }): VerifyReport {
  let targets: Array<{ store: string; path: string }>;
  if (options.all) {
    let entries: Dirent[] = [];
    try { entries = readdirSync(paths.projectsDir, { withFileTypes: true }); } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    targets = entries.filter(entry => entry.isDirectory())
      .map(entry => ({ store: entry.name, path: join(paths.projectsDir, entry.name, "db.sqlite") }))
      .filter(target => existsSync(target.path))
      .sort((left, right) => left.store.localeCompare(right.store));
    // A mistyped LCM_HOME must not pass a gate without checking anything.
    if (!targets.length) throw new Error(`No lcm stores under ${paths.projectsDir}`);
  } else {
    const path = projectDbPath(options.cwd, paths);
    if (!existsSync(path)) throw new Error(`No lcm store for ${options.cwd} (expected ${path}); use --all for every store`);
    targets = [{ store: basename(dirname(path)), path }];
  }
  const stores = targets.map(target => verifyStore(target.store, target.path, options.full));
  return { pragma: options.full ? "integrity_check" : "quick_check", status: worst(stores.map(store => store.status)), stores };
}

/** 0 when every check passes or is skipped, 1 on any fail, 2 when only warnings remain. */
export function verifyExitCode(report: VerifyReport): number {
  return report.status === "fail" ? 1 : report.status === "warn" ? 2 : 0;
}

export function formatVerifyReport(report: VerifyReport): string {
  const lines = [`lcm verify (${report.pragma}): ${report.stores.length} store${report.stores.length === 1 ? "" : "s"}`];
  for (const store of report.stores) {
    lines.push("", `${store.status.toUpperCase()}  ${store.store}  ${store.elapsedMs} ms`);
    for (const check of store.checks) lines.push(`  ${check.status.padEnd(4)}  ${check.id}  ${check.name}: ${check.message}`);
  }
  const tally = (status: Verdict) => report.stores.filter(store => store.status === status).length;
  lines.push("", `${tally("fail")} failed · ${tally("warn")} with warnings · ${tally("pass")} passed`);
  return lines.join("\n") + "\n";
}
