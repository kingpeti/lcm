import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import type { IncomingMessage } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, it, expect, afterEach, vi } from "vitest";
import { createDaemon, type DaemonInstance } from "../../../src/daemon/server.js";
import { loadDaemonConfig } from "../../../src/daemon/config.js";
import { projectDbPath, projectDir, projectId, projectMetaPath } from "../../../src/daemon/project.js";
import { runLcmMigrations } from "../../../src/db/migration.js";
import { ConversationStore } from "../../../src/store/conversation-store.js";
import { SummaryStore } from "../../../src/store/summary-store.js";
import { lcmHome } from "../../../src/lcm-home.js";
import { createLcmPaths } from "../../../src/lcm-paths.js";
import { DaemonClient } from "../../../src/daemon/client.js";
import { clearReplayState, createReplayRun, replaySessionsToClear } from "../../../src/replay-resume.js";
import { EventsDb } from "../../../src/hooks/events-db.js";
import { wasSessionJustCompacted } from "../../../src/db/session-compactions.js";
import { eventsDbPath } from "../../../src/db/events-path.js";
import { SessionCapture } from "../../../src/capture.js";
import { noopDaemonLog, type DaemonLog } from "../../../src/daemon/log.js";

const paths = createLcmPaths(lcmHome());

// --- Summarizer branching unit tests ---

vi.mock("../../../src/llm/anthropic.js", () => ({
  createAnthropicSummarizer: vi.fn().mockReturnValue(async () => "anthropic-summary"),
}));

vi.mock("../../../src/llm/openai.js", () => ({
  createOpenAISummarizer: vi.fn().mockReturnValue(async () => "openai-summary"),
}));

vi.mock("../../../src/llm/claude-process.js", () => ({
  createClaudeProcessSummarizer: vi.fn().mockReturnValue(async () => "claude-process-summary"),
}));

vi.mock("../../../src/llm/codex-process.js", () => ({
  createCodexProcessSummarizer: vi.fn().mockReturnValue(async () => "codex-process-summary"),
}));

vi.mock("../../../src/llm/copilot-process.js", () => ({
  createCopilotProcessSummarizer: vi.fn().mockReturnValue(async () => "copilot-process-summary"),
}));

vi.mock("../../../src/llm/omp-process.js", () => ({
  createOmpProcessSummarizer: vi.fn().mockReturnValue(async () => "omp-process-summary"),
}));

// Observed, not replaced: a test can tell when /replay-reset has read its manifest.
vi.mock("../../../src/replay-resume.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../../src/replay-resume.js")>();
  return { ...actual, replaySessionsToClear: vi.fn(actual.replaySessionsToClear) };
});

vi.mock("../../../src/daemon/project-language.js", () => ({
  scheduleProjectLanguageDetection: vi.fn().mockResolvedValue(undefined),
}));

import { createClaudeProcessSummarizer } from "../../../src/llm/claude-process.js";
import { createCopilotProcessSummarizer } from "../../../src/llm/copilot-process.js";
import { createCodexProcessSummarizer } from "../../../src/llm/codex-process.js";
import { createOmpProcessSummarizer } from "../../../src/llm/omp-process.js";
import { createAnthropicSummarizer } from "../../../src/llm/anthropic.js";
import { createOpenAISummarizer } from "../../../src/llm/openai.js";
import { scheduleProjectLanguageDetection } from "../../../src/daemon/project-language.js";
import {
  createCompactHandler, buildCompactionMessage, markCompacting, liveCompactionAllowed, LIVE_COMPACTION_RETRY_MS,
} from "../../../src/daemon/routes/compact.js";
import { createIngestHandler } from "../../../src/daemon/routes/ingest.js";
import { createReplayResetHandler } from "../../../src/daemon/routes/replay-reset.js";
import { enqueue, withProjectMutation } from "../../../src/daemon/project-queue.js";
import { WorkerStore } from "../../../src/store/worker-store.js";
import { clearConversationForRebuild } from "../../../src/claude-rebuild.js";
import { countContextCoverage } from "../../../src/store/context-coverage.js";
import type { DaemonConfig } from "../../../src/daemon/config.js";

function mockRes() {
  let body = "";
  const res = {
    writeHead: vi.fn().mockReturnThis(),
    end: vi.fn((data?: string) => { body = data ?? ""; }),
  } as any;
  return { res, getBody: () => JSON.parse(body || "{}") };
}

function makeConfig(provider: DaemonConfig["llm"]["provider"]): DaemonConfig {
  return {
    version: 1,
    daemon: { port: 3737, socketPath: "/tmp/test.sock", logLevel: "info", logMaxSizeMB: 10, logRetentionDays: 7, idleTimeoutMs: 1800000 },
    compaction: {
      autoCompactMinTokens: 10000,
      promotionThresholds: { minDepth: 2, compressionRatio: 0.3, keywords: {}, architecturePatterns: [], dedupBm25Threshold: 15, dedupCandidateLimit: 3 },
    },
    restoration: { recentSummaries: 3, promptSearchMinScore: 10, promptSearchMaxResults: 3, promptSnippetLength: 200, recencyHalfLifeHours: 24, crossSessionAffinity: 0.5 },
    llm: { provider, model: "test-model", apiKey: "sk-test", baseURL: "http://localhost:11435/v1" },
    claudeCliProxy: { enabled: true, port: 3456, startupTimeoutMs: 10000, model: "claude-haiku-4-5" },
    cipher: { configPath: "/tmp/cipher.yml", collection: "test" },
    security: { sensitivePatterns: [] },
    summarizer: { mock: false },
  } as unknown as DaemonConfig;
}

describe("compaction endpoint work class", () => {
  const dirs: string[] = [];
  afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

  it.each([
    ["direct live session", {}, "live"],
    ["PreCompact capture", { capture_required: true }, "live"],
    ["OMP PreCompact", { client: "omp", skip_ingest: true, precompact_verified: true }, "live"],
    ["SessionEnd", { skip_ingest: true, work_class: "live" }, "live"],
    ["SessionStart catch-up", { skip_ingest: true, work_class: "live" }, "live"],
    ["import replay and batch compact", { skip_ingest: true }, "background"],
  ])("passes %s's class through the provider chain to the HTTP adapter", async (_source, input, workClass) => {
    const cwd = mkdtempSync(join(tmpdir(), "lcm-compact-class-"));
    dirs.push(cwd);
    const config = makeConfig("openai");
    const ingest = mockRes();
    await createIngestHandler(config, paths)({} as any, ingest.res, JSON.stringify({
      cwd, session_id: "work-class", messages: Array.from({ length: 20 }, (_, i) => ({
        role: i % 2 ? "assistant" : "user", content: `message ${i} ${"content ".repeat(500)}`, tokenCount: 1000,
      })),
    }));
    const summarize = vi.fn().mockResolvedValue("short summary");
    vi.mocked(createOpenAISummarizer).mockReturnValueOnce(summarize);
    const compact = mockRes();

    await createCompactHandler(config, paths)({} as any, compact.res, JSON.stringify({
      cwd, session_id: "work-class", ...input,
    }));

    expect(compact.res.writeHead).toHaveBeenCalledWith(200, expect.anything());
    expect(summarize).toHaveBeenCalledWith(expect.any(String), expect.any(Boolean), expect.objectContaining({ workClass }));
  });
});

