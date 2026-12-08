import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import type { DatabaseSync } from "node:sqlite";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { openStandaloneLcmConnection } from "../../src/db/connection.js";
import { runLcmMigrations } from "../../src/db/migration.js";
import { ensureTimelineOwner } from "../../src/db/project-timeline.js";
import { projectDbPath } from "../../src/daemon/project.js";
import { createLcmPaths, type LcmPaths } from "../../src/lcm-paths.js";
import { ConversationStore } from "../../src/store/conversation-store.js";
import { SummaryStore } from "../../src/store/summary-store.js";
import { formatVerifyReport, verifyExitCode, verifyStores, type VerifyReport } from "../../src/doctor/store-verify.js";
import { childEnvWithHome } from "../helpers/user-home.js";

const runtime = vi.hoisted(() => ({ fts5: true }));
vi.mock("../../src/db/features.js", async (original) => {
  const actual = await original<typeof import("../../src/db/features.js")>();
  return { getLcmDbFeatures: (db: DatabaseSync) => ({ fts5Available: runtime.fts5 && actual.getLcmDbFeatures(db).fts5Available }) };
});
// Changes the stores once, inside verify's read transaction, after S1 to C1 have read and before C2 does.
const midRun = vi.hoisted(() => ({ beforeC2: undefined as (() => void) | undefined }));
vi.mock("../../src/store/context-coverage.js", async (original) => {
  const actual = await original<typeof import("../../src/store/context-coverage.js")>();
  return {
    ...actual,
    countContextCoverage: (...args: Parameters<typeof actual.countContextCoverage>) => {
      const change = midRun.beforeC2;
      midRun.beforeC2 = undefined;
      change?.();
      return actual.countContextCoverage(...args);
    },
  };
});

let root: string;
let paths: LcmPaths;
const open: DatabaseSync[] = [];
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "lcm-verify-"));
  paths = createLcmPaths(join(root, "home"));
});
afterEach(() => {
  runtime.fts5 = true;
  midRun.beforeC2 = undefined;
  for (const db of open.splice(0)) db.close();
  rmSync(root, { recursive: true, force: true });
});

/** One compaction cycle: two messages under a leaf, the leaf under a condensed summary, two raw messages after it. */
async function compactedConversation(db: DatabaseSync, name: string) {
  const conversations = new ConversationStore(db);
  const summaries = new SummaryStore(db);
  const { conversationId } = await conversations.getOrCreateConversation(`${name}-session`);
  const messages = await conversations.createMessagesBulk([0, 1, 2, 3].map(seq => ({
    conversationId, seq, role: "user" as const, content: `message ${seq}`, tokenCount: 1,
  })));
  const messageIds = messages.map(message => message.messageId);
  await summaries.appendContextMessages(conversationId, messageIds);
  await summaries.insertSummary({ summaryId: `${name}-leaf`, conversationId, kind: "leaf", depth: 0, content: "leaf", tokenCount: 1 });
  await summaries.linkSummaryToMessages(`${name}-leaf`, messageIds.slice(0, 2));
  await summaries.replaceContextRangeWithSummary({ conversationId, startOrdinal: 0, endOrdinal: 1, summaryId: `${name}-leaf` });
  await summaries.insertSummary({ summaryId: `${name}-condensed`, conversationId, kind: "condensed", depth: 1, content: "condensed", tokenCount: 1 });
  await summaries.linkSummaryToParents(`${name}-condensed`, [`${name}-leaf`]);
  await summaries.replaceContextRangeWithSummary({ conversationId, startOrdinal: 0, endOrdinal: 0, summaryId: `${name}-condensed` });
  return { conversations, summaries, conversationId, messageIds, leaf: `${name}-leaf`, condensed: `${name}-condensed` };
}

async function healthyStore(name = "project") {
  const cwd = join(root, name);
  mkdirSync(cwd, { recursive: true });
  const db = openStandaloneLcmConnection(projectDbPath(cwd, paths));
  open.push(db);
  runLcmMigrations(db);
  return { cwd, db, ...await compactedConversation(db, name) };
}

/** A store directory under the projects dir, for the stores only --all finds. */
function storePath(name: string): string {
  mkdirSync(join(paths.projectsDir, name), { recursive: true });
  return join(paths.projectsDir, name, "db.sqlite");
}

