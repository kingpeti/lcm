import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createIngestHandler } from "../../../src/daemon/routes/ingest.js";
import { createCompactHandler } from "../../../src/daemon/routes/compact.js";
import { loadDaemonConfig } from "../../../src/daemon/config.js";
import { projectDbPath } from "../../../src/daemon/project.js";
import { noopDaemonLog, type DaemonLog } from "../../../src/daemon/log.js";
import { validateCwd } from "../../../src/daemon/validate-cwd.js";
import { ConversationStore } from "../../../src/store/conversation-store.js";
import { SummaryStore } from "../../../src/store/summary-store.js";
import { lcmHome } from "../../../src/lcm-home.js";
import { createLcmPaths } from "../../../src/lcm-paths.js";

const { summarize } = vi.hoisted(() => ({ summarize: vi.fn(async () => "summary of the subagent") }));
vi.mock("../../../src/llm/openai.js", () => ({
  createOpenAISummarizer: () => summarize,
}));

const paths = createLcmPaths(lcmHome());
const dirs: string[] = [];
const rules = [{ name: "wf-all", agentType: "workflow-subagent", action: "noCompact" }];

function writeTranscript(cwd: string, sessionId: string): string {
  const transcriptPath = join(cwd, `${sessionId}.jsonl`);
  writeFileSync(transcriptPath, Array.from({ length: 20 }, (_, index) => JSON.stringify({
    message: { role: index % 2 ? "assistant" : "user", content: `message ${index} ${"content for compaction ".repeat(100)}` },
  })).join("\n") + "\n");
  return transcriptPath;
}

async function storedCounts(cwd: string, sessionId: string): Promise<{ messages: number; summaries: number }> {
  const db = new DatabaseSync(projectDbPath(cwd, paths));
  try {
    const conversation = await new ConversationStore(db).getOrCreateConversation(sessionId);
    return {
      messages: await new ConversationStore(db).getMessageCount(conversation.conversationId),
      summaries: (await new SummaryStore(db).getSummariesByConversation(conversation.conversationId)).length,
    };
  } finally {
    db.close();
  }
}

function replyRecorder() {
  const replied = Promise.withResolvers<{ status: number; body: Record<string, unknown> }>();
  let status = 0;
  const res = {
    writeHead: vi.fn((code: number) => { status = code; return res; }),
    end: vi.fn((data?: string) => { replied.resolve({ status, body: JSON.parse(data || "{}") }); }),
  } as unknown as ServerResponse;
  return { res, replied: replied.promise };
}

const recordingLog = () => ({ ...noopDaemonLog, write: vi.fn<DaemonLog["write"]>() });
const request = {} as IncomingMessage;

describe("capture.rules noCompact", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    summarize.mockClear();
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  function config() {
    return loadDaemonConfig("/nonexistent", {
      llm: { provider: "openai", model: "test-model", apiKey: "test-key", baseURL: "http://localhost:11435/v1" },
      compaction: { liveLeafTrigger: true },
      capture: { rules },
    });
  }

  it.each([
    { name: "keeps the live leaf trigger off a subagent a rule matches", subagentType: "workflow-subagent", requested: 0 },
    { name: "leaves the live leaf trigger to a subagent no rule matches", subagentType: "Explore", requested: 1 },
  ])("$name", async ({ subagentType, requested }) => {
    vi.stubEnv("LCM_LEAF_CHUNK_TOKENS", "1000");
    const cwd = mkdtempSync(join(tmpdir(), "lcm-no-compact-live-"));
    dirs.push(cwd);
    const requestCompaction = vi.fn();
    const log = recordingLog();
    const { res, replied } = replyRecorder();
    await createIngestHandler(config(), paths, log, undefined, requestCompaction)(request, res, JSON.stringify({
      session_id: "agent-sub", cwd, transcript_path: writeTranscript(cwd, "agent-sub"),
      parent_session_id: "parent", subagent_type: subagentType,
    }));
    expect((await replied).status).toBe(200);
    expect(requestCompaction).toHaveBeenCalledTimes(requested);
    const skipped = log.write.mock.calls.filter(([, event]) => event === "compact.skipped").map(([, , fields]) => fields);
    expect(skipped).toEqual(requested ? [] : [{
      cwd: validateCwd(cwd), session_id: "agent-sub", reason: "no-compact-rule", rule: "wf-all", by: "live-trigger",
    }]);
    // Capture is unaffected: the raw history is stored either way.
    expect(await storedCounts(cwd, "agent-sub")).toEqual({ messages: 20, summaries: 0 });
  });

  it("skips an unforced /compact of a matched subagent but runs a forced one", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "lcm-no-compact-forced-"));
    dirs.push(cwd);
    const transcriptPath = writeTranscript(cwd, "agent-wf");
    await createIngestHandler(config(), paths)(request, replyRecorder().res, JSON.stringify({
      session_id: "agent-wf", cwd, transcript_path: transcriptPath, parent_session_id: "parent", subagent_type: "workflow-subagent",
    }));
    const log = recordingLog();
    const compact = createCompactHandler(config(), paths, undefined, log);

    const unforced = replyRecorder();
    await compact(request, unforced.res, JSON.stringify({ session_id: "agent-wf", cwd, skip_ingest: true, work_class: "live", force: false }));
    expect((await unforced.replied).body).toMatchObject({ replayOutcome: "skipped", reason: "no-compact-rule", rule: "wf-all" });
    expect(summarize).not.toHaveBeenCalled();
    expect(log.write).toHaveBeenCalledWith("info", "compact.skipped", {
      cwd: validateCwd(cwd), session_id: "agent-wf", reason: "no-compact-rule", rule: "wf-all", by: "unforced",
    });
    expect(await storedCounts(cwd, "agent-wf")).toEqual({ messages: 20, summaries: 0 });

    const forced = replyRecorder();
    await compact(request, forced.res, JSON.stringify({ session_id: "agent-wf", cwd, skip_ingest: true }));
    expect((await forced.replied).body).toMatchObject({ replayOutcome: "compacted" });
    expect(summarize).toHaveBeenCalled();
    expect((await storedCounts(cwd, "agent-wf")).summaries).toBeGreaterThan(0);
  });
});
