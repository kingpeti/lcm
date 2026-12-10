import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Command } from "commander";
import { afterEach, describe, expect, it, vi } from "vitest";

import { registerSensitiveCommand } from "../src/cli/sensitive.js";
import { openStandaloneLcmConnection } from "../src/db/connection.js";
import { runLcmMigrations } from "../src/db/migration.js";
import { projectDir } from "../src/daemon/project.js";
import { createLcmPaths, type LcmPaths } from "../src/lcm-paths.js";
import { ScrubEngine } from "../src/scrub.js";
import { handleSensitive } from "../src/sensitive.js";
import { PAGE_ROWS, type SensitiveScanReport } from "../src/sensitive-scan.js";

// Assembled at runtime so no literal token sits in the repository.
const SECRET = "sk-" + "Q7".repeat(14);
const PROJECT_SECRET = "ACME-INTERNAL-4242";
// The second rule can match its own output, so one pass does not settle "ZZ[REDACTED]".
const PROJECT_PATTERNS = ["ACME-INTERNAL-[0-9]+", "Z\\[REDACTED\\]"];

const homes: string[] = [];
afterEach(() => {
  for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true });
});

function makeHome(): { paths: LcmPaths; cwd: string } {
  const home = mkdtempSync(join(tmpdir(), "lcm-scan-"));
  homes.push(home);
  const cwd = join(home, "work");
  mkdirSync(cwd);
  return { paths: createLcmPaths(join(home, "lcm")), cwd };
}

function migratedStore(dir: string, fill: (db: DatabaseSync) => void): void {
  mkdirSync(dir, { recursive: true });
  const db = openStandaloneLcmConnection(join(dir, "db.sqlite"));
  try {
    runLcmMigrations(db, { fts5Available: false });
    fill(db);
  } finally {
    db.close();
  }
}

function addMessage(db: DatabaseSync, conversationId: number, seq: number, content: string): number {
  return Number(db.prepare(`INSERT INTO messages (conversation_id, seq, role, content, token_count)
    VALUES (?, ?, 'user', ?, 1)`).run(conversationId, seq, content).lastInsertRowid);
}

function addConversation(db: DatabaseSync, sessionId: string): number {
  return Number(db.prepare("INSERT INTO conversations (session_id) VALUES (?)").run(sessionId).lastInsertRowid);
}

async function scan(args: string[], cwd: string, paths: LcmPaths): Promise<{ exitCode: number; report: SensitiveScanReport; stdout: string }> {
  const result = await handleSensitive(["scan", ...args, "--json"], cwd, paths);
  return { exitCode: result.exitCode, report: JSON.parse(result.stdout) as SensitiveScanReport, stdout: result.stdout };
}