const ALL_PASS = { S1: "pass", S2: "pass", D1: "pass", D2: "pass", D3: "pass", D4: "pass", C1: "pass", C2: "pass", C3: "pass", F1: "pass", T1: "pass" };
const verify = (cwd: string, full = false): VerifyReport => verifyStores(paths, { cwd, all: false, full });
const verifyAll = (): VerifyReport => verifyStores(paths, { cwd: root, all: true, full: false });
const check = (report: VerifyReport, id: string) => {
  const found = report.stores[0].checks.find(entry => entry.id === id);
  if (!found) throw new Error(`no ${id} check`);
  return found;
};
const statuses = (report: VerifyReport) => Object.fromEntries(report.stores[0].checks.map(entry => [entry.id, entry.status]));

describe("verifyStores", () => {
  it("passes every check on a sound store and checks its FTS indexes", async () => {
    const { cwd } = await healthyStore();
    const report = verify(cwd);
    expect(statuses(report)).toEqual(ALL_PASS);
    expect(check(report, "S1").message).toContain("FTS indexes checked: messages_fts, summaries_fts, promoted_fts");
    expect(report.pragma).toBe("quick_check");
    expect(verifyExitCode(report)).toBe(0);
  });

  it.each([false, true])("S1 fails on an FTS index that no longer matches its content (full: %s)", async (full) => {
    const { cwd, db, messageIds } = await healthyStore();
    // Node 22 has no defensive flag and already allows writes to FTS shadow tables.
    db.enableDefensive?.(false);
    db.prepare("UPDATE messages_fts_content SET c0 = 'unrelated words' WHERE id = ?").run(messageIds[3]);
    const report = verify(cwd, full);
    expect(report.pragma).toBe(full ? "integrity_check" : "quick_check");
    expect(check(report, "S1")).toMatchObject({ status: "fail", count: 1 });
    expect(check(report, "S1").message).toMatch(new RegExp(`^${report.pragma}: 1 problems: .*messages_fts`));
    expect(verifyExitCode(report)).toBe(1);
  });

  it("S1 warns that the FTS index was not checked when the runtime lacks FTS5, and F1 is skipped", async () => {
    const { cwd } = await healthyStore();
    runtime.fts5 = false;
    const report = verify(cwd);
    expect(check(report, "S1")).toMatchObject({ status: "warn", count: 0 });
    expect(check(report, "S1").message).toContain("FTS index not checked");
    expect(check(report, "F1").status).toBe("skip");
    expect(verifyExitCode(report)).toBe(2);
  });

  it("S2 fails on a source link to a deleted message", async () => {
    const { cwd, db, messageIds } = await healthyStore();
    db.exec("PRAGMA foreign_keys = OFF");
    db.prepare("DELETE FROM messages_fts WHERE rowid = ?").run(messageIds[0]);
    db.prepare("DELETE FROM messages WHERE message_id = ?").run(messageIds[0]);
    const report = verify(cwd);
    expect(check(report, "S2")).toMatchObject({ status: "fail", count: 1 });
    expect(check(report, "S2").message).toContain("summary_messages -> messages: 1");
  });

  it("D1 fails on summaries that cite another conversation's message or summary", async () => {
    const { cwd, db, summaries, leaf, condensed } = await healthyStore();
    const other = await compactedConversation(db, "other");
    await summaries.linkSummaryToMessages(leaf, [other.messageIds[3]]);
    await summaries.linkSummaryToParents(condensed, [other.leaf]);
    const report = verify(cwd);
    expect(check(report, "D1")).toMatchObject({ status: "fail", count: 2 });
    expect(check(report, "C2").status).toBe("pass");
  });

  it("D2 fails on a leaf without source messages and a condensed summary without source summaries, which C3 also reports", async () => {
    const { cwd, summaries, conversationId } = await healthyStore();
    await summaries.insertSummary({ summaryId: "unlinked-leaf", conversationId, kind: "leaf", depth: 0, content: "nothing", tokenCount: 1 });
    await summaries.insertSummary({ summaryId: "unlinked-condensed", conversationId, kind: "condensed", depth: 1, content: "nothing", tokenCount: 1 });
    const report = verify(cwd);
    expect(check(report, "D2")).toMatchObject({ status: "fail", count: 2 });
    expect(check(report, "D2").message).toContain("(unlinked-condensed, unlinked-leaf)");
    expect(check(report, "C3")).toMatchObject({ status: "warn", count: 2 });
  });

  it("D3 warns on a source at the same depth without a cycle, and D4 fails once the link closes one", async () => {
    const { cwd, db, summaries, conversationId, leaf, condensed } = await healthyStore();
    await summaries.insertSummary({ summaryId: "same-depth", conversationId, kind: "condensed", depth: 1, content: "peer", tokenCount: 1 });
    await summaries.linkSummaryToParents("same-depth", [condensed]);
    db.prepare("INSERT INTO context_items (conversation_id, ordinal, item_type, summary_id) VALUES (?, 100, 'summary', 'same-depth')").run(conversationId);
    let report = verify(cwd);
    expect(check(report, "D3")).toMatchObject({ status: "warn", count: 1 });
    expect(check(report, "D4")).toMatchObject({ status: "pass", count: 0 });

    await summaries.linkSummaryToParents(leaf, ["same-depth"]);
    report = verify(cwd);
    expect(check(report, "D3")).toMatchObject({ status: "warn", count: 2 });
    expect(check(report, "D4")).toMatchObject({ status: "fail" });
    expect(check(report, "D4").message).toContain(leaf);
  });

  it("C1 fails on context items that point at another conversation's message or summary", async () => {
    const { cwd, db, conversationId } = await healthyStore();
    const other = await compactedConversation(db, "other");
    db.prepare("INSERT INTO context_items (conversation_id, ordinal, item_type, message_id) VALUES (?, 100, 'message', ?)").run(conversationId, other.messageIds[3]);
    db.prepare("INSERT INTO context_items (conversation_id, ordinal, item_type, summary_id) VALUES (?, 101, 'summary', ?)").run(conversationId, other.condensed);
    const report = verify(cwd);
    expect(check(report, "C1")).toMatchObject({ status: "fail", count: 2 });
  });

  it("C2 fails on a message missing from context and one covered twice", async () => {
    const { cwd, db, summaries, conversationId, messageIds } = await healthyStore();
    db.prepare("DELETE FROM context_items WHERE message_id = ?").run(messageIds[2]);
    await summaries.appendContextMessages(conversationId, [messageIds[3]]);
    const report = verify(cwd);
    expect(check(report, "C2")).toMatchObject({ status: "fail", count: 2 });
    expect(check(report, "C2").message).toContain("1 messages not covered by context and 1 covered more than once, in 1 conversations");
    expect(verifyExitCode(report)).toBe(1);
  });

  it("F1 warns on FTS rows missing or without a source row while the FTS indexes themselves stay sound", async () => {
    const { cwd, db, messageIds, leaf } = await healthyStore();
    db.prepare("DELETE FROM messages_fts WHERE rowid = ?").run(messageIds[1]);
    db.prepare("DELETE FROM summaries_fts WHERE summary_id = ?").run(leaf);
    db.prepare("INSERT INTO summaries_fts (summary_id, content) VALUES ('deleted-summary', 'stale')").run();
    // Archiving a memory removes its FTS row; this one kept it.
    const archived = db.prepare("INSERT INTO promoted (id, content, project_id, archived_at) VALUES ('archived', 'old', 'project', datetime('now'))").run();
    db.prepare("INSERT INTO promoted_fts (rowid, content, tags) VALUES (?, 'old', '[]')").run(archived.lastInsertRowid);
    const report = verify(cwd);
    expect(check(report, "S1").status).toBe("pass");
    expect(check(report, "F1")).toMatchObject({ status: "warn", count: 4 });
    expect(check(report, "F1").message).toBe(
      "messages_fts 1 missing, 0 without a source row; summaries_fts 1 missing, 1 without a source row; promoted_fts 0 missing, 1 without a source row");
  });

  it("T1 warns on a cursor past the end of its transcript and only counts a vanished or replaced one", async () => {
    const { cwd, db, conversations, conversationId } = await healthyStore();
    const transcript = join(root, "transcript.jsonl");
    writeFileSync(transcript, "{}\n");
    const stats = statSync(transcript, { bigint: true });
    const cursor = db.prepare(`INSERT INTO codex_ingest_cursors
      (conversation_id, transcript_path, byte_offset, message_count, file_device, file_inode, record_boundary) VALUES (?, ?, ?, 0, ?, ?, 1)`);
    cursor.run(conversationId, transcript, 3, stats.dev.toString(), stats.ino.toString());
    const other = await conversations.getOrCreateConversation("vanished-session");
    cursor.run(other.conversationId, join(root, "vanished.jsonl"), 10, "1", "1");
    // Another device or another inode is another file; its longer offset says nothing about this one.
    const otherDevice = await conversations.getOrCreateConversation("other-device-session");
    cursor.run(otherDevice.conversationId, transcript, 99, `${stats.dev}0`, stats.ino.toString());
    const otherInode = await conversations.getOrCreateConversation("other-inode-session");
    cursor.run(otherInode.conversationId, transcript, 99, stats.dev.toString(), `${stats.ino}0`);
    expect(check(verify(cwd), "T1")).toMatchObject({ status: "pass", count: 0 });

    db.prepare("UPDATE codex_ingest_cursors SET byte_offset = 4 WHERE conversation_id = ?").run(conversationId);
    const report = verify(cwd);
    expect(check(report, "T1")).toMatchObject({ status: "warn", count: 1 });
    expect(check(report, "T1").message).toContain("1 of 4 cursors past the end of their transcript; 2 transcripts replaced, 1 gone");
  });

  it("leaves the project timeline's summaries out of the lineage and context checks", async () => {
    const { cwd, db, summaries, messageIds, condensed } = await healthyStore();
    // Timeline digests cite session messages and session summaries of any depth by design.
    const owner = ensureTimelineOwner(db);
    await summaries.insertSummary({ summaryId: "timeline-digest", conversationId: owner, kind: "leaf", depth: 0, content: "digest", tokenCount: 1 });
    await summaries.linkSummaryToMessages("timeline-digest", [messageIds[3]]);
    await summaries.insertSummary({ summaryId: "timeline-recap", conversationId: owner, kind: "leaf", depth: 0, content: "recap", tokenCount: 1 });
    await summaries.linkSummaryToParents("timeline-recap", [condensed]);
    expect(statuses(verify(cwd))).toEqual(ALL_PASS);
  });

  it("opens an old store read-only, skips the checks whose tables it lacks and leaves its file unchanged", async () => {
    await healthyStore();
    const legacyPath = storePath("legacy");
    const legacy = openStandaloneLcmConnection(legacyPath);
    legacy.exec("CREATE TABLE conversations (conversation_id INTEGER PRIMARY KEY, session_id TEXT NOT NULL)");
    // A rollback-journal store: a writable open would switch it to WAL in its header.
    legacy.exec("PRAGMA journal_mode = DELETE");
    legacy.close();
    const before = readFileSync(legacyPath);
    const report = verifyAll();
    expect(report.stores).toHaveLength(2);
    const legacyReport = report.stores.find(store => store.store === "legacy");
    expect(legacyReport?.checks.find(entry => entry.id === "T1")).toMatchObject({ status: "skip", message: "skipped: schema lacks codex_ingest_cursors" });
    expect(legacyReport?.checks.find(entry => entry.id === "D2")?.message).toBe("skipped: schema lacks summaries, summary_messages, summary_parents");
    expect(legacyReport?.status).toBe("pass");
    expect(readFileSync(legacyPath).equals(before)).toBe(true);
  });

  it("reads one snapshot, whatever the writer holds or commits during the run", async () => {
    const { cwd, db, conversationId } = await healthyStore();
    db.exec("BEGIN IMMEDIATE");
    db.prepare("INSERT INTO messages (conversation_id, seq, role, content, token_count) VALUES (?, 99, 'user', 'not in context', 1)").run(conversationId);
    // Without one read transaction, C2 would read this commit and find the message uncovered.
    midRun.beforeC2 = () => db.exec("COMMIT");
    const started = performance.now();
    const report = verify(cwd);
    // Well under the 5 s busy timeout: the reader never waited for the writer.
    expect(performance.now() - started).toBeLessThan(4_000);
    expect(report.status).toBe("pass");
    expect(check(verify(cwd), "C2")).toMatchObject({ status: "fail", count: 1 });
  });

  it("fails a store it cannot open, read or check, and goes on to the next", async () => {
    const sound = openStandaloneLcmConnection(storePath("a-sound"));
    runLcmMigrations(sound);
    sound.close();
    writeFileSync(storePath("b-not-a-database"), "not a database");
    const oldCursors = openStandaloneLcmConnection(storePath("c-old-cursors"));
    oldCursors.exec("CREATE TABLE codex_ingest_cursors (transcript_path TEXT)");
    oldCursors.close();
    writeFileSync(storePath("d-removed"), "");
    // Store cleanup can move a store away while --all runs.
    midRun.beforeC2 = () => rmSync(join(paths.projectsDir, "d-removed"), { recursive: true });
    const report = verifyAll();
    const found = (store: string, id: string) => report.stores.find(entry => entry.store === store)?.checks.find(entry => entry.id === id);
    expect(report.stores.map(store => [store.store, store.status])).toEqual([
      ["a-sound", "pass"], ["b-not-a-database", "fail"], ["c-old-cursors", "fail"], ["d-removed", "fail"],
    ]);
    expect(found("b-not-a-database", "S1")?.message).toMatch(/^could not read: /);
    expect(found("c-old-cursors", "T1")).toMatchObject({ status: "fail", message: expect.stringMatching(/^could not run: /) });
    expect(found("d-removed", "S1")?.message).toMatch(/^could not open: /);
    expect(verifyExitCode(report)).toBe(1);
  });

  it("refuses to verify nothing: a directory without a store, or a home without any", () => {
    expect(() => verify(join(root, "nowhere"))).toThrow(/No lcm store for/);
    const noStores = `No lcm stores under ${paths.projectsDir}`;
    expect(verifyAll).toThrow(noStores);
    // A project directory without its db.sqlite holds no store either.
    mkdirSync(join(paths.projectsDir, "stray"), { recursive: true });
    expect(verifyAll).toThrow(noStores);
  });

  it("formats one line per check and a tally", async () => {
    const { cwd } = await healthyStore();
    const text = formatVerifyReport(verify(cwd));
    expect(text).toContain("lcm verify (quick_check): 1 store");
    expect(text).toMatch(/ {2}pass {2}C2 {2}Context coverage: 0 messages not covered/);
    expect(text).toContain("0 failed · 0 with warnings · 1 passed");
  });
});

