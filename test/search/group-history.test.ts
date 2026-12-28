import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterAll, afterEach, describe, expect, it } from "vitest";
import { openProject, projectRef } from "../../src/daemon/project-group.js";
import { projectDbPath, projectId } from "../../src/daemon/project.js";
import { closeLcmConnection, getLcmConnection } from "../../src/db/connection.js";
import { runLcmMigrations } from "../../src/db/migration.js";
import { createLcmPaths, type LcmPaths } from "../../src/lcm-paths.js";
import { searchHistoryGroup } from "../../src/search/group-history.js";
import { resetMigrationMemo } from "../../src/search/migrated-connection.js";
import { searchNativeHistory, type NativeHistoryHit } from "../../src/search/native-history.js";
import { ConversationStore } from "../../src/store/conversation-store.js";

/** An isolated base dir, so these tests never touch the developer's own store. */
const base = realpathSync(mkdtempSync(join(tmpdir(), "lcm-history-union-base-")));
const paths: LcmPaths = createLcmPaths(base);

const tempDirs: string[] = [];
afterEach(() => { resetMigrationMemo(); for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });
afterAll(() => rmSync(base, { recursive: true, force: true }));

const LCM = "git@github.com:lossless-claude/lcm.git";
const QUERY = "compaction";

/** A checkout of `remote` holding one session per entry of `messages`; no database when there are none. */
async function checkout(remote: string, name: string, messages: string[]): Promise<string> {
  const cwd = realpathSync(mkdtempSync(join(tmpdir(), "lcm-history-union-repo-")));
  tempDirs.push(cwd);
  execFileSync("git", ["init", "-q"], { cwd, stdio: "ignore" });
  execFileSync("git", ["remote", "add", "origin", remote], { cwd, stdio: "ignore" });
  openProject(cwd, paths);
  if (messages.length === 0) return cwd;

  // The pooled connection's WAL journal keeps the migration sweep from taking seconds per checkout.
  const dbPath = projectDbPath(cwd, paths);
  const db = getLcmConnection(dbPath);
  try {
    runLcmMigrations(db);
    const store = new ConversationStore(db);
    for (const [index, content] of messages.entries()) {
      const conversation = await store.getOrCreateConversation(`${name}-${index}`);
      await store.createMessage({ conversationId: conversation.conversationId, seq: 0, role: "user", content, tokenCount: 8 });
    }
  } finally { closeLcmConnection(dbPath); }
  return cwd;
}

/** What the single-database path returns for one checkout on its own. */
async function nativeHits(cwd: string, limit: number): Promise<NativeHistoryHit[]> {
  const db = new DatabaseSync(projectDbPath(cwd, paths));
  try {
    return await searchNativeHistory(db, { query: QUERY, limit, project: projectRef(cwd) });
  } finally { db.close(); }
}

describe("searchHistoryGroup", () => {
  it("fuses a sibling checkout's history by rank and labels each hit with its project", async () => {
    const here = await checkout(LCM, "here", ["compaction runs lazily after the threshold", "the compaction budget was raised"]);
    const sibling = await checkout(LCM, "sibling", ["compaction is the only LLM step", "we tuned compaction fanout"]);
    const [hereFirst, hereSecond] = await nativeHits(here, 3);
    const [siblingFirst] = await nativeHits(sibling, 3);

    const hits = await searchHistoryGroup(here, { query: QUERY, limit: 3 }, paths);

    // Positions interleave across checkouts: bm25 from two databases is not comparable.
    expect(hits.map((hit) => hit.sessionId)).toEqual([hereFirst.sessionId, siblingFirst.sessionId, hereSecond.sessionId]);
    expect(hits.map((hit) => hit.project)).toEqual([
      { id: projectId(here), cwd: here },
      { id: projectId(sibling), cwd: sibling },
      { id: projectId(here), cwd: here },
    ]);
  });

  it("returns exactly the single-database result for a project alone in its repository", async () => {
    const alone = await checkout("git@github.com:lossless-claude/only-me.git", "alone", [
      "compaction runs lazily", "compaction of nothing", "a compaction fanout",
    ]);
    const expected = await nativeHits(alone, 10);

    const hits = await searchHistoryGroup(alone, { query: QUERY, limit: 10 }, paths);

    expect(expected).toHaveLength(3);
    expect(hits).toEqual(expected);
  });

  it("does not reach a checkout of a different repository", async () => {
    const here = await checkout(LCM, "here", ["compaction runs lazily"]);
    await checkout("git@github.com:lossless-claude/magi.git", "magi", ["compaction elsewhere"]);

    const hits = await searchHistoryGroup(here, { query: QUERY, limit: 10 }, paths);

    expect(hits.map((hit) => hit.project.cwd)).toEqual([here]);
  });

  it("skips a sibling with no database without creating one", async () => {
    const here = await checkout(LCM, "here", ["compaction runs lazily"]);
    const empty = await checkout(LCM, "empty", []);

    const hits = await searchHistoryGroup(here, { query: QUERY, limit: 10 }, paths);

    expect(hits.map((hit) => hit.project.cwd)).toEqual([here]);
    expect(existsSync(projectDbPath(empty, paths))).toBe(false);
  });

  it("drops a sibling whose checkout was removed", async () => {
    const here = await checkout(LCM, "here", ["compaction runs lazily"]);
    const removed = await checkout(LCM, "removed", ["compaction is the only LLM step"]);
    expect((await searchHistoryGroup(here, { query: QUERY, limit: 10 }, paths)).map((hit) => hit.project.cwd)).toContain(removed);

    rmSync(removed, { recursive: true, force: true });
    const hits = await searchHistoryGroup(here, { query: QUERY, limit: 10 }, paths);

    expect(hits.map((hit) => hit.project.cwd)).toEqual([here]);
  });
});