describe("required pre-compaction capture", () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  it("captures before reporting a disabled summarizer", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "lcm-precompact-disabled-"));
    dirs.push(cwd);
    const transcriptPath = join(cwd, "precompact-disabled.jsonl");
    writeFileSync(transcriptPath, JSON.stringify({ message: { role: "user", content: "captured before disabled summary" } }) + "\n");
    const { res, getBody } = mockRes();

    await createCompactHandler(makeConfig("disabled"), paths)({} as any, res, JSON.stringify({
      session_id: "precompact-disabled", cwd, transcript_path: transcriptPath, capture_required: true,
    }));

    expect(getBody().captureOutcome).toMatchObject({ status: "completed", messages: 1 });
    expect(getBody().summaryOutcome).toMatchObject({ status: "skipped", reason: "disabled" });
    expect(await readMessageCount(cwd, "precompact-disabled")).toBe(1);
    const observations = new EventsDb(eventsDbPath(cwd, paths));
    try {
      expect(observations.getHookObservationSummary("precompact-disabled")).toMatchObject([
        { operation: "capture", status: "completed", count: 1 },
        { operation: "summary", status: "skipped", reason: "disabled", count: 1 },
      ]);
    } finally {
      observations.close();
    }
  });

  it("captures on after a crash blanked stored messages, and logs how many it kept", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "lcm-precompact-damaged-"));
    dirs.push(cwd);
    const transcriptPath = join(cwd, "precompact-damaged.jsonl");
    const line = (content: string) => JSON.stringify({ message: { role: "user", content } }) + "\n";
    const events: unknown[][] = [];
    const log = { ...noopDaemonLog, write: (...record: unknown[]) => { events.push(record); } };
    const capture = async () => {
      const { res, getBody } = mockRes();
      await createCompactHandler(makeConfig("disabled"), paths, undefined, log)({} as any, res, JSON.stringify({
        session_id: "precompact-damaged", cwd, transcript_path: transcriptPath, capture_required: true,
      }));
      return getBody().captureOutcome;
    };
    writeFileSync(transcriptPath, line("kept") + line("blanked"));
    expect(await capture()).toMatchObject({ status: "completed", messages: 2 });
    writeFileSync(transcriptPath, line("kept") + "\0".repeat(line("blanked").length) + "\n" + line("after the crash"));

    expect(await capture()).toMatchObject({ status: "completed", messages: 1 });
    expect(events.filter(([, event]) => event === "compact.transcript_damaged")).toEqual([
      ["warn", "compact.transcript_damaged", { cwd, session_id: "precompact-damaged", kept: 1 }],
    ]);
    expect(await readMessageCount(cwd, "precompact-damaged")).toBe(3);
  });

  it("retains both Sessions when callers reuse a pre-compaction operation id", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "lcm-precompact-shared-id-"));
    dirs.push(cwd);
    const handler = createCompactHandler(makeConfig("disabled"), paths);
    for (const sessionId of ["first-session", "second-session"]) {
      const transcriptPath = join(cwd, `${sessionId}.jsonl`);
      writeFileSync(transcriptPath, JSON.stringify({ message: { role: "user", content: sessionId } }) + "\n");
      const { res } = mockRes();
      await handler({} as any, res, JSON.stringify({
        session_id: sessionId, cwd, transcript_path: transcriptPath,
        capture_required: true, operation_id: "shared-operation",
      }));
    }
    const observations = new EventsDb(eventsDbPath(cwd, paths));
    try {
      for (const sessionId of ["first-session", "second-session"]) {
        expect(observations.getHookObservationSummary(sessionId)).toEqual(expect.arrayContaining([
          expect.objectContaining({ operation: "capture", status: "completed", count: 1 }),
          expect.objectContaining({ operation: "summary", status: "skipped", reason: "disabled", count: 1 }),
        ]));
      }
    } finally {
      observations.close();
    }
  });

  it("skips lcm summarization when no transcript source is available", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "lcm-precompact-no-source-"));
    dirs.push(cwd);
    const { res, getBody } = mockRes();

    await createCompactHandler(makeConfig("openai"), paths)({} as any, res, JSON.stringify({
      session_id: "precompact-no-source", cwd, client: "omp", capture_required: true,
    }));

    expect(getBody().captureOutcome).toMatchObject({ status: "deferred", reason: "no-capture-result" });
    expect(getBody().summary).toBe("");
    expect(getBody().summaryOutcome).toMatchObject({ status: "skipped", reason: "capture-deferred" });
    expect(createOpenAISummarizer).not.toHaveBeenCalled();
  });

  it("keeps capture failure separate from a skipped summary", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "lcm-precompact-bad-source-"));
    dirs.push(cwd);
    const { res, getBody } = mockRes();

    await createCompactHandler(makeConfig("openai"), paths)({} as any, res, JSON.stringify({
      session_id: "precompact-bad-source", cwd, client: "omp",
      transcript_path: join(cwd, "missing.jsonl"), capture_required: true,
    }));

    expect(getBody().captureOutcome.status).toBe("failed");
    expect(getBody().summaryOutcome).toMatchObject({ status: "skipped", reason: "capture-failed" });
    expect(createOpenAISummarizer).not.toHaveBeenCalled();
  });

  it("captures even when another summary for the session is busy", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "lcm-precompact-busy-"));
    dirs.push(cwd);
    const transcriptPath = join(cwd, "precompact-busy.jsonl");
    writeFileSync(transcriptPath, JSON.stringify({ message: { role: "user", content: "captured while busy" } }) + "\n");
    const release = markCompacting("precompact-busy", cwd);
    const { res, getBody } = mockRes();
    try {
      await createCompactHandler(makeConfig("openai"), paths)({} as any, res, JSON.stringify({
        session_id: "precompact-busy", cwd, transcript_path: transcriptPath, capture_required: true,
      }));
    } finally {
      release();
    }

    expect(getBody().captureOutcome).toMatchObject({ status: "completed", messages: 1 });
    expect(getBody().summary).toBe("");
    expect(getBody().summaryOutcome).toMatchObject({ status: "skipped", reason: "busy" });
    expect(await readMessageCount(cwd, "precompact-busy")).toBe(1);
  });

  it("keeps busy pre-compaction output empty without a Capture source", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "lcm-precompact-busy-no-source-"));
    dirs.push(cwd);
    const release = markCompacting("precompact-busy-no-source", cwd);
    try {
      const hook = mockRes();
      await createCompactHandler(makeConfig("openai"), paths)({} as any, hook.res, JSON.stringify({
        session_id: "precompact-busy-no-source", cwd, client: "omp", capture_required: true,
      }));
      expect(hook.getBody().captureOutcome).toMatchObject({ status: "deferred", reason: "no-capture-result" });
      expect(hook.getBody().summaryOutcome).toMatchObject({ status: "skipped", reason: "busy" });
      expect(hook.getBody().summary).toBe("");

      const replay = mockRes();
      await createCompactHandler(makeConfig("openai"), paths)({} as any, replay.res, JSON.stringify({
        session_id: "precompact-busy-no-source", cwd, skip_ingest: true,
      }));
      expect(replay.getBody().summary).toContain("already in progress");
    } finally {
      release();
    }
  });

  it("returns separate outcomes when busy Capture rejects an invalid source", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "lcm-precompact-busy-invalid-"));
    dirs.push(cwd);
    const release = markCompacting("busy-invalid", cwd);
    try {
      const { res, getBody } = mockRes();
      await createCompactHandler(makeConfig("openai"), paths)({} as any, res, JSON.stringify({
        session_id: "busy-invalid", cwd, client: "omp", capture_required: true,
        transcript_path: join(cwd, "missing.jsonl"),
      }));
      expect(getBody().captureOutcome).toMatchObject({ status: "failed", reason: "invalid-source" });
      expect(getBody().summaryOutcome).toMatchObject({ status: "skipped", reason: "busy" });
    } finally {
      release();
    }
  });

  it("captures while the project queue is occupied by an active summary", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "lcm-precompact-queued-"));
    dirs.push(cwd);
    const transcriptPath = join(cwd, "precompact-queued.jsonl");
    writeFileSync(transcriptPath, JSON.stringify({ message: { role: "user", content: "tail while LLM waits" } }) + "\n");
    const entered = Promise.withResolvers<void>();
    const unblock = Promise.withResolvers<void>();
    const queued = enqueue(projectId(cwd), async () => { entered.resolve(); await unblock.promise; });
    await entered.promise;
    const release = markCompacting("another-session", cwd);
    const { res, getBody } = mockRes();
    const request = createCompactHandler(makeConfig("openai"), paths)({} as any, res, JSON.stringify({
      session_id: "precompact-queued", cwd, transcript_path: transcriptPath, capture_required: true,
    }));
    try {
      expect(await Promise.race([request.then(() => true), new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 3000))])).toBe(true);
      expect(getBody().captureOutcome).toMatchObject({ status: "completed", messages: 1 });
    } finally {
      unblock.resolve();
      await queued;
      await request;
      release();
    }
  });

  it("captures a transcript tail while an earlier summary waits for its LLM", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "lcm-precompact-live-summary-"));
    dirs.push(cwd);
    const transcriptPath = join(cwd, "live-summary.jsonl");
    writeFileSync(transcriptPath, Array.from({ length: 20 }, (_, index) => JSON.stringify({
      message: { role: index % 2 ? "assistant" : "user",
        content: `message ${index} ${"content for compaction ".repeat(100)}` },
    })).join("\n") + "\n");
    const entered = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    vi.mocked(createOpenAISummarizer).mockReturnValueOnce(async () => {
      entered.resolve();
      await resume.promise;
      return "summary";
    });
    const handler = createCompactHandler(makeConfig("openai"), paths);
    const first = mockRes();
    const compacting = handler({} as any, first.res, JSON.stringify({
      session_id: "live-summary", cwd, transcript_path: transcriptPath,
    }));
    try {
      await Promise.race([entered.promise, compacting.then(() => { throw new Error("summary did not reach LLM"); })]);
      appendFileSync(transcriptPath, JSON.stringify({ message: { role: "user", content: "new tail while LLM waits" } }) + "\n");
      const second = mockRes();
      const capture = handler({} as any, second.res, JSON.stringify({
        session_id: "live-summary", cwd, transcript_path: transcriptPath, capture_required: true,
      }));
      expect(await Promise.race([capture.then(() => true), new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 3000))]))
        .toBe(true);
      expect(second.getBody().captureOutcome).toMatchObject({ status: "completed", messages: 1 });
      expect(second.getBody().summaryOutcome).toMatchObject({ status: "skipped", reason: "busy" });
    } finally {
      resume.resolve();
      await compacting;
    }
    expect(await readMessageContents(cwd, "live-summary")).toContain("new tail while LLM waits");
    expect(first.getBody().replayOutcome).toBe("compacted");
    // The replacement kept the tail appended while the model ran, and covers each message once.
    expect(await readContextMessageContents(cwd, "live-summary")).toContain("new tail while LLM waits");
    expect(await readCoverageCounts(cwd, "live-summary")).toEqual(Array(21).fill(1));
  }, 10_000);

  it("admits another session's PreCompact while a summary waits, but skips the same session", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "lcm-precompact-yielded-summary-"));
    dirs.push(cwd);
    const firstTranscript = join(cwd, "first-session.jsonl");
    const secondTranscript = join(cwd, "second-session.jsonl");
    writeFileSync(firstTranscript, Array.from({ length: 20 }, (_, index) => JSON.stringify({
      message: { role: index % 2 ? "assistant" : "user",
        content: `message ${index} ${"content for compaction ".repeat(100)}` },
    })).join("\n") + "\n");
    writeFileSync(secondTranscript, JSON.stringify({ message: { role: "user", content: "second session captured" } }) + "\n");
    const entered = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    vi.mocked(createOpenAISummarizer).mockReturnValueOnce(async () => {
      entered.resolve();
      await resume.promise;
      return "summary";
    });
    const handler = createCompactHandler(makeConfig("openai"), paths);
    const first = mockRes();
    const compacting = handler({} as any, first.res, JSON.stringify({
      session_id: "first-session", cwd, transcript_path: firstTranscript,
    }));
    try {
      await Promise.race([entered.promise, compacting.then(() => { throw new Error("summary did not reach LLM"); })]);
      const same = mockRes();
      await handler({} as any, same.res, JSON.stringify({
        session_id: "first-session", cwd, transcript_path: firstTranscript, capture_required: true,
      }));
      expect(same.getBody().summaryOutcome).toMatchObject({ status: "skipped", reason: "busy" });

      const other = mockRes();
      const precompact = handler({} as any, other.res, JSON.stringify({
        session_id: "second-session", cwd, transcript_path: secondTranscript, capture_required: true,
      }));
      expect(await Promise.race([precompact.then(() => true), new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 3000))]))
        .toBe(true);
      expect(other.getBody().skipped).not.toBe(true);
      expect(other.getBody().captureOutcome).toMatchObject({ status: "completed", messages: 1 });
      expect(await readMessageContents(cwd, "second-session")).toContain("second session captured");
    } finally {
      resume.resolve();
      await compacting;
    }
  }, 10_000);

  it("waits for the same session's summary before a second direct /compact", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "lcm-same-session-summary-"));
    dirs.push(cwd);
    const transcriptPath = join(cwd, "same-session.jsonl");
    writeFileSync(transcriptPath, Array.from({ length: 20 }, (_, index) => JSON.stringify({
      message: { role: index % 2 ? "assistant" : "user",
        content: `message ${index} ${"content for compaction ".repeat(100)}` },
    })).join("\n") + "\n");
    const entered = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    const summarize = vi.fn(async () => {
      entered.resolve();
      await resume.promise;
      return "summary";
    });
    vi.mocked(createOpenAISummarizer).mockReturnValueOnce(summarize);
    const handler = createCompactHandler(makeConfig("openai"), paths);
    const first = mockRes();
    const firstRequest = handler({} as any, first.res, JSON.stringify({
      session_id: "same-session", cwd, transcript_path: transcriptPath,
    }));
    let secondRequest: Promise<void> | undefined;
    try {
      await entered.promise;
      const second = mockRes();
      secondRequest = handler({} as any, second.res, JSON.stringify({
        session_id: "same-session", cwd, transcript_path: transcriptPath,
      }));
      expect(await Promise.race([
        secondRequest.then(() => true),
        new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 100)),
      ])).toBe(false);
      const replay = mockRes();
      await handler({} as any, replay.res, JSON.stringify({
        session_id: "same-session", cwd, skip_ingest: true,
      }));
      expect(replay.getBody().replayOutcome).toBe("skipped");
      resume.resolve();
      await firstRequest;
      const summariesAfterFirst = await readSummaryCount(cwd, "same-session");
      expect(summariesAfterFirst).toBeGreaterThan(0);
      await secondRequest;
      expect(first.getBody().replayOutcome).toBe("compacted");
      expect(second.getBody().replayOutcome).toBe("no_work");
      expect(await readSummaryCount(cwd, "same-session")).toBe(summariesAfterFirst);
      expect(summarize).toHaveBeenCalledTimes(1);
    } finally {
      resume.resolve();
      await firstRequest;
      await secondRequest;
    }
  }, 10_000);

  it("captures the compacting session through /ingest while its summary waits", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "lcm-same-session-ingest-"));
    dirs.push(cwd);
    const ingestHandler = createIngestHandler(makeConfig("disabled"), paths);
    const seed = mockRes();
    const messages = Array.from({ length: 20 }, (_, index) => ({
      role: index % 2 ? "assistant" : "user",
      content: `message ${index} ${"content for compaction ".repeat(100)}`,
      tokenCount: 600,
    }));
    await ingestHandler({} as any, seed.res, JSON.stringify({
      session_id: "capturing-session", cwd, messages,
    }));
    expect(seed.getBody()).toMatchObject({ ingested: 20 });
    const entered = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    const summarize = vi.fn(async () => {
      entered.resolve();
      await resume.promise;
      return "summary";
    });
    vi.mocked(createOpenAISummarizer).mockReturnValueOnce(summarize);
    const compact = mockRes();
    const compacting = createCompactHandler(makeConfig("openai"), paths)({} as any, compact.res, JSON.stringify({
      session_id: "capturing-session", cwd, skip_ingest: true,
    }));
    try {
      await entered.promise;
      const tail = mockRes();
      const capturing = ingestHandler({} as any, tail.res, JSON.stringify({
        session_id: "capturing-session", cwd,
        messages: [...messages, { role: "user", content: "new tail while summary waits", tokenCount: 7 }],
      }));
      expect(await Promise.race([
        capturing.then(() => true),
        new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 3000)),
      ])).toBe(true);
      expect(tail.getBody()).toMatchObject({ ingested: 1 });
    } finally {
      resume.resolve();
      await compacting;
    }
    expect(compact.getBody().replayOutcome).toBe("compacted");
    expect(await readMessageContents(cwd, "capturing-session")).toContain("new tail while summary waits");
    expect(await readContextMessageContents(cwd, "capturing-session")).toContain("new tail while summary waits");
    expect(summarize.mock.calls.every(([text]) => !String(text).includes("new tail while summary waits"))).toBe(true);
  }, 10_000);

  it("holds a rebuild of the compacting session until its summary is written", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "lcm-same-session-rebuild-"));
    dirs.push(cwd);
    const ingestHandler = createIngestHandler(makeConfig("disabled"), paths);
    const messages = Array.from({ length: 20 }, (_, index) => ({
      role: index % 2 ? "assistant" : "user",
      content: `message ${index} ${"content for compaction ".repeat(100)}`,
      tokenCount: 600,
    }));
    const seed = mockRes();
    await ingestHandler({} as any, seed.res, JSON.stringify({ session_id: "rebuilt-session", cwd, messages }));
    expect(seed.getBody()).toMatchObject({ ingested: 20 });
    // The transcript holds a message the stored history skipped, so the rebuild rewrites every row.
    const transcriptPath = join(cwd, "rebuilt-session.jsonl");
    const transcript = [...messages.slice(0, 10), { role: "user", content: "skipped by the stored history" }, ...messages.slice(10)];
    writeFileSync(transcriptPath, transcript.map(({ role, content }) => JSON.stringify({ message: { role, content } })).join("\n") + "\n");
    const entered = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    vi.mocked(createOpenAISummarizer).mockReturnValueOnce(async () => {
      entered.resolve();
      await resume.promise;
      return "summary";
    });
    const compact = mockRes();
    const compacting = createCompactHandler(makeConfig("openai"), paths)({} as any, compact.res, JSON.stringify({
      session_id: "rebuilt-session", cwd, skip_ingest: true,
    }));
    const rebuild = mockRes();
    let rebuilding: Promise<void> | undefined;
    try {
      await entered.promise;
      rebuilding = ingestHandler({} as any, rebuild.res, JSON.stringify({
        session_id: "rebuilt-session", cwd, client: "claude", transcript_path: transcriptPath, rebuild: true,
      }));
      expect(await Promise.race([
        rebuilding.then(() => true),
        new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 100)),
      ])).toBe(false);
    } finally {
      resume.resolve();
      await compacting;
      await rebuilding;
    }
    expect(compact.getBody().replayOutcome).toBe("compacted");
    expect(rebuild.getBody()).toMatchObject({ rebuild: { kind: "repairable" } });
    expect(await readMessageContents(cwd, "rebuilt-session")).toContain("skipped by the stored history");
    expect(await readCoverageCounts(cwd, "rebuilt-session")).toEqual(Array(21).fill(1));
  }, 10_000);

  // Capture's worker gate, for a discovered descendant: excludes the session, then clears it.
  const purgeWorker = (db: DatabaseSync, cwd: string) => new WorkerStore(db).exclude("changed-source", cwd, "claude", true);
  it.each([
    ["a worker purge", purgeWorker, "worker-excluded", false],
    // The same clear by a writer that installs no exclusion and skips the session guard.
    ["an unguarded clear", (db: DatabaseSync) => {
      const { conversation_id } = db.prepare("SELECT conversation_id FROM conversations WHERE session_id = 'changed-source'").get() as { conversation_id: number };
      clearConversationForRebuild(db, conversation_id, "changed-source");
    }, "source-changed", false],
    // The call fails meanwhile, so the check before the fallback endpoint is the one that sees it.
    ["a worker purge before a fallback", purgeWorker, "worker-excluded", true],
  ])("answers %s during a waiting summary without a 500 or an orphan summary", async (_writer, change, reason, failsOver) => {
    const cwd = mkdtempSync(join(tmpdir(), "lcm-changed-source-"));
    dirs.push(cwd);
    const seed = mockRes();
    await createIngestHandler(makeConfig("disabled"), paths)({} as any, seed.res, JSON.stringify({
      session_id: "changed-source", cwd, messages: Array.from({ length: 20 }, (_, index) => ({
        role: index % 2 ? "assistant" : "user", content: `message ${index} ${"content for compaction ".repeat(100)}`, tokenCount: 600,
      })),
    }));
    expect(seed.getBody()).toMatchObject({ ingested: 20 });
    const entered = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    vi.mocked(createOpenAISummarizer).mockReturnValueOnce(async () => {
      entered.resolve();
      await resume.promise;
      // A failure the provider chain hands to the next endpoint.
      if (failsOver) throw Object.assign(new Error("invalid api key"), { status: 401 });
      return "summary";
    });
    vi.mocked(createAnthropicSummarizer).mockClear();
    const flat = makeConfig("openai");
    const config: DaemonConfig = failsOver ? { ...flat, llm: { ...flat.llm, fallback: ["anthropic"], providers: {
      openai: { type: "openai", model: "test-model", baseURL: flat.llm.baseURL },
      anthropic: { type: "anthropic", model: "test-model" },
    } } } : flat;
    const events: string[] = [];
    const log = { ...noopDaemonLog, write: (_level: string, event: string) => { events.push(event); } };
    const compact = mockRes();
    const compacting = createCompactHandler(config, paths, undefined, log)({} as any, compact.res, JSON.stringify({
      session_id: "changed-source", cwd, skip_ingest: true,
    }));
    try {
      await entered.promise;
      // The writer takes the mutation lease the summary yielded for its model call.
      await withProjectMutation(projectId(cwd), async () => {
        const db = new DatabaseSync(projectDbPath(cwd, paths));
        try {
          db.exec("BEGIN IMMEDIATE");
          change(db, cwd);
          db.exec("COMMIT");
        } finally { db.close(); }
      });
    } finally {
      resume.resolve();
      await compacting;
    }
    expect(compact.res.writeHead).toHaveBeenCalledWith(200, expect.anything());
    expect(compact.getBody()).toMatchObject({ replayOutcome: "skipped", reason });
    expect(events).toContain("compact.source_changed");
    expect(events).not.toContain("compact.failed");
    // No endpoint is called for a session a worker gate excluded.
    expect(createAnthropicSummarizer).not.toHaveBeenCalled();
    const db = new DatabaseSync(projectDbPath(cwd, paths));
    try {
      expect(new SummaryStore(db).getOrphanSummaryIds()).toEqual([]);
      expect(db.prepare("SELECT COUNT(*) AS n FROM summaries").get()).toEqual({ n: 0 });
      expect(db.prepare("SELECT COUNT(*) AS n FROM summaries_fts").get()).toEqual({ n: 0 });
    } finally { db.close(); }
  }, 10_000);

  it("reports a source changed during a PreCompact summary as a skipped summary", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "lcm-changed-capture-"));
    dirs.push(cwd);
    const transcriptPath = join(cwd, "changed-capture.jsonl");
    writeFileSync(transcriptPath, Array.from({ length: 20 }, (_line, index) => JSON.stringify({
      message: { role: index % 2 ? "assistant" : "user", content: `message ${index} ${"content for compaction ".repeat(100)}` },
    })).join("\n") + "\n");
    const entered = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    vi.mocked(createOpenAISummarizer).mockReturnValueOnce(async () => {
      entered.resolve();
      await resume.promise;
      return "summary";
    });
    const summaryOutcomes: unknown[] = [];
    const log = { ...noopDaemonLog, write: (_level: string, event: string, fields?: Record<string, unknown>) => {
      if (event === "precompact.summary") summaryOutcomes.push(fields);
    } };
    const compact = mockRes();
    const compacting = createCompactHandler(makeConfig("openai"), paths, undefined, log)({} as any, compact.res, JSON.stringify({
      session_id: "changed-capture", cwd, transcript_path: transcriptPath, capture_required: true,
    }));
    try {
      await entered.promise;
      await withProjectMutation(projectId(cwd), async () => {
        const db = new DatabaseSync(projectDbPath(cwd, paths));
        try {
          const { conversation_id } = db.prepare("SELECT conversation_id FROM conversations WHERE session_id = 'changed-capture'").get() as { conversation_id: number };
          db.exec("BEGIN IMMEDIATE");
          clearConversationForRebuild(db, conversation_id, "changed-capture");
          db.exec("COMMIT");
        } finally { db.close(); }
      });
    } finally {
      resume.resolve();
      await compacting;
    }
    expect(compact.res.writeHead).toHaveBeenCalledWith(200, expect.anything());
    expect(compact.getBody()).toMatchObject({
      summary: "Compaction stopped: the session changed while it was summarized.",
      replayOutcome: "skipped",
      reason: "source-changed",
      captureOutcome: { status: "completed", messages: 20 },
      summaryOutcome: { status: "skipped", reason: "source-changed" },
    });
    expect(summaryOutcomes).toEqual([expect.objectContaining({ status: "skipped", reason: "source-changed" })]);
  }, 10_000);

  it("answers partial with the published pass when a later pass's range changes during its summary", async () => {
    // Two 600-token messages per leaf chunk, so the run makes several passes.
    vi.stubEnv("LCM_LEAF_CHUNK_TOKENS", "1200");
    const cwd = mkdtempSync(join(tmpdir(), "lcm-partial-source-"));
    dirs.push(cwd);
    const seed = mockRes();
    await createIngestHandler(makeConfig("disabled"), paths)({} as any, seed.res, JSON.stringify({
      session_id: "partial-source", cwd, messages: Array.from({ length: 20 }, (_, index) => ({
        role: index % 2 ? "assistant" : "user", content: `message ${index} ${"content for compaction ".repeat(100)}`, tokenCount: 600,
      })),
    }));
    const secondEntered = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    let calls = 0;
    vi.mocked(createOpenAISummarizer).mockReturnValueOnce(async () => {
      if (++calls === 2) {
        secondEntered.resolve();
        await resume.promise;
      }
      return "summary";
    });
    const events: string[] = [];
    const log = { ...noopDaemonLog, write: (_level: string, event: string) => { events.push(event); } };
    const compact = mockRes();
    const compacting = createCompactHandler(makeConfig("openai"), paths, undefined, log)({} as any, compact.res, JSON.stringify({
      session_id: "partial-source", cwd, skip_ingest: true,
    }));
    try {
      await secondEntered.promise;
      // The second chunk starts at ordinal 2; another writer summarizes that message meanwhile.
      await withProjectMutation(projectId(cwd), async () => {
        const db = new DatabaseSync(projectDbPath(cwd, paths));
        try {
          const summaries = new SummaryStore(db);
          const { conversation_id: conversationId } = db.prepare("SELECT conversation_id FROM conversations WHERE session_id = 'partial-source'").get() as { conversation_id: number };
          const { message_id: messageId } = db.prepare("SELECT message_id FROM context_items WHERE conversation_id = ? AND ordinal = 2").get(conversationId) as { message_id: number };
          await summaries.insertSummary({ summaryId: "overlap", conversationId, kind: "leaf", depth: 0, content: "overlap", tokenCount: 1 });
          await summaries.linkSummaryToMessages("overlap", [messageId]);
          await summaries.replaceContextRangeWithSummary({ conversationId, startOrdinal: 2, endOrdinal: 2, summaryId: "overlap" });
        } finally { db.close(); }
      });
    } finally {
      resume.resolve();
      await compacting;
      vi.unstubAllEnvs();
    }
    expect(calls).toBe(2);
    expect(compact.getBody()).toMatchObject({ replayOutcome: "partial", reason: "source-changed" });
    expect(compact.getBody().latestSummaryIds).toHaveLength(1);
    expect(events).toContain("compact.source_changed");
    expect(await readCoverageCounts(cwd, "partial-source")).toEqual(Array(20).fill(1));
  }, 10_000);

  it("lets two sessions of one project summarize at the same time", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "lcm-two-summaries-"));
    dirs.push(cwd);
    const requests = ["first-session", "second-session"].map((sessionId) => {
      const transcriptPath = join(cwd, `${sessionId}.jsonl`);
      writeFileSync(transcriptPath, Array.from({ length: 20 }, (_, index) => JSON.stringify({
        message: { role: index % 2 ? "assistant" : "user",
          content: `message ${index} ${"content for compaction ".repeat(100)}` },
      })).join("\n") + "\n");
      return { sessionId, transcriptPath, response: mockRes() };
    });
    const firstEntered = Promise.withResolvers<void>();
    const bothEntered = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    let calls = 0;
    vi.mocked(createOpenAISummarizer).mockReturnValueOnce(async () => {
      calls++;
      if (calls === 1) firstEntered.resolve();
      if (calls === 2) bothEntered.resolve();
      await resume.promise;
      return "summary";
    });
    const handler = createCompactHandler(makeConfig("openai"), paths);
    const run = (request: typeof requests[number]) => handler({} as any, request.response.res, JSON.stringify({
      session_id: request.sessionId, cwd, transcript_path: request.transcriptPath,
    }));
    const first = run(requests[0]!);
    let second: Promise<void> | undefined;
    try {
      await firstEntered.promise;
      second = run(requests[1]!);
      expect(await Promise.race([
        bothEntered.promise.then(() => true),
        new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 3000)),
      ])).toBe(true);
    } finally {
      resume.resolve();
      await first;
      await second;
    }
    expect(requests.map((request) => request.response.getBody().replayOutcome)).toEqual(["compacted", "compacted"]);
  }, 10_000);

  it("does not block the same session id in another project", async () => {
    const projects = [0, 1].map(() => mkdtempSync(join(tmpdir(), "lcm-shared-session-id-")));
    dirs.push(...projects);
    const entered = Promise.withResolvers<void>();
    const bothEntered = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    let calls = 0;
    vi.mocked(createOpenAISummarizer).mockReturnValueOnce(async () => {
      calls++;
      if (calls === 1) entered.resolve();
      if (calls === 2) bothEntered.resolve();
      await resume.promise;
      return "summary";
    });
    const handler = createCompactHandler(makeConfig("openai"), paths);
    const run = (cwd: string, response: ReturnType<typeof mockRes>) => {
      const transcriptPath = join(cwd, "shared-session.jsonl");
      writeFileSync(transcriptPath, Array.from({ length: 20 }, (_, index) => JSON.stringify({
        message: { role: index % 2 ? "assistant" : "user",
          content: `message ${index} ${"content for compaction ".repeat(100)}` },
      })).join("\n") + "\n");
      return handler({} as any, response.res, JSON.stringify({
        session_id: "shared-session", cwd, transcript_path: transcriptPath,
      }));
    };
    const responses = [mockRes(), mockRes()];
    const first = run(projects[0]!, responses[0]!);
    let second: Promise<void> | undefined;
    try {
      await entered.promise;
      second = run(projects[1]!, responses[1]!);
      expect(await Promise.race([
        bothEntered.promise.then(() => true),
        new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 3000)),
      ])).toBe(true);
    } finally {
      resume.resolve();
      await first;
      await second;
    }
    expect(responses.map((response) => response.getBody().replayOutcome)).toEqual(["compacted", "compacted"]);
  }, 10_000);

  it("completes another session's /ingest while a summary waits for its LLM", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "lcm-ingest-during-summary-"));
    dirs.push(cwd);
    const transcriptPath = join(cwd, "summary-session.jsonl");
    writeFileSync(transcriptPath, Array.from({ length: 20 }, (_, index) => JSON.stringify({
      message: { role: index % 2 ? "assistant" : "user",
        content: `message ${index} ${"content for compaction ".repeat(100)}` },
    })).join("\n") + "\n");
    const entered = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    vi.mocked(createOpenAISummarizer).mockReturnValueOnce(async () => {
      entered.resolve();
      await resume.promise;
      return "summary";
    });
    const compact = mockRes();
    const compacting = createCompactHandler(makeConfig("openai"), paths)({} as any, compact.res, JSON.stringify({
      session_id: "summary-session", cwd, transcript_path: transcriptPath,
    }));
    try {
      await Promise.race([entered.promise, compacting.then(() => { throw new Error("summary did not reach LLM"); })]);
      const ingest = mockRes();
      const capturing = createIngestHandler(makeConfig("disabled"), paths)({} as any, ingest.res, JSON.stringify({
        session_id: "live-session", cwd,
        messages: [{ role: "user", content: "captured during summary", tokenCount: 3 }],
      }));
      expect(await Promise.race([capturing.then(() => true), new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 3000))]))
        .toBe(true);
      expect(ingest.getBody()).toMatchObject({ ingested: 1 });
    } finally {
      resume.resolve();
      await compacting;
    }
  }, 10_000);

  it("captures another /compact session while a summary waits for its LLM", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "lcm-compact-during-summary-"));
    dirs.push(cwd);
    const firstTranscript = join(cwd, "first-session.jsonl");
    const secondTranscript = join(cwd, "second-session.jsonl");
    writeFileSync(firstTranscript, Array.from({ length: 20 }, (_, index) => JSON.stringify({
      message: { role: index % 2 ? "assistant" : "user",
        content: `message ${index} ${"content for compaction ".repeat(100)}` },
    })).join("\n") + "\n");
    writeFileSync(secondTranscript, JSON.stringify({ message: { role: "user", content: "another capture" } }) + "\n");
    const entered = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    vi.mocked(createOpenAISummarizer).mockReturnValueOnce(async () => {
      entered.resolve();
      await resume.promise;
      return "summary";
    });
    const first = mockRes();
    const compacting = createCompactHandler(makeConfig("openai"), paths)({} as any, first.res, JSON.stringify({
      session_id: "first-session", cwd, transcript_path: firstTranscript,
    }));
    try {
      await Promise.race([entered.promise, compacting.then(() => { throw new Error("summary did not reach LLM"); })]);
      const second = mockRes();
      const capturing = createCompactHandler(makeConfig("openai"), paths)({} as any, second.res, JSON.stringify({
        session_id: "second-session", cwd, transcript_path: secondTranscript,
      }));
      expect(await Promise.race([capturing.then(() => true), new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 3000))]))
        .toBe(true);
      expect(await readMessageContents(cwd, "second-session")).toContain("another capture");
    } finally {
      resume.resolve();
      await compacting;
    }
  }, 10_000);

  it("captures while language detection awaits an external model", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "lcm-precompact-detect-"));
    dirs.push(cwd);
    const transcriptPath = join(cwd, "detect-session.jsonl");
    writeFileSync(transcriptPath, Array.from({ length: 20 }, (_, index) => JSON.stringify({
      message: { role: index % 2 ? "assistant" : "user",
        content: `message ${index} ${"content for compaction ".repeat(100)}` },
    })).join("\n") + "\n");
    const entered = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    vi.mocked(scheduleProjectLanguageDetection).mockImplementationOnce(async () => {
      entered.resolve();
      await resume.promise;
    });
    const handler = createCompactHandler(makeConfig("openai"), paths);
    const first = mockRes();
    const compacting = handler({} as any, first.res, JSON.stringify({
      session_id: "detect-session", cwd, transcript_path: transcriptPath,
    }));
    try {
      await Promise.race([entered.promise, compacting.then(() => { throw new Error("language detection did not start"); })]);
      appendFileSync(transcriptPath, JSON.stringify({ message: { role: "user", content: "tail during detection" } }) + "\n");
      const second = mockRes();
      const capture = handler({} as any, second.res, JSON.stringify({
        session_id: "detect-session", cwd, transcript_path: transcriptPath, capture_required: true,
      }));
      expect(await Promise.race([capture.then(() => true), new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 3000))]))
        .toBe(true);
      expect(second.getBody().captureOutcome).toMatchObject({ status: "completed", messages: 1 });
    } finally {
      resume.resolve();
      await compacting;
    }
  }, 10_000);

  it("waits for an active ingest transaction without blocking its commit", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "lcm-precompact-ingest-lease-"));
    dirs.push(cwd);
    const transcriptPath = join(cwd, "precompact-session.jsonl");
    writeFileSync(transcriptPath, JSON.stringify({ message: { role: "user", content: "capture after ingest" } }) + "\n");
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const original = ConversationStore.prototype.withTransaction;
    const spy = vi.spyOn(ConversationStore.prototype, "withTransaction").mockImplementationOnce(function (operation) {
      return original.call(this, async () => {
        entered.resolve();
        await release.promise;
        return operation();
      });
    });
    const first = mockRes();
    const ingesting = createIngestHandler(makeConfig("disabled"), paths)({} as any, first.res, JSON.stringify({
      session_id: "other-session", cwd,
      messages: [{ role: "user", content: "first writer", tokenCount: 2 }],
    }));
    try {
      await entered.promise;
      const second = mockRes();
      const capture = createCompactHandler(makeConfig("disabled"), paths)({} as any, second.res, JSON.stringify({
        session_id: "precompact-session", cwd, transcript_path: transcriptPath, capture_required: true,
      }));
      expect(await Promise.race([capture.then(() => true), new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 50))]))
        .toBe(false);
      release.resolve();
      await Promise.all([ingesting, capture]);
      expect(second.getBody().captureOutcome).toMatchObject({ status: "completed", messages: 1 });
    } finally {
      release.resolve();
      spy.mockRestore();
      await ingesting;
    }
  }, 10_000);

  it("records the OMP summary outcome after its separately confirmed capture", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "lcm-precompact-omp-"));
    dirs.push(cwd);
    const { res } = mockRes();
    await createCompactHandler(makeConfig("disabled"), paths)({} as any, res, JSON.stringify({
      session_id: "omp-precompact", cwd, client: "omp", skip_ingest: true,
      precompact_verified: true, operation_id: "omp-operation-1",
    }));
    const observations = new EventsDb(eventsDbPath(cwd, paths));
    try {
      expect(observations.getHookObservationSummary("omp-precompact")).toMatchObject([
        { harness: "omp", hook: "session_before_compact", operation: "summary",
          status: "skipped", reason: "disabled", count: 1 },
      ]);
    } finally {
      observations.close();
    }
  });

  it("skips a verified OMP summary while another project request occupies the queue", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "lcm-precompact-omp-busy-"));
    dirs.push(cwd);
    const entered = Promise.withResolvers<void>();
    const unblock = Promise.withResolvers<void>();
    const queued = enqueue(projectId(cwd), async () => { entered.resolve(); await unblock.promise; });
    await entered.promise;
    const { res, getBody } = mockRes();
    const request = createCompactHandler(makeConfig("openai"), paths)({} as any, res, JSON.stringify({
      session_id: "omp-busy", cwd, client: "omp", skip_ingest: true,
      precompact_verified: true, operation_id: "omp-busy-operation",
    }));
    try {
      expect(await Promise.race([request.then(() => true), new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 3000))]))
        .toBe(true);
      expect(getBody().skipped).toBe(true);
      const observations = new EventsDb(eventsDbPath(cwd, paths));
      try {
        expect(observations.getHookObservationSummary("omp-busy")).toMatchObject([
          { harness: "omp", hook: "session_before_compact", operation: "summary",
            status: "skipped", reason: "busy", count: 1 },
        ]);
      } finally {
        observations.close();
      }
    } finally {
      unblock.resolve();
      await queued;
      await request;
    }
  });

  it("rechecks verified OMP admission after summarizer setup awaits", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "lcm-precompact-omp-admission-"));
    dirs.push(cwd);
    const factoryEntered = Promise.withResolvers<void>();
    const factoryReady = Promise.withResolvers<any>();
    vi.mocked(createOpenAISummarizer).mockImplementationOnce(() => {
      factoryEntered.resolve();
      return factoryReady.promise as any;
    });
    const { res, getBody } = mockRes();
    const request = createCompactHandler(makeConfig("openai"), paths)({} as any, res, JSON.stringify({
      session_id: "omp-admission", cwd, client: "omp", skip_ingest: true,
      precompact_verified: true, operation_id: "omp-admission-operation",
    }));
    await factoryEntered.promise;
    const entered = Promise.withResolvers<void>();
    const unblock = Promise.withResolvers<void>();
    const queued = enqueue(projectId(cwd), async () => { entered.resolve(); await unblock.promise; });
    await entered.promise;
    factoryReady.resolve(async () => "summary");
    try {
      expect(await Promise.race([request.then(() => true), new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 3000))]))
        .toBe(true);
      expect(getBody().skipped).toBe(true);
    } finally {
      unblock.resolve();
      await queued;
      await request;
    }
  });
});

