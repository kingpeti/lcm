import { DatabaseSync } from "node:sqlite";
import { afterEach, expect, it } from "vitest";
import { CompactionEngine, type CompactionSummarizeFn } from "../src/compaction.js";
import { runLcmMigrations } from "../src/db/migration.js";
import { ConversationStore } from "../src/store/conversation-store.js";
import { SummaryStore } from "../src/store/summary-store.js";

const dbs: DatabaseSync[] = [];
afterEach(() => { for (const db of dbs.splice(0)) db.close(); });

const LEAF_CHUNK_TOKENS = 500;

/** Deterministic, so a failing backlog can be rebuilt from its seed. */
function seededRandom(seed: number): () => number {
  let state = seed;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let mixed = Math.imul(state ^ (state >>> 15), 1 | state);
    mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed;
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 4_294_967_296;
  };
}

/** Raw messages of random sizes, some ranges already summarized, and a random fresh tail. */
async function randomBacklog(seed: number) {
  const random = seededRandom(seed);
  const between = (low: number, high: number) => low + Math.floor(random() * (high - low + 1));
  const db = new DatabaseSync(":memory:");
  dbs.push(db);
  runLcmMigrations(db);
  const conversations = new ConversationStore(db);
  const summaries = new SummaryStore(db);
  const { conversationId } = await conversations.getOrCreateConversation(`plan-${seed}`);
  const count = between(1, 60);
  const messages = await conversations.createMessagesBulk(Array.from({ length: count }, (_, seq) => ({
    conversationId, seq, role: seq % 2 ? "assistant" as const : "user" as const,
    content: `message ${seq}`, tokenCount: between(20, LEAF_CHUNK_TOKENS * 1.6),
    eventAt: new Date("2026-01-01T00:00:00Z"),
  })));
  await summaries.appendContextMessages(conversationId, messages.map((message) => message.messageId));
  // Summaries between raw runs end a chunk; replace from the end so earlier ordinals stay put.
  let end = count - 1;
  for (let ranges = between(0, 3); ranges > 0 && end > 1; ranges -= 1) {
    const endOrdinal = between(1, end);
    const startOrdinal = between(0, endOrdinal);
    const summaryId = `seed-${seed}-range-${ranges}`;
    await summaries.insertSummary({ summaryId, conversationId, kind: "leaf", depth: 0, content: "earlier summary", tokenCount: 5 });
    await summaries.replaceContextRangeWithSummary({ conversationId, startOrdinal, endOrdinal, summaryId });
    end = startOrdinal - 1;
  }
  const engine = new CompactionEngine(conversations, summaries, {
    contextThreshold: 0.75, freshTailCount: between(0, 8), leafMinFanout: 3, condensedMinFanout: 2,
    leafChunkTokens: LEAF_CHUNK_TOKENS, condensedTargetTokens: 100,
  });
  return { engine, conversationId };
}

it.each(Array.from({ length: 40 }, (_, index) => index + 1))(
  "plans as many leaf chunks as a forced compact() makes leaf passes (seed %i)",
  async (seed) => {
    const { engine, conversationId } = await randomBacklog(seed);
    const { leafChunks } = await engine.evaluateLeafTrigger(conversationId);
    let leafCalls = 0;
    const summarize: CompactionSummarizeFn = async (_text, _aggressive, options) => {
      if (!options?.isCondensed) leafCalls += 1;
      return options?.isCondensed ? "condensed" : "leaf";
    };
    const result = await engine.compact({ conversationId, tokenBudget: 200_000, summarize, force: true });
    expect(result.leafPasses).toBe(leafChunks);
    expect(leafCalls).toBe(leafChunks);
  },
);

it("starts a chunk at a message that would overflow the one being filled", async () => {
  const db = new DatabaseSync(":memory:");
  dbs.push(db);
  runLcmMigrations(db);
  const conversations = new ConversationStore(db);
  const summaries = new SummaryStore(db);
  const { conversationId } = await conversations.getOrCreateConversation("plan-overflow");
  // 300 + 300 overflows 500: three chunks of one message each, then 100 + 400 fills a fourth.
  const messages = await conversations.createMessagesBulk([300, 300, 600, 100, 400].map((tokenCount, seq) => ({
    conversationId, seq, role: "user" as const, content: `message ${seq}`, tokenCount,
    eventAt: new Date("2026-01-01T00:00:00Z"),
  })));
  await summaries.appendContextMessages(conversationId, messages.map((message) => message.messageId));
  const engine = new CompactionEngine(conversations, summaries, {
    contextThreshold: 0.75, freshTailCount: 0, leafMinFanout: 3, condensedMinFanout: 2,
    leafChunkTokens: LEAF_CHUNK_TOKENS, condensedTargetTokens: 100,
  });
  expect(await engine.evaluateLeafTrigger(conversationId)).toMatchObject({ rawTokensOutsideTail: 1_700, leafChunks: 4 });
});

it("counts the condensed passes a forced compact() makes", async () => {
  const db = new DatabaseSync(":memory:");
  dbs.push(db);
  runLcmMigrations(db);
  const conversations = new ConversationStore(db);
  const summaries = new SummaryStore(db);
  const { conversationId } = await conversations.getOrCreateConversation("plan-condensed");
  // Each 400-token message is its own leaf chunk, and six leaf summaries pass the 100-token condensed minimum.
  const messages = await conversations.createMessagesBulk([...Array(6).keys()].map((seq) => ({
    conversationId, seq, role: "user" as const, content: `message ${seq} ${"detail ".repeat(230)}`, tokenCount: 400,
    eventAt: new Date("2026-01-01T00:00:00Z"),
  })));
  await summaries.appendContextMessages(conversationId, messages.map((message) => message.messageId));
  const engine = new CompactionEngine(conversations, summaries, {
    contextThreshold: 0.75, freshTailCount: 0, leafMinFanout: 3, condensedMinFanout: 2,
    leafChunkTokens: LEAF_CHUNK_TOKENS, condensedTargetTokens: 100,
  });
  let condensedCalls = 0;
  const summarize: CompactionSummarizeFn = async (_text, _aggressive, options) => {
    if (!options?.isCondensed) return [...Array(30).keys()].map((index) => `point ${index}`).join(", ");
    condensedCalls += 1;
    return "condensed";
  };
  const result = await engine.compact({ conversationId, tokenBudget: 200_000, summarize, force: true });
  expect(condensedCalls).toBeGreaterThan(0);
  expect(result.condensedPasses).toBe(condensedCalls);
});
