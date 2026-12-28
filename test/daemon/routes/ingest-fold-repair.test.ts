import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SessionCapture } from "../../../src/capture.js";
import { DaemonClient } from "../../../src/daemon/client.js";
import { loadDaemonConfig } from "../../../src/daemon/config.js";
import { claudeProjectSlug, projectDbPath, projectDir } from "../../../src/daemon/project.js";
import { createDaemon, type DaemonInstance } from "../../../src/daemon/server.js";
import { runLcmMigrations } from "../../../src/db/migration.js";
import { expandFoldedRows } from "../../../src/import.js";
import { lcmHome } from "../../../src/lcm-home.js";
import { createLcmPaths } from "../../../src/lcm-paths.js";
import { ScrubEngine } from "../../../src/scrub.js";
import { ConversationStore } from "../../../src/store/conversation-store.js";

const paths = createLcmPaths(lcmHome());
const dirs: string[] = [];
let daemon: DaemonInstance | undefined;
afterEach(async () => {
  vi.unstubAllEnvs();
  if (daemon) await daemon.stop();
  daemon = undefined;
  for (const cwd of dirs.splice(0)) {
    rmSync(projectDir(cwd, paths), { recursive: true, force: true });
    rmSync(cwd, { recursive: true, force: true });
  }
});

/** A project whose store holds one placeholder per session, captured before the stash had the originals. */
async function foldedProject(sessionIds: string[]) {
  const cwd = mkdtempSync(join(tmpdir(), "lcm-fold-route-"));
  dirs.push(cwd);
  const stash = join(cwd, "stash");
  mkdirSync(stash);
  vi.stubEnv("TOKENADE_STASH_DIR", stash);
  const claudeProjectsDir = join(cwd, "claude-projects");
  const transcriptDir = join(claudeProjectsDir, claudeProjectSlug(cwd));
  mkdirSync(transcriptDir, { recursive: true });
  mkdirSync(projectDir(cwd, paths), { recursive: true });
  const dbPath = projectDbPath(cwd, paths);
  const db = new DatabaseSync(dbPath);
  const originals = new Map<string, string>();
  try {
    runLcmMigrations(db);
    for (const sessionId of sessionIds) {
      const output = `original output of ${sessionId}\n${"a long tool output line\n".repeat(120)}`;
      const hash = createHash("sha256").update(output).digest("hex").slice(0, 12);
      const path = join(transcriptDir, `${sessionId}.jsonl`);
      writeFileSync(path, JSON.stringify({ message: { role: "user", content: [{ type: "tool_result", tool_use_id: "call",
        content: `[tokenade:elided 700 tokens on cold resume — recover: tokenade expand-ref ${hash}]` }] } }) + "\n");
      await new SessionCapture(db, "test-project", new ScrubEngine([], [])).captureTranscript({ sessionId, cwd, transcriptPath: path, client: "claude" });
      writeFileSync(join(stash, `${hash}.txt`), output);
      originals.set(sessionId, output);
    }
  } finally { db.close(); }
  const stored = async (sessionId: string) => {
    const read = new DatabaseSync(dbPath, { readOnly: true });
    try { return (await new ConversationStore(read).getSessionMessages(sessionId)).map((row) => row.content); } finally { read.close(); }
  };
  return { cwd, dbPath, claudeProjectsDir, transcriptDir, originals, stored, options: { paths, cwd, _claudeProjectsDir: claudeProjectsDir } };
}

async function daemonClient(cwd: string): Promise<DaemonClient> {
  daemon = await createDaemon(loadDaemonConfig("/nonexistent", { daemon: { port: 0 } }));
  return new DaemonClient(`http://127.0.0.1:${daemon.address().port}`, join(cwd, "missing-token"));
}