async function readMessageCount(cwd: string, sessionId: string): Promise<number> {
  const db = new DatabaseSync(projectDbPath(cwd, paths));

  try {
    const conversationStore = new ConversationStore(db);
    const conversation = await conversationStore.getOrCreateConversation(sessionId);
    return conversationStore.getMessageCount(conversation.conversationId);
  } finally {
    db.close();
  }
}

async function readMessageContents(cwd: string, sessionId: string): Promise<string[]> {
  const db = new DatabaseSync(projectDbPath(cwd, paths));

  try {
    const conversationStore = new ConversationStore(db);
    const conversation = await conversationStore.getOrCreateConversation(sessionId);
    const messages = await conversationStore.getMessages(conversation.conversationId);
    return messages.map((m) => m.content);
  } finally {
    db.close();
  }
}

async function readSummaryCount(cwd: string, sessionId: string): Promise<number> {
  const db = new DatabaseSync(projectDbPath(cwd, paths));
  try {
    const conversationStore = new ConversationStore(db);
    const summaryStore = new SummaryStore(db);
    const conversation = await conversationStore.getOrCreateConversation(sessionId);
    return (await summaryStore.getSummariesByConversation(conversation.conversationId)).length;
  } finally {
    db.close();
  }
}

async function readCoverageCounts(cwd: string, sessionId: string): Promise<number[]> {
  const db = new DatabaseSync(projectDbPath(cwd, paths));
  try {
    const conversation = await new ConversationStore(db).getOrCreateConversation(sessionId);
    return countContextCoverage(db, conversation.conversationId).map((row) => row.coverage);
  } finally {
    db.close();
  }
}