describe("lcm verify", () => {
  const cli = resolve("dist/bin/lcm.js");
  const run = (cwd: string, ...args: string[]) => spawnSync(process.execPath, [cli, "verify", ...args], {
    cwd, encoding: "utf8", env: { ...childEnvWithHome(root), LCM_HOME: paths.home },
  });

  it("prints JSON and exits 0, 2 or 1 by the worst status", async () => {
    const { cwd, summaries, conversationId } = await healthyStore();
    let result = run(cwd, "--json");
    expect(result.status).toBe(0);
    expect(JSON.parse(result.stdout)).toMatchObject({ pragma: "quick_check", status: "pass", stores: [{ status: "pass" }] });

    await summaries.insertSummary({ summaryId: "orphan-condensed", conversationId, kind: "condensed", depth: 2, content: "orphan", tokenCount: 1 });
    await summaries.linkSummaryToParents("orphan-condensed", ["project-condensed"]);
    result = run(cwd, "--json", "--full");
    expect(result.status).toBe(2);
    const full = JSON.parse(result.stdout) as VerifyReport;
    expect(full).toMatchObject({ pragma: "integrity_check", status: "warn" });
    expect(full.stores[0].checks.find(entry => entry.id === "S1")?.message).toMatch(/^integrity_check: ok/);

    await summaries.insertSummary({ summaryId: "unlinked-leaf", conversationId, kind: "leaf", depth: 0, content: "nothing", tokenCount: 1 });
    result = run(cwd);
    expect(result.status).toBe(1);
    expect(result.stdout).toContain("fail  D2  Summaries without sources");
  });

  it("exits 1 with a message when the directory has no store", () => {
    const cwd = join(root, "empty");
    mkdirSync(cwd, { recursive: true });
    const result = run(cwd);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("No lcm store for");
  });

  it("checks the stores under --all from a directory without one, and exits 1 when there is none", async () => {
    let result = run(root, "--all");
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("No lcm stores under");

    await healthyStore();
    result = run(root, "--all", "--json");
    expect(result.status).toBe(0);
    expect(JSON.parse(result.stdout)).toMatchObject({ status: "pass", stores: [{ status: "pass" }] });
  });
});