describe("claude import --rebuild --expand-folds", () => {
  it("leaves an excluded worker session alone and still repairs the others", async () => {
    const { cwd, dbPath, originals, stored, options } = await foldedProject(["a-worker", "b-session"]);
    const db = new DatabaseSync(dbPath);
    try {
      db.prepare("INSERT INTO summarize_workers (session_id, cwd, client, state) VALUES ('a-worker', ?, 'claude', 'finished')").run(cwd);
    } finally { db.close(); }
    const run = await expandFoldedRows(await daemonClient(cwd), { ...options, apply: true });
    expect(run.failedProjects).toEqual([]);
    expect(run.sessions).toEqual([
      expect.objectContaining({ plan: expect.objectContaining({ sessionId: "a-worker", kind: "unavailable", rows: [], kept: 1 }) }),
      expect.objectContaining({ repaired: 1, plan: expect.objectContaining({ sessionId: "b-session", kind: "repairable" }) }),
    ]);
    expect(await stored("b-session")).toEqual([originals.get("b-session")]);
    expect((await stored("a-worker"))[0]).toContain("[tokenade:elided ");
  });

  it("uses the copy of the transcript that holds the folded rows", async () => {
    const { cwd, claudeProjectsDir, transcriptDir, originals, stored, options } = await foldedProject(["copied"]);
    const own = join(transcriptDir, "copied.jsonl");
    const elsewhere = join(claudeProjectsDir, "-another-folder");
    mkdirSync(elsewhere);
    const folded = join(elsewhere, "copied.jsonl");
    writeFileSync(folded, readFileSync(own));
    writeFileSync(own, JSON.stringify({ message: { role: "user", content: "an older copy" } }) + "\n");
    const run = await expandFoldedRows(await daemonClient(cwd), { ...options, apply: true });
    expect(run.sessions).toEqual([expect.objectContaining({ transcriptPath: folded, repaired: 1 })]);
    expect(await stored("copied")).toEqual([originals.get("copied")]);
  });

  it("asks a daemon without this repair for nothing it would rebuild, and stops there", async () => {
    const { options } = await foldedProject(["first", "second"]);
    const post = vi.fn(async (_path: string, _body: Record<string, unknown>) => ({ ingested: 0, totalTokens: 0 }));
    const run = await expandFoldedRows({ post } as unknown as DaemonClient, { ...options, apply: true });
    expect(post).toHaveBeenCalledTimes(1);
    expect(post.mock.calls[0][1]).not.toHaveProperty("rebuild");
    expect(run.failedProjects).toEqual([expect.objectContaining({ error: expect.stringContaining("does not support --expand-folds") })]);
  });

  it("reports the backup of a repair that failed after it, and goes on without a second one", async () => {
    const { options } = await foldedProject(["first", "second"]);
    const post = vi.fn(async (_path: string, body: Record<string, unknown>) => {
      if (body.session_id === "first") throw Object.assign(new Error("folded message 1 changed before repair"), { body: { backupPath: "/copy.db", removedBackups: [] } });
      return { repair: { sessionId: "second", kind: "repairable", rows: [], calls: [], kept: 0 }, repaired: 1 };
    });
    const run = await expandFoldedRows({ post } as unknown as DaemonClient, { ...options, apply: true });
    expect(run.sessions).toEqual([
      expect.objectContaining({ backupPath: "/copy.db", error: expect.stringContaining("changed before repair") }),
      expect.objectContaining({ repaired: 1 }),
    ]);
    expect(post.mock.calls.map(([, body]) => body.backup)).toEqual([true, undefined]);
  });

  it("previews without writes, then backs up and restores stored placeholders through the daemon", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "lcm-fold-route-"));
    dirs.push(cwd);
    const stash = join(cwd, "stash");
    mkdirSync(stash);
    vi.stubEnv("TOKENADE_STASH_DIR", stash);
    const sessionId = "fold-repair-route";
    const claudeProjectsDir = join(homedir(), ".claude", "projects");
    const transcriptDir = join(claudeProjectsDir, claudeProjectSlug(cwd));
    mkdirSync(transcriptDir, { recursive: true });
    const path = join(transcriptDir, `${sessionId}.jsonl`);
    const output = `findable_original_output\n${"a long tool output line\n".repeat(120)}`;
    const hash = createHash("sha256").update(output).digest("hex").slice(0, 12);
    const placeholder = `[tokenade:elided 700 tokens on cold resume — recover: tokenade expand-ref ${hash}]`;
    writeFileSync(path, [
      { message: { role: "assistant", content: [{ type: "tool_use", id: "call", name: "Read", input: { file_path: "a.txt" } }] } },
      { message: { role: "user", content: [{ type: "tool_result", tool_use_id: "call", content: placeholder }] } },
    ].map((row) => JSON.stringify(row)).join("\n") + "\n");
    mkdirSync(projectDir(cwd, paths), { recursive: true });
    const dbPath = projectDbPath(cwd, paths);
    const db = new DatabaseSync(dbPath);
    try {
      runLcmMigrations(db);
      // Captured while the stash lacked the original: the placeholder is what got stored.
      await new SessionCapture(db, "test-project", new ScrubEngine([], [])).captureTranscript({ sessionId, cwd, transcriptPath: path, client: "claude" });
    } finally { db.close(); }
    writeFileSync(join(stash, `${hash}.txt`), output);

    const options = { paths, cwd, _claudeProjectsDir: claudeProjectsDir };
    const preview = await expandFoldedRows(undefined, options);
    expect(preview.sessions).toEqual([expect.objectContaining({ plan: expect.objectContaining({ kind: "repairable", kept: 0 }) })]);
    expect(preview.sessions[0].plan.rows).toHaveLength(1);
    const before = new DatabaseSync(dbPath, { readOnly: true });
    try {
      expect((await new ConversationStore(before).getSessionMessages(sessionId)).map((row) => row.content)).toEqual(["Read", placeholder]);
    } finally { before.close(); }

    daemon = await createDaemon(loadDaemonConfig("/nonexistent", { daemon: { port: 0 } }));
    const client = new DaemonClient(`http://127.0.0.1:${daemon.address().port}`, join(cwd, "missing-token"));
    const applied = await expandFoldedRows(client, { ...options, apply: true });
    expect(applied.sessions[0]).toMatchObject({ repaired: 1, plan: { kind: "repairable" } });
    expect(existsSync(applied.sessions[0].backupPath!)).toBe(true);
    const read = new DatabaseSync(dbPath, { readOnly: true });
    try {
      const store = new ConversationStore(read);
      const rows = await store.getSessionMessages(sessionId);
      expect(rows.map((row) => row.content)).toEqual(["Read", output]);
      expect(store.searchMessagesSync({ mode: "full_text", query: "findable_original_output" }).map((row) => row.messageId)).toContain(rows[1].messageId);
    } finally { read.close(); }
    expect((await expandFoldedRows(undefined, options)).sessions).toEqual([]);
  });
});