async function readContextMessageContents(cwd: string, sessionId: string): Promise<string[]> {
  const db = new DatabaseSync(projectDbPath(cwd, paths));
  try {
    const conversationStore = new ConversationStore(db);
    const summaryStore = new SummaryStore(db);
    const conversation = await conversationStore.getOrCreateConversation(sessionId);
    const items = await summaryStore.getContextItems(conversation.conversationId);
    const messages = await Promise.all(items.filter((item) => item.messageId !== null)
      .map((item) => conversationStore.getMessageById(item.messageId!)));
    return messages.flatMap((message) => message ? [message.content] : []);
  } finally {
    db.close();
  }
}

describe("buildCompactionMessage", () => {
  const base = {
    tokensBefore: 10_000, tokensAfter: 1_000,
    messageCount: 50, summaryCount: 3,
    maxDepth: 2, promotedCount: 0,
  };

  it("contains the header and closing motto", () => {
    const msg = buildCompactionMessage(base);
    expect(msg).toContain("lossless-claude · compaction complete");
    expect(msg).toContain("Nothing was lost. Everything is remembered.");
  });

  it("calculates correct compression percentage (90% for 10x)", () => {
    const msg = buildCompactionMessage(base);
    expect(msg).toContain("90.0% saved");
  });

  it("shows message and summary counts", () => {
    const msg = buildCompactionMessage(base);
    expect(msg).toContain("messages  →  3 summaries");
    expect(msg).toContain("DAG layers deep");
  });

  it("shows promoted insight (singular) when promotedCount is 1", () => {
    const msg = buildCompactionMessage({ ...base, promotedCount: 1 });
    expect(msg).toContain("insight promoted to long-term memory");
    expect(msg).not.toContain("insights promoted");
  });

  it("shows promoted insights (plural) when promotedCount > 1", () => {
    const msg = buildCompactionMessage({ ...base, promotedCount: 3 });
    expect(msg).toContain("insights promoted to long-term memory");
  });

  it("omits promoted row when promotedCount is 0", () => {
    const msg = buildCompactionMessage({ ...base, promotedCount: 0 });
    expect(msg).not.toContain("promoted");
  });

  it("shows dash for ratio when tokensAfter is 0", () => {
    const msg = buildCompactionMessage({ ...base, tokensAfter: 0 });
    expect(msg).toContain("–");
  });

  it("bar is fully filled when all tokens are saved", () => {
    // tokensBefore > 0, tokensAfter = 0 → filled = 30, empty = 0
    const msg = buildCompactionMessage({ ...base, tokensAfter: 0 });
    expect(msg).toContain("█".repeat(30));
    expect(msg).not.toContain("░");
  });

  it("bar is fully empty when nothing is saved", () => {
    // tokensBefore === tokensAfter → saved = 0
    const msg = buildCompactionMessage({ ...base, tokensBefore: 1000, tokensAfter: 1000 });
    expect(msg).toContain("░".repeat(30));
    expect(msg).not.toContain("█");
  });

  it("formats token counts with K suffix for large numbers", () => {
    const msg = buildCompactionMessage({ ...base, tokensBefore: 50_000, tokensAfter: 5_000 });
    expect(msg).toContain("50.0K");
    expect(msg).toContain("5.0K");
  });

  it("border is 46 ━ characters wide", () => {
    const msg = buildCompactionMessage(base);
    expect(msg).toContain("━".repeat(46));
  });

  it("does not throw and clamps the bar when the context grew (tokensAfter > tokensBefore)", () => {
    expect(() => buildCompactionMessage({ ...base, tokensBefore: 1_000, tokensAfter: 2_000 })).not.toThrow();
    const msg = buildCompactionMessage({ ...base, tokensBefore: 1_000, tokensAfter: 2_000 });
    expect(msg).toContain("░".repeat(30));
    expect(msg).not.toContain("█");
    expect(msg).not.toContain("% saved");
    expect(msg).not.toContain("-100.0%");
    expect(msg).toContain("100.0% grew");
    expect(msg).toContain("2.0×  growth  ·  1.0K tokens added");
    expect(msg).not.toContain("compression");
  });

  it("labels growth from an empty baseline without a ratio or percentage", () => {
    const msg = buildCompactionMessage({ ...base, tokensBefore: 0, tokensAfter: 500 });
    expect(msg).toContain("░".repeat(30));
    expect(msg).toContain("  grew");
    expect(msg).toContain("–×  growth  ·  500 tokens added");
    expect(msg).not.toContain("% saved");
    expect(msg).not.toContain("compression");
  });
});

describe("createCompactHandler — summarizer branching", () => {
  // Use tmpdir() which always exists; these tests mock all summarizers and don't need unique project dirs
  const testCwd = tmpdir();

  it("uses createClaudeProcessSummarizer when provider is claude-process", async () => {
    vi.clearAllMocks();
    const handler = createCompactHandler(makeConfig("claude-process"), paths);
    const { res } = mockRes();
    await handler({} as any, res, JSON.stringify({ session_id: "s1", cwd: testCwd }));
    expect(createClaudeProcessSummarizer).toHaveBeenCalled();
    expect(createCodexProcessSummarizer).not.toHaveBeenCalled();
  });

  it("uses createCodexProcessSummarizer when provider is codex-process", async () => {
    vi.clearAllMocks();
    const handler = createCompactHandler(makeConfig("codex-process"), paths);
    const { res } = mockRes();
    await handler({} as any, res, JSON.stringify({ session_id: "s1", cwd: testCwd }));
    expect(createCodexProcessSummarizer).toHaveBeenCalledWith(expect.objectContaining({ model: "test-model" }));
    expect(createClaudeProcessSummarizer).not.toHaveBeenCalled();
  });

  it("uses createAnthropicSummarizer when provider is anthropic", async () => {
    vi.clearAllMocks();
    const handler = createCompactHandler(makeConfig("anthropic"), paths);
    // Trigger the handler to resolve the lazy import
    const { res } = mockRes();
    await handler({} as any, res, JSON.stringify({ session_id: "s1", cwd: testCwd }));
    expect(createAnthropicSummarizer).toHaveBeenCalledWith(expect.objectContaining({ model: "test-model" }));
    expect(createOpenAISummarizer).not.toHaveBeenCalled();
  });

  it("uses createOpenAISummarizer when provider is openai", async () => {
    vi.clearAllMocks();
    const handler = createCompactHandler(makeConfig("openai"), paths);
    const { res } = mockRes();
    await handler({} as any, res, JSON.stringify({ session_id: "s1", cwd: testCwd }));
    expect(createOpenAISummarizer).toHaveBeenCalledWith(
      expect.objectContaining({ model: "test-model", baseURL: "http://localhost:11435/v1" })
    );
    expect(createAnthropicSummarizer).not.toHaveBeenCalled();
  });

  it("passes llm.reasoning through to createOpenAISummarizer", async () => {
    vi.clearAllMocks();
    const config = makeConfig("openai");
    config.llm.reasoning = { effort: "minimal" };
    const handler = createCompactHandler(config, paths);
    const { res } = mockRes();
    await handler({} as any, res, JSON.stringify({ session_id: "s1", cwd: testCwd }));
    expect(createOpenAISummarizer).toHaveBeenCalledWith(
      expect.objectContaining({ body: { reasoning: { effort: "minimal" } } })
    );
  });

  it("returns no-op when provider is 'disabled' — no summarizer created", async () => {
    vi.clearAllMocks();
    const handler = createCompactHandler(makeConfig("disabled"), paths);
    const { res, getBody } = mockRes();
    await handler({} as any, res, JSON.stringify({ session_id: "s1", cwd: testCwd }));
    expect(createClaudeProcessSummarizer).not.toHaveBeenCalled();
    expect(createCodexProcessSummarizer).not.toHaveBeenCalled();
    expect(createAnthropicSummarizer).not.toHaveBeenCalled();
    expect(createOpenAISummarizer).not.toHaveBeenCalled();
    expect(getBody().summary).toContain("disabled");
  });

  it("auto + client=claude resolves to claude-process", async () => {
    vi.clearAllMocks();
    const handler = createCompactHandler(makeConfig("auto"), paths);
    const { res } = mockRes();
    await handler({} as any, res, JSON.stringify({ session_id: "s1", cwd: testCwd, client: "claude" }));
    expect(createClaudeProcessSummarizer).toHaveBeenCalled();
    expect(createCodexProcessSummarizer).not.toHaveBeenCalled();
  });

  it("auto + client=codex resolves to codex-process", async () => {
    vi.clearAllMocks();
    const handler = createCompactHandler(makeConfig("auto"), paths);
    const { res } = mockRes();
    await handler({} as any, res, JSON.stringify({ session_id: "s1", cwd: testCwd, client: "codex" }));
    expect(createCodexProcessSummarizer).toHaveBeenCalled();
    expect(createClaudeProcessSummarizer).not.toHaveBeenCalled();
  });

  it("uses createCopilotProcessSummarizer when provider is copilot-process", async () => {
    vi.clearAllMocks();
    const handler = createCompactHandler(makeConfig("copilot-process"), paths);
    const { res } = mockRes();
    await handler({} as any, res, JSON.stringify({ session_id: "s1", cwd: testCwd }));

    expect(createCopilotProcessSummarizer).toHaveBeenCalledWith(expect.objectContaining({ model: "test-model" }));
    expect(createClaudeProcessSummarizer).not.toHaveBeenCalled();
  });

  it("auto + client=copilot resolves to copilot-process", async () => {
    vi.clearAllMocks();
    const handler = createCompactHandler(makeConfig("auto"), paths);
    const { res } = mockRes();
    await handler({} as any, res, JSON.stringify({ session_id: "s1", cwd: testCwd, client: "copilot" }));

    expect(createCopilotProcessSummarizer).toHaveBeenCalled();
    expect(createClaudeProcessSummarizer).not.toHaveBeenCalled();
  });

  it("uses createOmpProcessSummarizer when provider is omp-process", async () => {
    vi.clearAllMocks();
    const handler = createCompactHandler(makeConfig("omp-process"), paths);
    const { res } = mockRes();
    await handler({} as any, res, JSON.stringify({ session_id: "s1", cwd: testCwd }));

    expect(createOmpProcessSummarizer).toHaveBeenCalledWith(expect.objectContaining({ model: "test-model" }));
    expect(createClaudeProcessSummarizer).not.toHaveBeenCalled();
  });

  it("auto + client=omp resolves to omp-process", async () => {
    vi.clearAllMocks();
    const handler = createCompactHandler(makeConfig("auto"), paths);
    const { res } = mockRes();
    await handler({} as any, res, JSON.stringify({ session_id: "s1", cwd: testCwd, client: "omp" }));

    expect(createOmpProcessSummarizer).toHaveBeenCalled();
    expect(createClaudeProcessSummarizer).not.toHaveBeenCalled();
  });

  it("auto + no client falls back to claude-process", async () => {
    vi.clearAllMocks();
    const handler = createCompactHandler(makeConfig("auto"), paths);
    const { res } = mockRes();
    await handler({} as any, res, JSON.stringify({ session_id: "s1", cwd: testCwd }));
    expect(createClaudeProcessSummarizer).toHaveBeenCalled();
    expect(createCodexProcessSummarizer).not.toHaveBeenCalled();
  });

  it("explicit provider ignores client override", async () => {
    vi.clearAllMocks();
    const handler = createCompactHandler(makeConfig("openai"), paths);
    const { res } = mockRes();
    await handler({} as any, res, JSON.stringify({ session_id: "s1", cwd: testCwd, client: "codex" }));
    expect(createOpenAISummarizer).toHaveBeenCalled();
    expect(createClaudeProcessSummarizer).not.toHaveBeenCalled();
    expect(createCodexProcessSummarizer).not.toHaveBeenCalled();
  });

  it("memoizes concrete providers across requests", async () => {
    vi.clearAllMocks();
    const handler = createCompactHandler(makeConfig("auto"), paths);
    const { res: res1 } = mockRes();
    const { res: res2 } = mockRes();

    await handler({} as any, res1, JSON.stringify({ session_id: "s1", cwd: testCwd, client: "codex" }));
    await handler({} as any, res2, JSON.stringify({ session_id: "s2", cwd: testCwd, client: "codex" }));

    expect(createCodexProcessSummarizer).toHaveBeenCalledTimes(1);
  });

  it("waits for project-language detection before choosing the first summary language", async () => {
    const root = mkdtempSync(join(tmpdir(), "lcm-compact-language-root-"));
    const cwd = mkdtempSync(join(tmpdir(), "lcm-compact-language-project-"));
    const scopedPaths = createLcmPaths(root);
    const transcriptPath = join(cwd, "first-summary-language.jsonl");
    writeFileSync(
      transcriptPath,
      Array.from({ length: 20 }, (_, index) => JSON.stringify({
        message: {
          role: index % 2 === 0 ? "user" : "assistant",
          content: `Mensagem ${index}: ${"conteúdo suficiente para exigir compactação ".repeat(80)}`,
        },
      })).join("\n"),
    );

    vi.mocked(scheduleProjectLanguageDetection).mockImplementationOnce(async (detectedCwd, _db, _config, detectedPaths) => {
      await Promise.resolve();
      const metaPath = projectMetaPath(detectedCwd, detectedPaths);
      mkdirSync(dirname(metaPath), { recursive: true });
      writeFileSync(metaPath, JSON.stringify({ cwd: detectedCwd, language: "pt-BR" }));
    });
    const summarize = vi.fn().mockResolvedValue("resumo curto");
    vi.mocked(createOpenAISummarizer).mockReturnValueOnce(summarize);

    try {
      const handler = createCompactHandler(makeConfig("openai"), scopedPaths);
      const { res } = mockRes();
      await handler({} as any, res, JSON.stringify({ session_id: "first-summary-language", cwd, transcript_path: transcriptPath }));

      expect(scheduleProjectLanguageDetection).toHaveBeenCalledOnce();
      expect(summarize).toHaveBeenCalledWith(
        expect.any(String),
        expect.any(Boolean),
        expect.objectContaining({ language: "pt-BR" }),
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  it("does not await detection when an explicit language already determines the summary", async () => {
    const root = mkdtempSync(join(tmpdir(), "lcm-compact-explicit-language-"));
    const cwd = mkdtempSync(join(tmpdir(), "lcm-compact-explicit-project-"));
    const scopedPaths = createLcmPaths(root);
    const dbPath = projectDbPath(cwd, scopedPaths);
    mkdirSync(dirname(dbPath), { recursive: true });
    const db = new DatabaseSync(dbPath);
    runLcmMigrations(db);
    const store = new ConversationStore(db);
    const conversation = await store.getOrCreateConversation("explicit-language");
    const messages = await store.createMessagesBulk(Array.from({ length: 20 }, (_, seq) => ({
      conversationId: conversation.conversationId,
      seq,
      role: (seq % 2 === 0 ? "user" : "assistant") as "user" | "assistant",
      content: `mensagem ${seq} ${"conteúdo ".repeat(500)}`,
      tokenCount: 1_000,
    })));
    await new SummaryStore(db).appendContextMessages(conversation.conversationId, messages.map((message) => message.messageId));
    db.close();

    vi.mocked(scheduleProjectLanguageDetection).mockReturnValueOnce(new Promise(() => {}));
    const summarize = vi.fn().mockResolvedValue("summary");
    vi.mocked(createOpenAISummarizer).mockReturnValueOnce(summarize);
    const config = { ...makeConfig("openai"), summarizer: { mock: false, language: "en" } };

    try {
      const handler = createCompactHandler(config, scopedPaths);
      const { res } = mockRes();
      await handler({} as any, res, JSON.stringify({ session_id: "explicit-language", cwd, skip_ingest: true }));
      expect(summarize).toHaveBeenCalledWith(
        expect.any(String),
        expect.any(Boolean),
        expect.objectContaining({ language: "en" }),
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
      rmSync(cwd, { recursive: true, force: true });
    }
  });
});

describe("POST /compact", () => {
  let daemon: DaemonInstance | undefined;
  const tempDirs: string[] = [];

  afterEach(async () => {
    if (daemon) {
      await daemon.stop();
      daemon = undefined;
    }
    for (const dir of tempDirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("accepts compact request and returns summary", async () => {
    daemon = await createDaemon(loadDaemonConfig("/x", { daemon: { port: 0 }, llm: { apiKey: "sk-test" } }));
    const res = await fetch(`http://127.0.0.1:${daemon.address().port}/compact`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ session_id: "test-sess", cwd: mkdtempSync(join(tmpdir(), "lossless-compact-proj-")), hook_event_name: "PreCompact" }),
    });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toHaveProperty("summary");
    expect(typeof body.summary).toBe("string");
  });

  it("reports no_work when the conversation has nothing to compact", async () => {
    daemon = await createDaemon(loadDaemonConfig("/x", { daemon: { port: 0 }, llm: { apiKey: "sk-test" } }));
    const res = await fetch(`http://127.0.0.1:${daemon.address().port}/compact`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ session_id: "empty-sess", cwd: mkdtempSync(join(tmpdir(), "lossless-compact-proj-")), skip_ingest: true }),
    });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.replayOutcome).toBe("no_work");
  });

  it("skips transcript ingestion when skip_ingest is true", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "lossless-compact-"));
    tempDirs.push(tempDir);

    const transcriptPath = join(tempDir, "session.jsonl");
    writeFileSync(
      transcriptPath,
      [
        JSON.stringify({ message: { role: "user", content: "transcript user 1" } }),
        JSON.stringify({ message: { role: "assistant", content: "transcript assistant 1" } }),
        JSON.stringify({ message: { role: "user", content: "transcript user 2" } }),
        JSON.stringify({ message: { role: "assistant", content: "transcript assistant 2" } }),
        JSON.stringify({ message: { role: "user", content: "transcript user 3" } }),
        JSON.stringify({ message: { role: "assistant", content: "transcript assistant 3" } }),
      ].join("\n"),
    );

    daemon = await createDaemon(loadDaemonConfig("/x", {
      daemon: { port: 0 },
      llm: { provider: "openai", model: "test-model", apiKey: "sk-test", baseURL: "http://localhost:11435/v1" },
    }));

    const baseUrl = `http://127.0.0.1:${daemon.address().port}`;
    const sessionId = "skip-ingest-session";

    const ingestRes = await fetch(`${baseUrl}/ingest`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        session_id: sessionId,
        cwd: tempDir,
        messages: [
          { role: "user", content: "stored user 1", tokenCount: 3 },
          { role: "assistant", content: "stored assistant 1", tokenCount: 4 },
          { role: "user", content: "stored user 2", tokenCount: 3 },
          { role: "assistant", content: "stored assistant 2", tokenCount: 4 },
        ],
      }),
    });

    expect(ingestRes.status).toBe(200);
    expect(await ingestRes.json()).toMatchObject({ ingested: 4 });
    expect(await readMessageCount(tempDir, sessionId)).toBe(4);

    const compactRes = await fetch(`${baseUrl}/compact`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        session_id: sessionId,
        cwd: tempDir,
        transcript_path: transcriptPath,
        skip_ingest: true,
      }),
    });

    expect(compactRes.status).toBe(200);
    expect(await readMessageCount(tempDir, sessionId)).toBe(4);
  });

  it("accepts previous_summary and returns latestSummaryContent", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "lossless-compact-prev-summary-"));
    tempDirs.push(tempDir);

    // Use mock summarizer so compact actually produces a summary
    daemon = await createDaemon(loadDaemonConfig("/x", {
      daemon: { port: 0 },
      summarizer: { mock: true },
    }));

    const baseUrl = `http://127.0.0.1:${daemon.address().port}`;
    const sessionId = "prev-summary-session";

    // Ingest enough messages to trigger compaction
    const messages: Array<{ role: string; content: string; tokenCount: number }> = [];
    for (let i = 0; i < 50; i++) {
      messages.push({ role: "user", content: `msg ${i}`, tokenCount: 100 });
      messages.push({ role: "assistant", content: `resp ${i}`, tokenCount: 100 });
    }
    const ingestRes = await fetch(`${baseUrl}/ingest`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ session_id: sessionId, cwd: tempDir, messages }),
    });
    expect(ingestRes.status).toBe(200);

    // Compact with previous_summary — verify it doesn't reject and returns latestSummaryContent
    const compactRes = await fetch(`${baseUrl}/compact`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        session_id: sessionId,
        cwd: tempDir,
        previous_summary: "prior context from previous session",
      }),
    });

    expect(compactRes.status).toBe(200);
    const body = await compactRes.json();
    // Verify latestSummaryContent is returned (proves previous_summary was accepted and compact ran)
    expect(typeof body.latestSummaryContent).toBe("string");
    expect(body.latestSummaryContent.length).toBeGreaterThan(0);
  });

  it("returns latestSummaryContent when summary is created", async () => {
    // Setup: create a real daemon with mock summarizer so compact produces a real summary
    const tempDir = mkdtempSync(join(tmpdir(), "lossless-compact-latest-content-"));
    tempDirs.push(tempDir);

    daemon = await createDaemon(loadDaemonConfig("/x", {
      daemon: { port: 0 },
      summarizer: { mock: true },
    }));

    const baseUrl = `http://127.0.0.1:${daemon.address().port}`;
    const sessionId = "latest-content-session";

    // Ingest a substantial amount of messages to trigger compaction
    const messageData: Array<{ role: string; content: string; tokenCount: number }> = [];
    for (let i = 1; i <= 100; i++) {
      messageData.push({ role: "user" as const, content: `user message ${i}`, tokenCount: 100 });
      messageData.push({ role: "assistant" as const, content: `assistant response ${i}`, tokenCount: 100 });
    }

    const ingestRes = await fetch(`${baseUrl}/ingest`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        session_id: sessionId,
        cwd: tempDir,
        messages: messageData,
      }),
    });
    expect(ingestRes.status).toBe(200);

    // Compact with sufficient data to trigger actual summarization
    const compactRes = await fetch(`${baseUrl}/compact`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        session_id: sessionId,
        cwd: tempDir,
      }),
    });

    expect(compactRes.status).toBe(200);
    const body = await compactRes.json();

    // Mock summarizer guarantees a summary is created — assert unconditionally
    expect(typeof body.latestSummaryContent).toBe("string");
    expect(body.latestSummaryContent.length).toBeGreaterThan(0);
  });

  it("updates redaction_stats when transcript ingestion contains secrets", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "lossless-compact-redact-"));
    tempDirs.push(tempDir);

    const transcriptPath = join(tempDir, "compact-redact-stats.jsonl");
    writeFileSync(
      transcriptPath,
      [
        // ghp_ + 36 alphanumeric chars → matches built-in GitHub token pattern
        JSON.stringify({ message: { role: "user", content: "token ghp_AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA here" } }),
        JSON.stringify({ message: { role: "assistant", content: "noted" } }),
        JSON.stringify({ message: { role: "user", content: "ok" } }),
      ].join("\n"),
    );

    // createAnthropicSummarizer is mocked at the top of this file
    daemon = await createDaemon(loadDaemonConfig("/x", {
      daemon: { port: 0 },
      llm: { provider: "anthropic", apiKey: "sk-test" },
    }));

    const res = await fetch(`http://127.0.0.1:${daemon.address().port}/compact`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        session_id: "compact-redact-stats",
        cwd: tempDir,
        transcript_path: transcriptPath,
      }),
    });

    expect(res.status).toBe(200);

    const db = new DatabaseSync(projectDbPath(tempDir, paths));
    try {
      const rows = db.prepare(
        "SELECT category, count FROM redaction_stats ORDER BY category"
      ).all() as Array<{ category: string; count: number }>;
      const byCategory = Object.fromEntries(rows.map((r) => [r.category, r.count]));
      // ghp_ token is matched by gitleaks github-pat pattern (gitleaks takes priority over native)
      expect(byCategory["gitleaks"]).toBeGreaterThan(0);
    } finally {
      db.close();
    }
  });

  it("a session first written by /compact matches one first written by /ingest (#503)", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "lossless-compact-first-"));
    tempDirs.push(tempDir);
    daemon = await createDaemon(loadDaemonConfig("/x", {
      daemon: { port: 0 },
      llm: { provider: "anthropic", apiKey: "sk-test" },
    }));
    const port = daemon.address().port;

    // A subagent-shaped transcript: the sidecar carries the attribution, the
    // messages carry Structure. Neither route is told either one explicitly.
    const subagentsDir = join(tempDir, "parent-session", "subagents");
    mkdirSync(subagentsDir, { recursive: true });
    const transcriptFor = (sessionId: string) => {
      const path = join(subagentsDir, `${sessionId}.jsonl`);
      writeFileSync(path, [
        JSON.stringify({ message: { role: "user", content: "<command-name>/model</command-name><command-args>opus</command-args>" } }),
        JSON.stringify({ message: { role: "assistant", content: [{ type: "tool_use", name: "Skill", input: { skill: "grilling" } }] } }),
      ].join("\n"));
      writeFileSync(join(subagentsDir, `${sessionId}.meta.json`), JSON.stringify({ agentType: "Explore", description: "look around" }));
      return path;
    };
    const post = (route: string, body: Record<string, unknown>) => fetch(`http://127.0.0.1:${port}${route}`, {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
    });

    expect((await post("/compact", { session_id: "agent-compact-first", cwd: tempDir, transcript_path: transcriptFor("agent-compact-first") })).status).toBe(200);
    expect((await post("/ingest", { session_id: "agent-ingest-first", cwd: tempDir, transcript_path: transcriptFor("agent-ingest-first") })).status).toBe(200);

    const db = new DatabaseSync(projectDbPath(tempDir, paths));
    try {
      const snapshot = (sessionId: string) => ({
        attribution: db.prepare("SELECT parent_session_id, subagent_type, subagent_desc FROM conversations WHERE session_id = ?").get(sessionId),
        parts: db.prepare(
          `SELECT m.seq, part_type, tool_name, tool_input FROM message_parts mp
           JOIN messages m ON m.message_id = mp.message_id
           JOIN conversations c ON c.conversation_id = m.conversation_id
           WHERE c.session_id = ? ORDER BY m.seq, ordinal`,
        ).all(sessionId),
      });
      const viaCompact = snapshot("agent-compact-first");
      expect(viaCompact.attribution).toEqual({ parent_session_id: "parent-session", subagent_type: "Explore", subagent_desc: "look around" });
      expect(viaCompact.parts).toEqual([
        { seq: 0, part_type: "command", tool_name: "/model", tool_input: "opus" },
        { seq: 1, part_type: "skill", tool_name: "grilling", tool_input: null },
      ]);
      expect(snapshot("agent-ingest-first")).toEqual(viaCompact);
    } finally {
      db.close();
    }
  });
});