function fileDigest(path: string): string {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

describe("lcm sensitive scan", () => {
  it("reports drift and residual rows per column and rule by id, never their text", async () => {
    const { paths, cwd } = makeHome();
    const dir = projectDir(cwd, paths);
    let conversationId = 0;
    let staleConversation = 0;
    const ids: Record<string, number> = {};
    migratedStore(dir, (db) => {
      conversationId = addConversation(db, "s1");
      staleConversation = addConversation(db, "s2");
      ids.clean = addMessage(db, conversationId, 0, "hello world");
      ids.secret = addMessage(db, conversationId, 1, `export KEY=${SECRET}`);
      // Two spans of one rule count as one row for that rule.
      ids.project = addMessage(db, conversationId, 2, `ticket ${PROJECT_SECRET} and ${PROJECT_SECRET}`);
      ids.residual = addMessage(db, conversationId, 3, "done ZZ[REDACTED]");
      db.prepare(`INSERT INTO message_parts (part_id, message_id, session_id, part_type, ordinal, text_content, tool_input)
        VALUES ('part-1', ?, 's1', 'tool', 0, 'plain', ?)`).run(ids.clean, `{"key":"${SECRET}"}`);
      // NULLs in every nullable column are skipped, not scrubbed.
      db.prepare(`INSERT INTO message_parts (part_id, message_id, session_id, part_type, ordinal)
        VALUES ('part-2', ?, 's1', 'tool', 1)`).run(ids.clean);
      db.prepare(`INSERT INTO transcript_tool_calls (session_id, call_id, message_id, name, input)
        VALUES ('s1', 'call-1', ?, 'Bash', ?)`).run(ids.clean, `curl -H "x: ${SECRET}"`);
      db.prepare(`INSERT INTO transcript_tool_calls (session_id, call_id, message_id, name)
        VALUES ('s1', 'call-2', ?, 'Bash')`).run(ids.clean);
      db.prepare(`INSERT INTO summaries (summary_id, conversation_id, kind, content, token_count)
        VALUES ('sum-1', ?, 'leaf', ?, 1)`).run(conversationId, `the key was ${SECRET}`);
      db.prepare(`INSERT INTO promoted (id, content, project_id) VALUES ('mem-active', ?, 'p')`).run(`use ${SECRET}`);
      db.prepare(`INSERT INTO promoted (id, content, project_id, archived_at) VALUES ('mem-archived', ?, 'p', datetime('now'))`)
        .run(`use ${SECRET}`);
      db.prepare(`INSERT INTO session_instructions (id, content, content_hash) VALUES (1, ?, 'h')`).run(`token ${SECRET}`);
      const cursor = db.prepare(`INSERT INTO codex_ingest_cursors (conversation_id, transcript_path, byte_offset, message_count,
        file_device, file_inode, record_boundary, claude_redaction_key) VALUES (?, 't.jsonl', 0, 0, 'd', 'i', 1, ?)`);
      cursor.run(conversationId, new ScrubEngine([], PROJECT_PATTERNS).rulesKey);
      cursor.run(staleConversation, "rules-before-an-update");
    });
    writeFileSync(join(dir, "sensitive-patterns.txt"), PROJECT_PATTERNS.join("\n") + "\n");

    const { exitCode, report, stdout } = await scan([], cwd, paths);

    expect(exitCode).toBe(1);
    expect(report.errors).toEqual([]);
    const [store] = report.stores;
    const byColumn = Object.fromEntries(store.columns.map((column) => [column.column, column]));
    expect(byColumn["messages.content"]).toMatchObject({
      present: true, rows: 4, drift: [ids.secret, ids.project, ids.residual], residual: [ids.residual],
      residualRules: { "project:2": 1 },
    });
    expect(byColumn["messages.content"].driftRules).toMatchObject({ "project:1": 1, "project:2": 1 });
    expect(Object.keys(byColumn["messages.content"].driftRules)).toHaveLength(3);
    expect(byColumn["message_parts.text_content"]).toMatchObject({ rows: 1, drift: [] });
    expect(byColumn["message_parts.tool_input"]).toMatchObject({ rows: 1, drift: ["part-1"] });
    expect(byColumn["transcript_tool_calls.input"]).toMatchObject({ rows: 1, drift: ["s1/call-1"] });
    expect(byColumn["summaries.content"]).toMatchObject({ rows: 1, drift: ["sum-1"] });
    expect(byColumn["promoted.content"]).toMatchObject({ rows: 1, drift: ["mem-active"] });
    expect(byColumn["session_instructions.content"]).toMatchObject({ rows: 1, drift: [1] });
    expect(store.columns.filter((column) => column.scrubbedOnWrite).map((column) => column.column))
      .toEqual(["messages.content", "message_parts.tool_input", "transcript_tool_calls.input"]);
    expect(store.keyMismatchConversations).toEqual([staleConversation]);
    expect(report.totals).toEqual({ rows: 10, drift: 8, scrubbedOnWriteDrift: 5, residual: 1 });

    const text = await handleSensitive(["scan"], cwd, paths);
    expect(text.exitCode).toBe(1);
    expect(text.stdout).toContain("messages.content (scrubbed on write): 4 rows, 3 drift, 1 residual");
    expect(text.stdout).toContain("summaries.content (stored unscrubbed): 1 rows, 1 drift, 0 residual");
    expect(text.stdout).toContain("residual by rule: project:2 1");
    expect(text.stdout).toContain("10 rows, 8 drift (5 in columns scrubbed on write), 1 residual.");
    for (const output of [stdout, text.stdout]) {
      for (const stored of [SECRET, PROJECT_SECRET, "hello world", "REDAC", "ticket", PROJECT_PATTERNS[0]]) {
        expect(output).not.toContain(stored);
      }
    }
  });

  it("exits 0 when the only findings are drift", async () => {
    const { paths, cwd } = makeHome();
    migratedStore(projectDir(cwd, paths), (db) => addMessage(db, addConversation(db, "s1"), 0, `key ${SECRET}`));

    const { exitCode, report } = await scan([], cwd, paths);

    expect(exitCode).toBe(0);
    expect(report.totals).toEqual({ rows: 1, drift: 1, scrubbedOnWriteDrift: 1, residual: 0 });
  });

  it("reads past the first page of a column", async () => {
    const { paths, cwd } = makeHome();
    let lastMessageId = 0;
    migratedStore(projectDir(cwd, paths), (db) => {
      const conversation = addConversation(db, "s1");
      db.exec("BEGIN");
      for (let seq = 0; seq < PAGE_ROWS; seq++) addMessage(db, conversation, seq, "clean");
      lastMessageId = addMessage(db, conversation, PAGE_ROWS, `key ${SECRET}`);
      db.exec("COMMIT");
    });

    const { report } = await scan([], cwd, paths);

    expect(report.stores[0].columns[0]).toMatchObject({ column: "messages.content", rows: PAGE_ROWS + 1, drift: [lastMessageId] });
  });

  it("exits 0 and scans nothing when the current project has no store", async () => {
    const { paths, cwd } = makeHome();

    const { exitCode, report } = await scan([], cwd, paths);

    expect(exitCode).toBe(0);
    expect(report).toMatchObject({ stores: [], errors: [] });
  });

  it("exits 2 on an invalid config", async () => {
    const { paths, cwd } = makeHome();
    mkdirSync(dirname(paths.configPath), { recursive: true });
    writeFileSync(paths.configPath, JSON.stringify({ timeline: { generationEnabled: "yes" } }));

    const result = await handleSensitive(["scan"], cwd, paths);

    expect(result.exitCode).toBe(2);
    expect(result.stdout).toMatch(/^Error: /);
  });

  it("scans an older store without migrating or writing it", async () => {
    const { paths, cwd } = makeHome();
    const dir = projectDir(cwd, paths);
    mkdirSync(dir, { recursive: true });
    const dbPath = join(dir, "db.sqlite");
    const legacy = new DatabaseSync(dbPath);
    legacy.exec("CREATE TABLE messages (message_id INTEGER PRIMARY KEY, content TEXT NOT NULL)");
    legacy.prepare("INSERT INTO messages (content) VALUES (?)").run(`key ${SECRET}`);
    legacy.close();
    const before = fileDigest(dbPath);

    const { exitCode, report } = await scan([], cwd, paths);

    expect(exitCode).toBe(0);
    const [store] = report.stores;
    expect(store.columns.find((column) => column.column === "messages.content")).toMatchObject({ present: true, drift: [1] });
    expect(store.columns.filter((column) => !column.present).map((column) => column.column)).toEqual([
      "message_parts.text_content", "message_parts.tool_input", "transcript_tool_calls.input",
      "summaries.content", "promoted.content", "session_instructions.content",
    ]);
    expect(store.keyMismatchConversations).toEqual([]);
    // A writable open would switch the file to WAL or migrate it; either changes these bytes.
    expect(fileDigest(dbPath)).toBe(before);
  });

  it("scans every store with --all and fails visibly on one it cannot read, even past a residual row", async () => {
    const { paths, cwd } = makeHome();
    migratedStore(join(paths.projectsDir, "a-store"), (db) => addMessage(db, addConversation(db, "s1"), 0, "ZZ[REDACTED]"));
    writeFileSync(join(paths.projectsDir, "a-store", "sensitive-patterns.txt"), PROJECT_PATTERNS.join("\n") + "\n");
    mkdirSync(join(paths.projectsDir, "b-store"));
    writeFileSync(join(paths.projectsDir, "b-store", "db.sqlite"), "not a database, padded to a page size".repeat(200));
    mkdirSync(join(paths.projectsDir, "no-store"));

    const { exitCode, report } = await scan(["--all"], cwd, paths);

    // An incomplete scan cannot vouch for anything, so 2 outranks the residual row's 1.
    expect(exitCode).toBe(2);
    expect(report.totals.residual).toBe(1);
    expect(report.stores.map((store) => store.project)).toEqual(["a-store"]);
    expect(report.errors.map((failure) => failure.project)).toEqual(["b-store"]);
  });

  it("rejects an unknown option with exit 2", async () => {
    const { paths, cwd } = makeHome();
    const result = await handleSensitive(["scan", "--apply"], cwd, paths);
    expect(result.exitCode).toBe(2);
    expect(result.stdout).toContain("Usage: lcm sensitive scan");
  });

  it("exits 2 when --all finds no store, so a mistyped LCM_HOME cannot pass a gate", async () => {
    const { paths, cwd } = makeHome();

    const result = await handleSensitive(["scan", "--all"], cwd, paths);

    expect(result.exitCode).toBe(2);
    expect(result.stdout).toBe(`Error: no lcm stores under ${paths.projectsDir}\n`);
  });

  it("exits 2, not the 1 of residual rows, when the projects directory cannot be listed", async () => {
    const { paths, cwd } = makeHome();
    mkdirSync(dirname(paths.projectsDir), { recursive: true });
    writeFileSync(paths.projectsDir, "a file where the directory belongs");

    const result = await handleSensitive(["scan", "--all"], cwd, paths);

    expect(result.exitCode).toBe(2);
    expect(result.stdout).toMatch(/^Error: ENOTDIR/);
  });
});

describe("lcm sensitive command", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    process.exitCode = undefined;
  });

  it("sets the exit code instead of exiting, so a report written to a pipe is flushed first", async () => {
    const { paths } = makeHome();
    migratedStore(join(paths.projectsDir, "a-store"), (db) => addMessage(db, addConversation(db, "s1"), 0, "ZZ[REDACTED]"));
    writeFileSync(join(paths.projectsDir, "a-store", "sensitive-patterns.txt"), PROJECT_PATTERNS.join("\n") + "\n");
    vi.stubEnv("LCM_HOME", paths.home);
    const exit = vi.spyOn(process, "exit").mockImplementation(() => { throw new Error("process.exit called"); });
    const write = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    const program = new Command();
    registerSensitiveCommand(program);

    await program.parseAsync(["sensitive", "scan", "--all", "--json"], { from: "user" });

    expect(exit).not.toHaveBeenCalled();
    expect(process.exitCode).toBe(1);
    expect(JSON.parse(String(write.mock.calls[0][0]))).toMatchObject({ totals: { residual: 1 } });
  });
});