describe("POST /compact with disabled provider", () => {
  let daemon: DaemonInstance | undefined;
  afterEach(async () => { if (daemon) { await daemon.stop(); daemon = undefined; } });

  it("returns early with message when provider is disabled", async () => {
    const config = loadDaemonConfig("/x", {
      daemon: { port: 0 },
      llm: { provider: "disabled" },
    });
    daemon = await createDaemon(config);
    const res = await fetch(`http://127.0.0.1:${daemon.address().port}/compact`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ session_id: "test-sess", cwd: mkdtempSync(join(tmpdir(), "lossless-disabled-proj-")) }),
    });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.summary).toContain("disabled");
  });
});

describe("POST /compact — scrub redaction during transcript ingestion", () => {
  let daemon: DaemonInstance | undefined;
  const tempDirs: string[] = [];

  afterEach(async () => {
    if (daemon) {
      await daemon.stop();
      daemon = undefined;
    }
    for (const dir of tempDirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("redacts sensitive patterns from transcript messages during compaction", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "lossless-compact-scrub-"));
    tempDirs.push(tempDir);

    const secret = "sk-ant-api03-AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";
    const transcriptPath = join(tempDir, "scrub-compact-session.jsonl");
    writeFileSync(
      transcriptPath,
      [
        JSON.stringify({ message: { role: "user", content: `my key is ${secret}` } }),
        JSON.stringify({ message: { role: "assistant", content: "I see your key" } }),
        JSON.stringify({ message: { role: "user", content: "thanks" } }),
        JSON.stringify({ message: { role: "assistant", content: "you're welcome" } }),
      ].join("\n"),
    );

    // Create daemon with sensitivePatterns configured (built-in patterns already cover sk-ant-*)
    daemon = await createDaemon(loadDaemonConfig("/x", {
      daemon: { port: 0 },
      llm: { provider: "openai", model: "test-model", apiKey: "sk-test", baseURL: "http://localhost:11435/v1" },
      security: { sensitivePatterns: [] },
    }));

    const baseUrl = `http://127.0.0.1:${daemon.address().port}`;
    const sessionId = "scrub-compact-session";

    // Compact with transcript (not skip_ingest) — scrubber should redact the secret
    const compactRes = await fetch(`${baseUrl}/compact`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        session_id: sessionId,
        cwd: tempDir,
        transcript_path: transcriptPath,
      }),
    });

    expect(compactRes.status).toBe(200);

    // Verify messages were ingested
    const msgCount = await readMessageCount(tempDir, sessionId);
    expect(msgCount).toBe(4);

    // Verify the secret was redacted in stored message content
    const contents = await readMessageContents(tempDir, sessionId);
    const userMsg = contents[0];
    expect(userMsg).toContain("[REDACTED]");
    expect(userMsg).not.toContain(secret);

    // Verify redaction_stats table was updated
    const db = new DatabaseSync(projectDbPath(tempDir, paths));
    try {
      runLcmMigrations(db);
      const pid = projectId(tempDir);
      const row = db.prepare(
        "SELECT count FROM redaction_stats WHERE project_id = ? AND category = 'built_in'",
      ).get(pid) as { count: number } | undefined;
      expect(row).toBeDefined();
      expect(row!.count).toBeGreaterThan(0);
    } finally {
      db.close();
    }
  });
});

describe("POST /compact — Codex transcript capture (#505)", () => {
  let daemon: DaemonInstance | undefined;
  const tempDirs: string[] = [];

  afterEach(async () => {
    if (daemon) {
      await daemon.stop();
      daemon = undefined;
    }
    for (const dir of tempDirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  const codexMessage = (role: "user" | "assistant", text: string) => JSON.stringify({
    type: "response_item",
    payload: { type: "message", role, content: [{ type: role === "user" ? "input_text" : "output_text", text }] },
  });

  it("ingests the delta of a Codex session through the same adapter /ingest reads with", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "lossless-compact-codex-"));
    tempDirs.push(tempDir);
    const sessionId = "codex-compact-session";
    const transcriptPath = join(tempDir, "rollout.jsonl");
    const meta = JSON.stringify({ type: "session_meta", payload: { id: sessionId, cwd: tempDir } });
    writeFileSync(transcriptPath, `${meta}\n${codexMessage("user", "first")}\n${codexMessage("assistant", "second")}\n`);

    daemon = await createDaemon(loadDaemonConfig("/x", { daemon: { port: 0 }, summarizer: { mock: true } }));
    const post = (route: string, body: Record<string, unknown>) => fetch(`http://127.0.0.1:${daemon!.address().port}${route}`, {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
    });

    const ingested = await post("/ingest", { session_id: sessionId, cwd: tempDir, client: "codex", transcript_path: transcriptPath });
    expect(await ingested.json()).toMatchObject({ ingested: 2 });

    appendFileSync(transcriptPath, `${codexMessage("user", "third, after the last /ingest")}\n`);
    const compacted = await post("/compact", { session_id: sessionId, cwd: tempDir, client: "codex", transcript_path: transcriptPath });
    expect(compacted.status, await compacted.clone().text()).toBe(200);
    expect(await readMessageContents(tempDir, sessionId)).toEqual(["first", "second", "third, after the last /ingest"]);

    // The cursor /compact advanced is the one the next /ingest resumes from.
    appendFileSync(transcriptPath, `${codexMessage("assistant", "fourth")}\n`);
    const resumed = await post("/ingest", { session_id: sessionId, cwd: tempDir, client: "codex", transcript_path: transcriptPath });
    expect(await resumed.json()).toMatchObject({ ingested: 1 });
    expect(await readMessageContents(tempDir, sessionId)).toHaveLength(4);
  });

  it("answers 400 for a Codex transcript that names another project instead of silently reading nothing", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "lossless-compact-codex-mismatch-"));
    tempDirs.push(tempDir);
    const transcriptPath = join(tempDir, "rollout.jsonl");
    const meta = JSON.stringify({ type: "session_meta", payload: { id: "codex-other", cwd: join(tempDir, "elsewhere") } });
    writeFileSync(transcriptPath, `${meta}\n${codexMessage("user", "first")}\n`);

    daemon = await createDaemon(loadDaemonConfig("/x", { daemon: { port: 0 }, summarizer: { mock: true } }));
    const res = await fetch(`http://127.0.0.1:${daemon.address().port}/compact`, {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ session_id: "codex-other", cwd: tempDir, client: "codex", transcript_path: transcriptPath }),
    });
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: "Codex transcript cwd does not match requested project" });
  });
});

describe("replay restart during compaction", () => {
  it("waits for a same-session summary and leaves only the reset message context", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "lcm-replay-restart-"));
    const sessionId = "replay-session";
    const config = makeConfig("openai");
    config.daemon.port = 0;
    const daemon = await createDaemon(config);
    const url = `http://127.0.0.1:${daemon.address().port}`;
    const client = new DaemonClient(url);
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    let compacting: Promise<unknown> | undefined;
    try {
      const messages = Array.from({ length: 20 }, (_, i) => ({
        role: i % 2 ? "assistant" : "user",
        content: `message ${i} ${"context ".repeat(100)}`,
        tokenCount: 200,
      }));
      await client.post("/ingest", { cwd, session_id: sessionId, messages });
      createReplayRun({ cwd, paths, command: "import", runId: "restart-run", sessions: [{ sessionId }] });
      vi.mocked(createOpenAISummarizer).mockReturnValueOnce(async () => {
        entered.resolve();
        await release.promise;
        return "summary of interrupted compaction";
      });

      compacting = client.post("/compact", { cwd, session_id: sessionId, skip_ingest: true });
      await entered.promise;
      const resetting = clearReplayState({ cwd, paths, command: "import", client });
      expect(await Promise.race([resetting.then(() => "done"), new Promise<string>((resolve) => setTimeout(() => resolve("waiting"), 50))]))
        .toBe("waiting");
      release.resolve();
      await compacting;
      expect(await resetting).toBe(true);
      expect(await readSummaryCount(cwd, sessionId)).toBe(0);
      expect(await readContextMessageContents(cwd, sessionId)).toEqual(messages.map((m) => m.content));
    } finally {
      release.resolve();
      await compacting;
      await daemon.stop();
      rmSync(cwd, { recursive: true, force: true });
      rmSync(projectDir(cwd, paths), { recursive: true, force: true });
    }
  }, 10_000);

  it("refuses a reset whose manifest gained a session it holds no guard for", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "lcm-replay-restart-grown-"));
    const config = makeConfig("openai");
    config.daemon.port = 0;
    const daemon = await createDaemon(config);
    const client = new DaemonClient(`http://127.0.0.1:${daemon.address().port}`);
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    let compacting: Promise<unknown> | undefined;
    try {
      const messages = Array.from({ length: 20 }, (_, i) => ({
        role: i % 2 ? "assistant" : "user", content: `message ${i} ${"context ".repeat(100)}`, tokenCount: 200,
      }));
      await client.post("/ingest", { cwd, session_id: "first", messages });
      await client.post("/ingest", { cwd, session_id: "added", messages: messages.slice(0, 2) });
      createReplayRun({ cwd, paths, command: "import", runId: "first-run", sessions: [{ sessionId: "first" }] });
      vi.mocked(createOpenAISummarizer).mockReturnValueOnce(async () => {
        entered.resolve();
        await release.promise;
        return "summary of interrupted compaction";
      });
      compacting = client.post("/compact", { cwd, session_id: "first", skip_ingest: true });
      await entered.promise;
      vi.mocked(replaySessionsToClear).mockClear();
      const resetting = client.post("/replay-reset", { cwd, command: "import" });
      resetting.catch(() => {});
      // The reset has read its manifest and now waits on the first session's guard.
      await vi.waitFor(() => expect(replaySessionsToClear).toHaveBeenCalledTimes(1));
      // Another replay adds a session while the reset waits for the first one's summary.
      createReplayRun({ cwd, paths, command: "import", runId: "second-run", sessions: [{ sessionId: "added" }] });
      release.resolve();
      await compacting;
      await expect(resetting).rejects.toMatchObject({ status: 409 });
      expect(await readSummaryCount(cwd, "first")).toBeGreaterThan(0);
    } finally {
      release.resolve();
      await compacting;
      await daemon.stop();
      rmSync(cwd, { recursive: true, force: true });
      rmSync(projectDir(cwd, paths), { recursive: true, force: true });
    }
  }, 10_000);

  it.each([
    ["malformed JSON", "{", "invalid JSON"],
    ["a JSON null", "null", "cwd and replay command are required"],
    ["an array", "[]", "cwd and replay command are required"],
    ["a missing cwd", JSON.stringify({ command: "import" }), "cwd and replay command are required"],
    ["an unknown command", JSON.stringify({ cwd: "/tmp", command: "other" }), "cwd and replay command are required"],
  ])("answers 400 to %s", async (_label, body, error) => {
    const response = mockRes();
    await createReplayResetHandler(paths)({} as any, response.res, body);
    expect(response.res.writeHead.mock.calls[0][0]).toBe(400);
    expect(response.getBody()).toEqual({ error });
  });
});

describe("PreCompact reply budget", () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  function writeBacklog(cwd: string, sessionId: string): string {
    const transcriptPath = join(cwd, `${sessionId}.jsonl`);
    writeFileSync(transcriptPath, Array.from({ length: 20 }, (_, index) => JSON.stringify({
      message: { role: index % 2 ? "assistant" : "user",
        content: `message ${index} ${"content for compaction ".repeat(100)}` },
    })).join("\n") + "\n");
    return transcriptPath;
  }

  function replyRecorder() {
    const replied = Promise.withResolvers<{ status: number; body: Record<string, unknown> }>();
    let status = 0;
    const res = {
      writeHead: vi.fn((code: number) => { status = code; return res; }),
      end: vi.fn((data?: string) => { replied.resolve({ status, body: JSON.parse(data || "{}") }); }),
    } as any;
    return { res, replied: replied.promise };
  }

  function justCompacted(cwd: string, sessionId: string): boolean {
    const db = new DatabaseSync(projectDbPath(cwd, paths));
    try {
      return wasSessionJustCompacted(db, sessionId);
    } finally {
      db.close();
    }
  }

  it("answers 202 after Capture when the estimated summary cannot fit, then finishes the summary", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "lcm-precompact-deferred-"));
    dirs.push(cwd);
    const transcriptPath = writeBacklog(cwd, "deferred");
    const resume = Promise.withResolvers<void>();
    let calls = 0;
    vi.mocked(createOpenAISummarizer).mockReturnValueOnce(async () => {
      calls += 1;
      await resume.promise;
      return "summary of the deferred backlog";
    });
    const { res, replied } = replyRecorder();
    const compacting = createCompactHandler(makeConfig("openai"), paths)({} as any, res, JSON.stringify({
      session_id: "deferred", cwd, transcript_path: transcriptPath, capture_required: true, reply_budget_ms: 1_000,
    }));
    try {
      const reply = await Promise.race([replied, compacting.then(() => { throw new Error("handler ended before replying"); })]);
      expect(reply.status).toBe(202);
      expect(reply.body).toMatchObject({
        captureOutcome: { status: "completed", messages: 20 },
        summaryOutcome: { status: "deferred", reason: "over-budget" },
      });
      expect(await readMessageCount(cwd, "deferred")).toBe(20);
      // The restore after this PreCompact runs while the summary is still being written.
      expect(justCompacted(cwd, "deferred")).toBe(true);
    } finally {
      resume.resolve();
      await compacting;
    }
    expect(calls).toBeGreaterThan(0);
    expect(res.end).toHaveBeenCalledTimes(1);
    expect(await readSummaryCount(cwd, "deferred")).toBeGreaterThan(0);
    const observations = new EventsDb(eventsDbPath(cwd, paths));
    try {
      expect(observations.getHookObservationSummary("deferred")).toEqual(expect.arrayContaining([
        expect.objectContaining({ operation: "summary", status: "completed", count: 1 }),
      ]));
    } finally {
      observations.close();
    }
  }, 10_000);

  it("waits for the summary when the estimate fits the budget", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "lcm-precompact-in-budget-"));
    dirs.push(cwd);
    const transcriptPath = writeBacklog(cwd, "in-budget");
    vi.mocked(createOpenAISummarizer).mockReturnValueOnce(async () => "summary within the budget");
    const { res, replied } = replyRecorder();
    await createCompactHandler(makeConfig("openai"), paths)({} as any, res, JSON.stringify({
      session_id: "in-budget", cwd, transcript_path: transcriptPath, capture_required: true, reply_budget_ms: 600_000,
    }));
    const reply = await replied;
    expect(reply.status).toBe(200);
    expect(reply.body.summaryOutcome).toMatchObject({ status: "completed" });
  });

  // 2147483648 ms is past the longest delay a timer honours.
  it.each([0, -1, 1.5, "110000", 2_147_483_648])("rejects reply_budget_ms %j", async (budget) => {
    const { res, replied } = replyRecorder();
    await createCompactHandler(makeConfig("openai"), paths)({} as any, res, JSON.stringify({
      session_id: "bad-budget", cwd: tmpdir(), capture_required: true, reply_budget_ms: budget,
    }));
    expect((await replied).status).toBe(400);
  });

  it("leaves an unforced run to the engine's thresholds", async () => {
    vi.stubEnv("LCM_LEAF_CHUNK_TOKENS", "1000000");
    try {
      const cwd = mkdtempSync(join(tmpdir(), "lcm-unforced-"));
      dirs.push(cwd);
      const transcriptPath = writeBacklog(cwd, "unforced");
      const summarize = vi.fn(async () => "unexpected summary");
      vi.mocked(createOpenAISummarizer).mockReturnValueOnce(summarize);
      const { res, replied } = replyRecorder();
      await createCompactHandler(makeConfig("openai"), paths)({} as any, res, JSON.stringify({
        session_id: "unforced", cwd, transcript_path: transcriptPath, force: false,
      }));
      expect((await replied).body).toMatchObject({ replayOutcome: "no_work" });
      expect(summarize).not.toHaveBeenCalled();
      // No restore follows an unforced run, so it must not claim the session was just compacted.
      expect(justCompacted(cwd, "unforced")).toBe(false);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  async function startIncrementalRun(sessionId: string, log: DaemonLog = noopDaemonLog) {
    const cwd = mkdtempSync(join(tmpdir(), `lcm-${sessionId}-`));
    dirs.push(cwd);
    const transcriptPath = writeBacklog(cwd, sessionId);
    const entered = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    vi.mocked(createOpenAISummarizer).mockReturnValueOnce(async () => {
      entered.resolve();
      await resume.promise;
      return "summary of an incremental leaf";
    });
    const handler = createCompactHandler(makeConfig("openai"), paths, undefined, log);
    const incremental = handler({} as any, replyRecorder().res, JSON.stringify({
      session_id: sessionId, cwd, transcript_path: transcriptPath, force: false,
    }));
    await Promise.race([entered.promise, incremental.then(() => { throw new Error("incremental run did not reach its LLM"); })]);
    appendFileSync(transcriptPath, JSON.stringify({ message: { role: "user", content: "tail after the incremental run" } }) + "\n");
    return { cwd, transcriptPath, handler, incremental, resume };
  }

  it("lets a PreCompact wait out an incremental run, then summarize the residual", async () => {
    vi.stubEnv("LCM_LEAF_CHUNK_TOKENS", "1000");
    const run = await startIncrementalRun("wait-incremental");
    try {
      const { res, replied } = replyRecorder();
      const precompact = run.handler({} as any, res, JSON.stringify({
        session_id: "wait-incremental", cwd: run.cwd, transcript_path: run.transcriptPath,
        capture_required: true, reply_budget_ms: 600_000,
      }));
      const early = await Promise.race([replied.then(() => "replied"), new Promise((resolve) => setTimeout(resolve, 500, "waiting"))]);
      expect(early).toBe("waiting");
      run.resume.resolve();
      await run.incremental;
      const reply = await replied;
      await precompact;
      expect(reply.status).toBe(200);
      expect(reply.body.captureOutcome).toMatchObject({ status: "completed", messages: 1 });
      expect(reply.body.summaryOutcome).not.toMatchObject({ reason: "busy" });
    } finally {
      run.resume.resolve();
      await run.incremental;
      vi.unstubAllEnvs();
    }
  }, 15_000);

  it("captures before waiting for an incremental run, so a transcript rewritten meanwhile is not stored", async () => {
    vi.stubEnv("LCM_LEAF_CHUNK_TOKENS", "1000");
    const run = await startIncrementalRun("capture-before-wait");
    try {
      const before = await readMessageCount(run.cwd, "capture-before-wait");
      const { res, replied } = replyRecorder();
      const precompact = run.handler({} as any, res, JSON.stringify({
        session_id: "capture-before-wait", cwd: run.cwd, transcript_path: run.transcriptPath,
        capture_required: true, reply_budget_ms: 600_000,
      }));
      // While the PreCompact waits for the run, the tail it was asked to capture is stored.
      await vi.waitFor(async () => expect(await readMessageCount(run.cwd, "capture-before-wait")).toBe(before + 1),
        { timeout: 5_000, interval: 50 });
      // A parallel PreCompact hook then folds that row in the transcript.
      const folded = "[tokenade:elided 9 tokens on cold resume — recover: tokenade expand-ref 0123456789ab]";
      writeFileSync(run.transcriptPath, readFileSync(run.transcriptPath, "utf8").replace("tail after the incremental run", folded));
      run.resume.resolve();
      await run.incremental;
      await replied;
      await precompact;
      const contents = await readMessageContents(run.cwd, "capture-before-wait");
      expect(contents).toContain("tail after the incremental run");
      expect(contents).not.toContain(folded);
    } finally {
      run.resume.resolve();
      await run.incremental;
      vi.unstubAllEnvs();
    }
  }, 15_000);

  it.each([20_000, 100_000])("answers 202 at once when an incremental run cannot finish within a %i ms budget", async (budget) => {
    vi.stubEnv("LCM_LEAF_CHUNK_TOKENS", "1000");
    const sessionId = `no-room-incremental-${budget}`;
    const log = { ...noopDaemonLog, write: vi.fn<DaemonLog["write"]>() };
    const run = await startIncrementalRun(sessionId, log);
    try {
      const { res, replied } = replyRecorder();
      const begin = Date.now();
      await run.handler({} as any, res, JSON.stringify({
        session_id: sessionId, cwd: run.cwd, transcript_path: run.transcriptPath,
        capture_required: true, reply_budget_ms: budget,
      }));
      const reply = await replied;
      // The run's remainder is several calls; waiting for it would only end in the busy skip.
      expect(Date.now() - begin).toBeLessThan(5_000);
      expect(reply.status).toBe(202);
      expect(reply.body.captureOutcome).toMatchObject({ status: "completed", messages: 1 });
      expect(reply.body.summaryOutcome).toMatchObject({ status: "deferred", reason: "over-budget" });
      expect(log.write).toHaveBeenCalledWith("info", "precompact.deferred", expect.objectContaining({
        session_id: sessionId, reason: "over-budget", in_flight: true,
      }));
      expect(justCompacted(run.cwd, sessionId)).toBe(true);
      const observations = new EventsDb(eventsDbPath(run.cwd, paths));
      try {
        expect(observations.getHookObservationSummary(sessionId)).toEqual(expect.arrayContaining([
          expect.objectContaining({ operation: "capture", status: "completed", count: 1 }),
          expect.objectContaining({ operation: "summary", status: "deferred", reason: "over-budget", count: 1 }),
        ]));
      } finally {
        observations.close();
      }
    } finally {
      run.resume.resolve();
      await run.incremental;
      vi.unstubAllEnvs();
    }
  }, 15_000);

  describe("precompact.estimate", () => {
    const recordingLog = () => ({ ...noopDaemonLog, write: vi.fn<DaemonLog["write"]>() });
    const estimates = (log: ReturnType<typeof recordingLog>) => log.write.mock.calls
      .filter(([, event]) => event === "precompact.estimate").map(([, , fields]) => fields);
    afterEach(() => {
      vi.useRealTimers();
      vi.unstubAllEnvs();
    });

    it("pairs a deferred PreCompact's estimate with the run that went on after the 202", async () => {
      vi.stubEnv("LCM_LEAF_CHUNK_TOKENS", "1000");
      vi.stubEnv("LCM_CONDENSED_TARGET_TOKENS", "100");
      const cwd = mkdtempSync(join(tmpdir(), "lcm-estimate-deferred-"));
      dirs.push(cwd);
      const transcriptPath = writeBacklog(cwd, "estimate-deferred");
      let leafCalls = 0;
      let condensedCalls = 0;
      vi.mocked(createOpenAISummarizer).mockReturnValueOnce(async (_text, _aggressive, ctx) => {
        if (ctx?.isCondensed) {
          condensedCalls += 1;
          return "condensed summary";
        }
        leafCalls += 1;
        // Long enough that the leaf summaries reach the condensed pass's minimum input.
        return [...Array(30).keys()].map((index) => `point ${index}`).join(", ");
      });
      const log = recordingLog();
      const { res, replied } = replyRecorder();
      await createCompactHandler(makeConfig("openai"), paths, undefined, log)({} as IncomingMessage, res, JSON.stringify({
        session_id: "estimate-deferred", cwd, transcript_path: transcriptPath, capture_required: true, reply_budget_ms: 1_000,
      }));
      expect((await replied).status).toBe(202);
      // Each message overflows a chunk holding another, so the plan sees more leaf calls than the formula.
      expect(leafCalls).toBeGreaterThan(1);
      expect(condensedCalls).toBeGreaterThan(0);
      const records = estimates(log);
      expect(records).toEqual([{
        cwd: expect.any(String), session_id: "estimate-deferred", budget_ms: 1_000, remaining_ms: expect.any(Number),
        raw_formula_calls: expect.any(Number), planned_leaf_calls: leafCalls, estimated_ms: expect.any(Number),
        decision: "defer", in_flight: false, deferred: "over-budget", outcome: "compacted",
        leaf_calls: leafCalls, condensed_calls: condensedCalls, elapsed_ms: expect.any(Number),
      }]);
      expect(records[0]?.estimated_ms).toBe(Number(records[0]?.raw_formula_calls) * 30_000);
      expect(Number(records[0]?.raw_formula_calls)).toBeLessThan(leafCalls);
      expect(Number(records[0]?.remaining_ms)).toBeLessThanOrEqual(1_000);
    });

    it("records a run the estimate let through as answered", async () => {
      const cwd = mkdtempSync(join(tmpdir(), "lcm-estimate-in-budget-"));
      dirs.push(cwd);
      const transcriptPath = writeBacklog(cwd, "estimate-in-budget");
      vi.mocked(createOpenAISummarizer).mockReturnValueOnce(async () => "summary within the budget");
      const log = recordingLog();
      const { res, replied } = replyRecorder();
      await createCompactHandler(makeConfig("openai"), paths, undefined, log)({} as IncomingMessage, res, JSON.stringify({
        session_id: "estimate-in-budget", cwd, transcript_path: transcriptPath, capture_required: true, reply_budget_ms: 600_000,
      }));
      expect((await replied).status).toBe(200);
      expect(estimates(log)).toEqual([expect.objectContaining({
        decision: "run", in_flight: false, deferred: null, outcome: "compacted", planned_leaf_calls: 1, leaf_calls: 1,
      })]);
    });

    it("counts the passes of a run that failed after publishing some", async () => {
      vi.stubEnv("LCM_LEAF_CHUNK_TOKENS", "1000");
      const cwd = mkdtempSync(join(tmpdir(), "lcm-estimate-failed-"));
      dirs.push(cwd);
      const transcriptPath = writeBacklog(cwd, "estimate-failed");
      let calls = 0;
      vi.mocked(createOpenAISummarizer).mockReturnValueOnce(async () => {
        if (++calls === 2) throw new Error("summarizer timed out");
        return "summary before the failure";
      });
      const log = recordingLog();
      await createCompactHandler(makeConfig("openai"), paths, undefined, log)({} as IncomingMessage, replyRecorder().res, JSON.stringify({
        session_id: "estimate-failed", cwd, transcript_path: transcriptPath, capture_required: true, reply_budget_ms: 600_000,
      }));
      expect(calls).toBe(2);
      // The first pass was published, the second spent its call before failing.
      expect(estimates(log)).toEqual([expect.objectContaining({ outcome: "failed", leaf_calls: 2, condensed_calls: 0 })]);
    });

    it("records a run the estimate let through that ran past the budget", async () => {
      const cwd = mkdtempSync(join(tmpdir(), "lcm-estimate-expired-"));
      dirs.push(cwd);
      const transcriptPath = writeBacklog(cwd, "estimate-expired");
      const entered = Promise.withResolvers<void>();
      const resume = Promise.withResolvers<void>();
      vi.mocked(createOpenAISummarizer).mockReturnValueOnce(async () => {
        entered.resolve();
        await resume.promise;
        return "summary finished after the reply";
      });
      const log = recordingLog();
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
      const compacting = createCompactHandler(makeConfig("openai"), paths, undefined, log)({} as IncomingMessage,
        replyRecorder().res, JSON.stringify({
          session_id: "estimate-expired", cwd, transcript_path: transcriptPath, capture_required: true, reply_budget_ms: 600_000,
        }));
      try {
        await Promise.race([entered.promise, compacting.then(() => { throw new Error("handler ended before its model call"); })]);
        await vi.advanceTimersByTimeAsync(600_000 - 3_000);
      } finally {
        resume.resolve();
        await compacting;
      }
      expect(estimates(log)).toEqual([expect.objectContaining({
        decision: "run", deferred: "budget-expired", outcome: "compacted", leaf_calls: 1, elapsed_ms: 600_000 - 3_000,
      })]);
    }, 15_000);

    it("records a PreCompact that left the summary to a run in flight, and nothing for a run without a budget", async () => {
      vi.stubEnv("LCM_LEAF_CHUNK_TOKENS", "1000");
      const log = recordingLog();
      const run = await startIncrementalRun("estimate-in-flight", log);
      try {
        const { res, replied } = replyRecorder();
        await run.handler({} as IncomingMessage, res, JSON.stringify({
          session_id: "estimate-in-flight", cwd: run.cwd, transcript_path: run.transcriptPath,
          capture_required: true, reply_budget_ms: 20_000,
        }));
        expect((await replied).status).toBe(202);
      } finally {
        run.resume.resolve();
        await run.incremental;
      }
      expect(estimates(log)).toEqual([expect.objectContaining({
        decision: "defer", in_flight: true, deferred: "over-budget", outcome: "none", leaf_calls: 0, condensed_calls: 0,
      })]);
    }, 15_000);

    it("keeps the wait decision of a PreCompact that waited out a run in flight and then ran the residual", async () => {
      vi.stubEnv("LCM_LEAF_CHUNK_TOKENS", "1000");
      const log = recordingLog();
      const run = await startIncrementalRun("estimate-wait", log);
      try {
        const before = await readMessageCount(run.cwd, "estimate-wait");
        const { res, replied } = replyRecorder();
        const precompact = run.handler({} as IncomingMessage, res, JSON.stringify({
          session_id: "estimate-wait", cwd: run.cwd, transcript_path: run.transcriptPath,
          capture_required: true, reply_budget_ms: 600_000,
        }));
        // Its capture before waiting has stored the tail, so it found the run in flight.
        await vi.waitFor(async () => expect(await readMessageCount(run.cwd, "estimate-wait")).toBe(before + 1),
          { timeout: 5_000, interval: 50 });
        run.resume.resolve();
        await run.incremental;
        expect((await replied).status).toBe(200);
        await precompact;
      } finally {
        run.resume.resolve();
        await run.incremental;
      }
      const records = estimates(log);
      expect(records).toEqual([expect.objectContaining({ decision: "wait", in_flight: true, deferred: null, outcome: "no_work" })]);
      // Taken before the wait: the residual's own estimate would leave less than one call's worth of the budget unspent.
      expect(Number(records[0]?.remaining_ms)).toBeGreaterThan(600_000 - 30_000);
    }, 15_000);
  });

  describe("when the reply budget runs out mid-summary", () => {
    const request = {} as IncomingMessage;
    const recordingLog = () => ({ ...noopDaemonLog, write: vi.fn<DaemonLog["write"]>() });
    const deferrals = (log: ReturnType<typeof recordingLog>) => log.write.mock.calls
      .filter(([, event]) => event === "precompact.deferred").map(([, , fields]) => fields);
    // The handler's timers and its clock are faked, so the budget it spends is the test's alone;
    // SQLite, setImmediate yields and promises stay real.
    const fakeHandlerTimers = () => vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    // A test that times out skips its finally; later tests must not inherit its fake clock.
    afterEach(() => {
      vi.useRealTimers();
      vi.unstubAllEnvs();
    });

    it("answers 202 during a model call after marking the session, then stores the summary", async () => {
      const cwd = mkdtempSync(join(tmpdir(), "lcm-budget-expired-call-"));
      dirs.push(cwd);
      const transcriptPath = writeBacklog(cwd, "expired-call");
      const entered = Promise.withResolvers<void>();
      const resume = Promise.withResolvers<void>();
      vi.mocked(createOpenAISummarizer).mockReturnValueOnce(async () => {
        entered.resolve();
        await resume.promise;
        return "summary finished after the reply";
      });
      const log = recordingLog();
      const { res, replied } = replyRecorder();
      fakeHandlerTimers();
      const compacting = createCompactHandler(makeConfig("openai"), paths, undefined, log)(request, res, JSON.stringify({
        session_id: "expired-call", cwd, transcript_path: transcriptPath, capture_required: true, reply_budget_ms: 600_000,
      }));
      try {
        await Promise.race([entered.promise, compacting.then(() => { throw new Error("handler ended before its model call"); })]);
        // Answered 3 s before the budget runs out, not at the budget itself.
        await vi.advanceTimersByTimeAsync(600_000 - 3_000 - 1);
        expect(res.end).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(1);
        expect(res.end).toHaveBeenCalledTimes(1);
        const reply = await replied;
        expect(reply.status).toBe(202);
        expect(reply.body).toMatchObject({
          captureOutcome: { status: "completed", messages: 20 },
          summaryOutcome: { status: "deferred", reason: "budget-expired" },
        });
        // The restore after this PreCompact runs while the summary is still being written.
        expect(justCompacted(cwd, "expired-call")).toBe(true);
        expect(await readSummaryCount(cwd, "expired-call")).toBe(0);
      } finally {
        resume.resolve();
        await compacting;
        vi.useRealTimers();
      }
      expect(res.end).toHaveBeenCalledTimes(1);
      expect(await readSummaryCount(cwd, "expired-call")).toBeGreaterThan(0);
      expect(log.write).toHaveBeenCalledWith("info", "precompact.deferred", expect.objectContaining({
        session_id: "expired-call", reason: "budget-expired", budget_ms: 600_000, elapsed_ms: 600_000 - 3_000,
      }));
      expect(log.write).toHaveBeenCalledWith("info", "compact.done", expect.objectContaining({ session_id: "expired-call" }));
      expect(log.write).not.toHaveBeenCalledWith("warn", "precompact.mark_failed", expect.anything());
      const observations = new EventsDb(eventsDbPath(cwd, paths));
      try {
        expect(observations.getHookObservationSummary("expired-call")).toEqual(expect.arrayContaining([
          expect.objectContaining({ operation: "summary", status: "completed", count: 1 }),
        ]));
      } finally {
        observations.close();
      }
    }, 15_000);

    it("answers 202 without waiting past the margin for a lease the run holds between two calls", async () => {
      vi.stubEnv("LCM_LEAF_CHUNK_TOKENS", "1000");
      const cwd = mkdtempSync(join(tmpdir(), "lcm-budget-expired-lease-"));
      dirs.push(cwd);
      const transcriptPath = writeBacklog(cwd, "expired-lease");
      let calls = 0;
      vi.mocked(createOpenAISummarizer).mockReturnValueOnce(async () => {
        calls += 1;
        return `leaf summary ${calls}`;
      });
      const holding = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      const publishSummary = SummaryStore.prototype.publishSummary;
      let published = 0;
      const publish = vi.spyOn(SummaryStore.prototype, "publishSummary").mockImplementation(
        async function (this: SummaryStore, ...args: Parameters<SummaryStore["publishSummary"]>) {
          const record = await publishSummary.apply(this, args);
          // After the first leaf the run keeps the lease, before its next model call yields it.
          published += 1;
          if (published === 1) {
            holding.resolve();
            await release.promise;
          }
          return record;
        });
      const log = recordingLog();
      const { res, replied } = replyRecorder();
      fakeHandlerTimers();
      const compacting = createCompactHandler(makeConfig("openai"), paths, undefined, log)(request, res, JSON.stringify({
        session_id: "expired-lease", cwd, transcript_path: transcriptPath, capture_required: true, reply_budget_ms: 600_000,
      }));
      try {
        await Promise.race([holding.promise, compacting.then(() => { throw new Error("handler ended before its first leaf"); })]);
        // The mark waits for the lease through the 3 s margin, and no longer.
        await vi.advanceTimersByTimeAsync(600_000 - 1);
        expect(res.end).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(1);
        expect(res.end).toHaveBeenCalledTimes(1);
        const reply = await replied;
        expect(reply.status).toBe(202);
        expect(reply.body).toMatchObject({ summaryOutcome: { status: "deferred", reason: "budget-expired" } });
        expect(log.write).toHaveBeenCalledWith("warn", "precompact.mark_failed", expect.objectContaining({
          session_id: "expired-lease", reason: "lease-timeout",
        }));
        expect(justCompacted(cwd, "expired-lease")).toBe(false);
      } finally {
        release.resolve();
        await compacting;
        publish.mockRestore();
        vi.useRealTimers();
        vi.unstubAllEnvs();
      }
      expect(res.end).toHaveBeenCalledTimes(1);
      expect(calls).toBeGreaterThan(1);
      // The mark queued behind the lease lands once the run yields it for its next call.
      expect(justCompacted(cwd, "expired-lease")).toBe(true);
      expect(log.write).toHaveBeenCalledWith("info", "compact.done", expect.objectContaining({ session_id: "expired-lease" }));
    }, 15_000);

    it("arms at the early Capture of a PreCompact that waited out an incremental run", async () => {
      vi.stubEnv("LCM_LEAF_CHUNK_TOKENS", "1000");
      const log = recordingLog();
      const run = await startIncrementalRun("expired-after-wait", log);
      const captureTranscript = SessionCapture.prototype.captureTranscript;
      const earlyCaptured = Promise.withResolvers<void>();
      const holding = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      let captures = 0;
      const capture = vi.spyOn(SessionCapture.prototype, "captureTranscript").mockImplementation(
        async function (this: SessionCapture, ...args: Parameters<SessionCapture["captureTranscript"]>) {
          captures += 1;
          const attempt = captures;
          // The second Capture, after the wait, holds the lease the mark needs.
          if (attempt === 2) {
            holding.resolve();
            await release.promise;
          }
          const captured = await captureTranscript.apply(this, args);
          if (attempt === 1) earlyCaptured.resolve();
          return captured;
        });
      const { res, replied } = replyRecorder();
      fakeHandlerTimers();
      const precompact = run.handler(request, res, JSON.stringify({
        session_id: "expired-after-wait", cwd: run.cwd, transcript_path: run.transcriptPath,
        capture_required: true, reply_budget_ms: 600_000,
      }));
      try {
        await earlyCaptured.promise;
        run.resume.resolve();
        await run.incremental;
        await holding.promise;
        await vi.advanceTimersByTimeAsync(600_000);
        expect(res.end).toHaveBeenCalledTimes(1);
        const reply = await replied;
        expect(reply.status).toBe(202);
        expect(reply.body).toMatchObject({
          captureOutcome: { status: "completed", messages: 1 },
          summaryOutcome: { status: "deferred", reason: "budget-expired" },
        });
      } finally {
        release.resolve();
        run.resume.resolve();
        await run.incremental;
        await precompact;
        capture.mockRestore();
        vi.useRealTimers();
        vi.unstubAllEnvs();
      }
      expect(res.end).toHaveBeenCalledTimes(1);
      // Back from its Capture past the budget, the main path logs no second deferral.
      expect(deferrals(log)).toEqual([expect.objectContaining({ reason: "budget-expired" })]);
    }, 15_000);

    // A PreCompact that waited out an incremental run, past its early Capture and arm: its second
    // Capture stores `rows` rows the transcript gained meanwhile, and its own summary then keeps
    // the lease after its first leaf until `finish`.
    async function precompactAfterIncrementalRun(sessionId: string, rows: number) {
      const log = recordingLog();
      const run = await startIncrementalRun(sessionId, log);
      const captureTranscript = SessionCapture.prototype.captureTranscript;
      const earlyCaptured = Promise.withResolvers<void>();
      let captures = 0;
      const capture = vi.spyOn(SessionCapture.prototype, "captureTranscript").mockImplementation(
        async function (this: SessionCapture, ...args: Parameters<SessionCapture["captureTranscript"]>) {
          captures += 1;
          const attempt = captures;
          if (attempt === 2) appendFileSync(run.transcriptPath, Array.from({ length: rows }, (_row, index) => JSON.stringify({
            message: { role: index % 2 ? "assistant" : "user", content: `row ${index} after the wait ${"content for compaction ".repeat(100)}` },
          }) + "\n").join(""));
          const captured = await captureTranscript.apply(this, args);
          if (attempt === 1) earlyCaptured.resolve();
          return captured;
        });
      const holding = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      const publishSummary = SummaryStore.prototype.publishSummary;
      let held = false;
      const publish = vi.spyOn(SummaryStore.prototype, "publishSummary").mockImplementation(
        async function (this: SummaryStore, ...args: Parameters<SummaryStore["publishSummary"]>) {
          const record = await publishSummary.apply(this, args);
          // Only the PreCompact's own summary publishes after its second Capture.
          if (captures === 2 && !held) {
            held = true;
            holding.resolve();
            await release.promise;
          }
          return record;
        });
      const { res, replied } = replyRecorder();
      fakeHandlerTimers();
      const precompact = run.handler(request, res, JSON.stringify({
        session_id: sessionId, cwd: run.cwd, transcript_path: run.transcriptPath,
        capture_required: true, reply_budget_ms: 600_000,
      }));
      await earlyCaptured.promise;
      run.resume.resolve();
      await run.incremental;
      const finish = async () => {
        release.resolve();
        await precompact;
        capture.mockRestore();
        publish.mockRestore();
      };
      return { cwd: run.cwd, log, res, replied, holding: holding.promise, finish };
    }

    it("re-arms at the second Capture, so the 202 reports what both Captures stored", async () => {
      vi.stubEnv("LCM_LEAF_CHUNK_TOKENS", "1000");
      const precompact = await precompactAfterIncrementalRun("expired-rearmed", 4);
      try {
        await precompact.holding;
        // The timer fires 3 s before the budget ends; the mark then waits out the margin for the lease.
        await vi.advanceTimersByTimeAsync(600_000 - 1);
        expect(precompact.res.end).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(1);
        const reply = await precompact.replied;
        expect(reply.status).toBe(202);
        expect(reply.body).toMatchObject({
          // The early Capture's tail row and the 4 rows the second Capture found.
          captureOutcome: { status: "completed", messages: 5 },
          summaryOutcome: { status: "deferred", reason: "budget-expired" },
        });
      } finally {
        await precompact.finish();
      }
      expect(precompact.res.end).toHaveBeenCalledTimes(1);
      expect(deferrals(precompact.log)).toEqual([expect.objectContaining({
        session_id: "expired-rearmed", reason: "budget-expired", budget_ms: 600_000, elapsed_ms: 600_000,
      })]);
    }, 15_000);

    it("leaves the session unmarked when the timer fires after an over-budget 202", async () => {
      vi.stubEnv("LCM_LEAF_CHUNK_TOKENS", "1000");
      // The early Capture's estimate fits and arms the timer; with the rows found after the wait it does
      // not. Summarizing those rows (about 24 leaves) after the release makes this test a slow one.
      const precompact = await precompactAfterIncrementalRun("over-budget-after-arm", 40);
      try {
        const reply = await precompact.replied;
        expect(reply.status).toBe(202);
        expect(reply.body).toMatchObject({ summaryOutcome: { status: "deferred", reason: "over-budget" } });
        await precompact.holding;
        // Past the timer's instant and the over-budget mark's 30 s, while the summary still runs.
        await vi.advanceTimersByTimeAsync(600_000);
      } finally {
        await precompact.finish();
      }
      expect(precompact.res.end).toHaveBeenCalledTimes(1);
      expect(deferrals(precompact.log)).toEqual([expect.objectContaining({
        session_id: "over-budget-after-arm", reason: "over-budget", estimated_calls: expect.any(Number),
      })]);
      expect(precompact.log.write).not.toHaveBeenCalledWith("warn", "precompact.mark_failed", expect.anything());
      // Read on the handler's clock, still faked: a restore this late is an ordinary session start.
      expect(justCompacted(precompact.cwd, "over-budget-after-arm")).toBe(false);
    }, 30_000);

    it("does not mark the session again when its summary ends after a budget-expired 202", async () => {
      const cwd = mkdtempSync(join(tmpdir(), "lcm-budget-expired-once-"));
      dirs.push(cwd);
      const transcriptPath = writeBacklog(cwd, "expired-once");
      const entered = Promise.withResolvers<void>();
      const resume = Promise.withResolvers<void>();
      vi.mocked(createOpenAISummarizer).mockReturnValueOnce(async () => {
        entered.resolve();
        await resume.promise;
        return "summary finished long after the reply";
      });
      const { res, replied } = replyRecorder();
      fakeHandlerTimers();
      const compacting = createCompactHandler(makeConfig("openai"), paths)(request, res, JSON.stringify({
        session_id: "expired-once", cwd, transcript_path: transcriptPath, capture_required: true, reply_budget_ms: 600_000,
      }));
      try {
        await Promise.race([entered.promise, compacting.then(() => { throw new Error("handler ended before its model call"); })]);
        await vi.advanceTimersByTimeAsync(600_000 - 3_000);
        expect((await replied).status).toBe(202);
        expect(justCompacted(cwd, "expired-once")).toBe(true);
        // The summary outlives the timer's mark, so any mark left after it ends is the run's own.
        await vi.advanceTimersByTimeAsync(60_000);
        expect(justCompacted(cwd, "expired-once")).toBe(false);
      } finally {
        resume.resolve();
        await compacting;
      }
      expect(await readSummaryCount(cwd, "expired-once")).toBeGreaterThan(0);
      // Read on the handler's clock, still faked: a restore this late is an ordinary session start.
      expect(justCompacted(cwd, "expired-once")).toBe(false);
    }, 15_000);

    it("counts the budget from the request's start, not from the end of Capture", async () => {
      const cwd = mkdtempSync(join(tmpdir(), "lcm-budget-from-start-"));
      dirs.push(cwd);
      const transcriptPath = writeBacklog(cwd, "from-start");
      const entered = Promise.withResolvers<void>();
      const resume = Promise.withResolvers<void>();
      vi.mocked(createOpenAISummarizer).mockReturnValueOnce(async () => {
        entered.resolve();
        await resume.promise;
        return "summary of a slowly captured backlog";
      });
      const captureTranscript = SessionCapture.prototype.captureTranscript;
      const capture = vi.spyOn(SessionCapture.prototype, "captureTranscript").mockImplementation(
        async function (this: SessionCapture, ...args: Parameters<SessionCapture["captureTranscript"]>) {
          // A long transcript: Capture spends 20 s of the budget before the timer is armed.
          vi.setSystemTime(Date.now() + 20_000);
          return captureTranscript.apply(this, args);
        });
      const log = recordingLog();
      const { res, replied } = replyRecorder();
      fakeHandlerTimers();
      const compacting = createCompactHandler(makeConfig("openai"), paths, undefined, log)(request, res, JSON.stringify({
        session_id: "from-start", cwd, transcript_path: transcriptPath, capture_required: true, reply_budget_ms: 600_000,
      }));
      try {
        await Promise.race([entered.promise, compacting.then(() => { throw new Error("handler ended before its model call"); })]);
        await vi.advanceTimersByTimeAsync(600_000 - 3_000 - 20_000 - 1);
        expect(res.end).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(1);
        expect(res.end).toHaveBeenCalledTimes(1);
        expect((await replied).status).toBe(202);
      } finally {
        resume.resolve();
        await compacting;
        capture.mockRestore();
      }
      expect(deferrals(log)).toEqual([expect.objectContaining({
        session_id: "from-start", reason: "budget-expired", elapsed_ms: 600_000 - 3_000,
      })]);
    }, 15_000);

    it("clears the timer once an in-budget summary has answered 200", async () => {
      const cwd = mkdtempSync(join(tmpdir(), "lcm-budget-in-time-"));
      dirs.push(cwd);
      const transcriptPath = writeBacklog(cwd, "in-time");
      vi.mocked(createOpenAISummarizer).mockReturnValueOnce(async () => "summary within the budget");
      const log = recordingLog();
      const { res, replied } = replyRecorder();
      fakeHandlerTimers();
      try {
        await createCompactHandler(makeConfig("openai"), paths, undefined, log)(request, res, JSON.stringify({
          session_id: "in-time", cwd, transcript_path: transcriptPath, capture_required: true, reply_budget_ms: 600_000,
        }));
        expect((await replied).status).toBe(200);
        expect(vi.getTimerCount()).toBe(0);
        await vi.advanceTimersByTimeAsync(600_000);
      } finally {
        vi.useRealTimers();
      }
      expect(res.end).toHaveBeenCalledTimes(1);
      expect(log.write).not.toHaveBeenCalledWith("info", "precompact.deferred", expect.anything());
    });

    it("leaves a request without reply_budget_ms waiting for its summary", async () => {
      const cwd = mkdtempSync(join(tmpdir(), "lcm-budget-none-"));
      dirs.push(cwd);
      const transcriptPath = writeBacklog(cwd, "no-budget");
      const entered = Promise.withResolvers<void>();
      const resume = Promise.withResolvers<void>();
      vi.mocked(createOpenAISummarizer).mockReturnValueOnce(async () => {
        entered.resolve();
        await resume.promise;
        return "summary without a budget";
      });
      const { res, replied } = replyRecorder();
      fakeHandlerTimers();
      const compacting = createCompactHandler(makeConfig("openai"), paths)(request, res, JSON.stringify({
        session_id: "no-budget", cwd, transcript_path: transcriptPath, capture_required: true,
      }));
      try {
        await Promise.race([entered.promise, compacting.then(() => { throw new Error("handler ended before its model call"); })]);
        await vi.advanceTimersByTimeAsync(30 * 60_000);
        expect(res.end).not.toHaveBeenCalled();
      } finally {
        resume.resolve();
        await compacting;
        vi.useRealTimers();
      }
      const reply = await replied;
      expect(reply.status).toBe(200);
      expect(reply.body.summaryOutcome).toMatchObject({ status: "completed" });
    }, 15_000);
  });

  it("backs the live leaf trigger off a session whose unforced run failed", async () => {
    vi.stubEnv("LCM_LEAF_CHUNK_TOKENS", "1000");
    try {
      const cwd = mkdtempSync(join(tmpdir(), "lcm-live-failing-"));
      dirs.push(cwd);
      const failing = async () => { throw new Error("summarizer unavailable"); };
      const config = makeConfig("openai");
      config.compaction.liveLeafTrigger = true;
      for (const [sessionId, force] of [["live-failing", false], ["forced-failing", true]] as const) {
        const transcriptPath = writeBacklog(cwd, sessionId);
        vi.mocked(createOpenAISummarizer).mockReturnValueOnce(failing);
        const { res, replied } = replyRecorder();
        await createCompactHandler(config, paths)({} as any, res, JSON.stringify({ session_id: sessionId, cwd, transcript_path: transcriptPath, force }));
        expect((await replied).status).toBe(500);
      }
      // A failed forced run is not the trigger's, and does not hold the trigger back.
      expect(liveCompactionAllowed(cwd, "forced-failing")).toBe(true);
      expect(liveCompactionAllowed(cwd, "live-failing")).toBe(false);

      const transcriptPath = join(cwd, "live-failing.jsonl");
      const ingest = async () => {
        appendFileSync(transcriptPath, Array.from({ length: 10 }, (_, index) => JSON.stringify({
          message: { role: index % 2 ? "assistant" : "user", content: `more ${index} ${"content for compaction ".repeat(100)}` },
        })).join("\n") + "\n");
        const requestCompaction = vi.fn();
        await createIngestHandler(config, paths, undefined, undefined, requestCompaction)({} as any, mockRes().res, JSON.stringify({
          session_id: "live-failing", cwd, transcript_path: transcriptPath,
        }));
        return requestCompaction.mock.calls.length;
      };
      expect(await ingest()).toBe(0);
      expect(liveCompactionAllowed(cwd, "live-failing", Date.now() + LIVE_COMPACTION_RETRY_MS)).toBe(true);
      expect(await ingest()).toBe(1);
    } finally {
      vi.unstubAllEnvs();
    }
  }, 15_000);

  it("leaves the live leaf trigger on for a session whose unforced run stopped on a changed source", async () => {
    vi.stubEnv("LCM_LEAF_CHUNK_TOKENS", "1000");
    try {
      const cwd = mkdtempSync(join(tmpdir(), "lcm-live-changed-"));
      dirs.push(cwd);
      const transcriptPath = writeBacklog(cwd, "live-changed");
      const entered = Promise.withResolvers<void>();
      const resume = Promise.withResolvers<void>();
      vi.mocked(createOpenAISummarizer).mockReturnValueOnce(async () => {
        entered.resolve();
        await resume.promise;
        return "summary";
      });
      const config = makeConfig("openai");
      config.compaction.liveLeafTrigger = true;
      const events: string[] = [];
      const log = { ...noopDaemonLog, write: (_level: string, event: string) => { events.push(event); } };
      const { res, replied } = replyRecorder();
      const compacting = createCompactHandler(config, paths, undefined, log)({} as any, res, JSON.stringify({
        session_id: "live-changed", cwd, transcript_path: transcriptPath, force: false,
      }));
      try {
        await entered.promise;
        // A writer that skips the session guard clears the conversation while the model runs.
        await withProjectMutation(projectId(cwd), async () => {
          const db = new DatabaseSync(projectDbPath(cwd, paths));
          try {
            const { conversation_id } = db.prepare("SELECT conversation_id FROM conversations WHERE session_id = 'live-changed'").get() as { conversation_id: number };
            db.exec("BEGIN IMMEDIATE");
            clearConversationForRebuild(db, conversation_id, "live-changed");
            db.exec("COMMIT");
          } finally { db.close(); }
        });
      } finally {
        resume.resolve();
        await compacting;
      }
      const reply = await replied;
      expect(reply.status).toBe(200);
      expect(reply.body).toMatchObject({ replayOutcome: "skipped", reason: "source-changed" });
      expect(events).toContain("compact.source_changed");
      expect(events).not.toContain("compact.failed");
      // A changed source is no failing summarizer: the next ingest may trigger the session again.
      expect(liveCompactionAllowed(cwd, "live-changed")).toBe(true);
    } finally {
      vi.unstubAllEnvs();
    }
  }, 15_000);

  it("logs each summarizer call's timing", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "lcm-call-timing-"));
    dirs.push(cwd);
    const transcriptPath = writeBacklog(cwd, "call-timing");
    vi.mocked(createOpenAISummarizer).mockReturnValueOnce(async (_text, _aggressive, ctx) => {
      ctx?.onCallTiming?.({ provider: "claude-process", model: "haiku", outcome: "ok", wallMs: 9100, durationMs: 8800,
        durationApiMs: 4900, inputTokens: 21000, outputTokens: 900, thinkingTokens: 0 });
      return "summary with a timed call";
    });
    const log = { write: vi.fn() };
    const { res, replied } = replyRecorder();
    await createCompactHandler(makeConfig("openai"), paths, undefined, log as any)({} as any, res, JSON.stringify({
      session_id: "call-timing", cwd, transcript_path: transcriptPath,
    }));
    expect((await replied).status).toBe(200);
    expect(log.write).toHaveBeenCalledWith("info", "summarizer.call", expect.objectContaining({
      session_id: "call-timing", outcome: "ok", wall_ms: 9100, duration_ms: 8800, duration_api_ms: 4900,
      input_tokens: 21000, output_tokens: 900, thinking_tokens: 0,
    }));
  });
});
