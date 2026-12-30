import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SessionCapture } from "../src/capture.js";
import { runLcmMigrations } from "../src/db/migration.js";
import { backfillSessionEventTimes } from "../src/event-time-backfill.js";
import { ScrubEngine } from "../src/scrub.js";

/**
 * A crash can keep a transcript's length but not its last writes: the file then holds NUL
 * bytes where capture had already read messages, and Claude Code appends after them.
 */

let dir: string;
let db: DatabaseSync;
let path: string;
afterEach(() => {
  db?.close();
  if (dir) rmSync(dir, { recursive: true, force: true });
  vi.restoreAllMocks();
});

const line = (content: string, timestamp?: string) => JSON.stringify({ timestamp, message: { role: "user", content } }) + "\n";
const lines = (...contents: string[]) => contents.map((content) => line(content)).join("");

function fixture() {
  dir = mkdtempSync(join(tmpdir(), "lcm-claude-damage-"));
  db = new DatabaseSync(join(dir, "db.sqlite"));
  runLcmMigrations(db);
  path = join(dir, "session.jsonl");
  const input = { sessionId: "session", cwd: dir, transcriptPath: path };
  // Nothing here is secret, and the gitleaks rules would take most of each test's time.
  vi.spyOn(ScrubEngine.prototype, "scrubWithCounts").mockImplementation((text) => ({ text, gitleaks: 0, builtIn: 0, global: 0, project: 0 }));
  const capture = new SessionCapture(db, "proj", new ScrubEngine([], []));
  const captured = async () => (await capture.captureTranscript(input))?.records.map((record) => record.content);
  return { input, capture, captured };
}

/** Stores one..six, with compaction's own event row after them when `compacted`. */
async function storedSession(compacted = true) {
  const session = fixture();
  writeFileSync(path, lines("one", "two", "three", "four", "five", "six"));
  const first = await session.capture.captureTranscript(session.input);
  if (compacted) {
    const store = session.capture.conversationStore;
    const event = await store.createMessage({ conversationId: first!.conversationId, seq: 6, role: "system", content: "compacted", tokenCount: 1 });
    await store.createMessageParts(event.messageId, [{ sessionId: "session", partType: "compaction", ordinal: 0 }]);
  }
  return session;
}

/** Blanks the file from the byte at `from` to its end, then `beyond` more bytes capture never read. */
function blankFrom(from: number, beyond = 40) {
  const bytes = readFileSync(path);
  writeFileSync(path, Buffer.concat([bytes.subarray(0, from), Buffer.alloc(bytes.length - from + beyond)]));
}
const offsetOf = (content: string) => readFileSync(path).indexOf(line(content));
const storedContents = () => (db.prepare("SELECT content FROM messages WHERE content <> 'compacted' ORDER BY seq").all() as Array<{ content: string }>)
  .map((row) => row.content);
const marks = () => (db.prepare("SELECT COUNT(*) AS n FROM message_parts WHERE part_type = 'snapshot'").get() as { n: number }).n;

describe("a transcript blanked where capture had read it", () => {
  it.each([["compacted", true], ["never compacted", false]])("keeps the lost rows of a %s session and appends what follows", async (_label, compacted) => {
    const { input, capture, captured } = await storedSession(compacted);
    blankFrom(offsetOf("five"));
    appendFileSync(path, `\n${lines("seven", "eight")}`);

    const result = await capture.captureTranscript(input);
    expect(result?.records.map((record) => record.content)).toEqual(["seven", "eight"]);
    expect(result?.lostMessages).toBe(2);
    expect(storedContents()).toEqual(["one", "two", "three", "four", "five", "six", "seven", "eight"]);
    // The lost rows stay in the model's context; only the comparison with the transcript leaves them out.
    expect(db.prepare("SELECT COUNT(*) AS n FROM context_items").get()).toEqual({ n: 8 });
    expect(await capture.conversationStore.getSessionMessageCount("session")).toBe(6);

    const again = await capture.captureTranscript(input);
    expect(again?.records).toEqual([]);
    expect(again?.lostMessages).toBeUndefined();
    appendFileSync(path, line("nine"));
    expect(await captured()).toEqual(["nine"]);
    expect(marks()).toBe(2);
  });

  it("stays aligned when the whole transcript is read again, with or without the NUL line", async () => {
    const { captured } = await storedSession();
    blankFrom(offsetOf("five"));
    appendFileSync(path, `\n${lines("seven")}`);
    expect(await captured()).toEqual(["seven"]);

    db.exec("UPDATE codex_ingest_cursors SET prefix_fingerprint = NULL");
    appendFileSync(path, line("eight"));
    expect(await captured()).toEqual(["eight"]);
    writeFileSync(path, lines("one", "two", "three", "four", "seven", "eight", "nine"));
    expect(await captured()).toEqual(["nine"]);
    expect(storedContents()).toEqual(["one", "two", "three", "four", "five", "six", "seven", "eight", "nine"]);
  });

  it("recovers when the cursor can no longer be resumed for another reason too", async () => {
    const { captured } = await storedSession();
    db.exec("UPDATE codex_ingest_cursors SET prefix_fingerprint = NULL");
    blankFrom(offsetOf("six"));
    appendFileSync(path, `\n${lines("seven")}`);
    expect(await captured()).toEqual(["seven"]);
    expect(marks()).toBe(1);
  });

  it("stores a message that repeats a lost one", async () => {
    const { captured } = await storedSession();
    blankFrom(offsetOf("five"));
    appendFileSync(path, `\n${lines("five", "seven")}`);
    expect(await captured()).toEqual(["five", "seven"]);
    expect(storedContents()).toEqual(["one", "two", "three", "four", "five", "six", "five", "seven"]);
  });

  it("counts a record cut by the damage as lost", async () => {
    const { captured } = await storedSession();
    blankFrom(offsetOf("five") + 9);
    appendFileSync(path, `\n${lines("seven")}`);
    expect(await captured()).toEqual(["seven"]);
    expect(storedContents()).toEqual(["one", "two", "three", "four", "five", "six", "seven"]);
    expect(marks()).toBe(2);
  });

  it("keeps the model of a lost tool call", async () => {
    const { capture, input, captured } = fixture();
    const call = (id: string) => JSON.stringify({ message: { role: "assistant", model: "the-model", content: [{ type: "tool_use", id, name: "Bash", input: { command: id } }] } }) + "\n";
    writeFileSync(path, line("one") + call("lost-call"));
    await capture.captureTranscript(input);
    blankFrom(offsetOf("one") + line("one").length);
    appendFileSync(path, `\n${call("new-call")}`);
    expect(await captured()).toHaveLength(1);
    const indexed = () => db.prepare("SELECT tool_use_id AS id FROM claude_tool_use_models ORDER BY id").all();
    expect(indexed()).toEqual([{ id: "lost-call" }, { id: "new-call" }]);

    // A later full read finds the call no more than the recovery did.
    db.exec("UPDATE codex_ingest_cursors SET prefix_fingerprint = NULL");
    appendFileSync(path, call("next-call"));
    expect(await captured()).toHaveLength(1);
    expect(indexed()).toEqual([{ id: "lost-call" }, { id: "new-call" }, { id: "next-call" }]);
  });

  it("recovers when the line after the damage is complete but has no newline yet", async () => {
    const { captured } = await storedSession();
    blankFrom(offsetOf("five"));
    const last = line("seven").trimEnd();
    appendFileSync(path, `\n${last.slice(0, -5)}`);
    await expect(captured()).rejects.toThrow("NUL bytes where lcm had already read messages");
    expect(marks()).toBe(0);
    appendFileSync(path, last.slice(-5));
    expect(await captured()).toEqual(["seven"]);
    appendFileSync(path, `\n${line("eight")}`);
    expect(await captured()).toEqual(["eight"]);
    expect(storedContents()).toEqual(["one", "two", "three", "four", "five", "six", "seven", "eight"]);
  });

  it("needs no recovery when the damage hides nothing stored", async () => {
    const { input, capture } = await storedSession();
    appendFileSync(path, Buffer.alloc(64));
    appendFileSync(path, `\n${lines("seven")}`);
    const result = await capture.captureTranscript(input);
    expect(result?.records.map((record) => record.content)).toEqual(["seven"]);
    expect(result?.lostMessages).toBeUndefined();
    expect(marks()).toBe(0);
  });

  // Without a newline the first record after the crash shares the NULs' line and does not parse.
  it.each([["without", "", ["eight"]], ["with", "\n", ["seven", "eight"]]])("waits for a line after damage that ends the file %s a newline", async (_label, ending, appended) => {
    const { captured } = await storedSession();
    blankFrom(offsetOf("five"));
    appendFileSync(path, ending);
    await expect(captured()).rejects.toThrow("NUL bytes where lcm had already read messages");
    expect(marks()).toBe(0);
    appendFileSync(path, lines("seven", "eight"));
    expect(await captured()).toEqual(appended);
    expect(storedContents()).toEqual(["one", "two", "three", "four", "five", "six", ...appended]);
  });

  it("compares only the appended rows on the next capture, then resumes", async () => {
    const { capture, captured } = await storedSession();
    blankFrom(offsetOf("five"));
    appendFileSync(path, `\n${lines("seven", "eight", "nine")}`);
    expect(await captured()).toEqual(["seven", "eight", "nine"]);
    const rows = vi.spyOn(capture.conversationStore, "getSessionMessages");
    appendFileSync(path, line("ten"));
    expect(await captured()).toEqual(["ten"]);
    expect(rows).toHaveBeenCalledExactlyOnceWith("session", 4);
  });

  it("marks nothing when another capture recovered the session first", async () => {
    const { input, capture, captured } = await storedSession();
    blankFrom(offsetOf("five"));
    // As many new messages as lost ones: only the rows' identity tells the two captures apart.
    appendFileSync(path, `\n${lines("seven", "eight")}`);
    const write = capture.write.bind(capture);
    vi.spyOn(capture, "write").mockImplementationOnce(async (stale) => {
      await new SessionCapture(db, "proj", new ScrubEngine([], [])).captureTranscript(input);
      return write(stale);
    });
    await expect(captured()).rejects.toThrow("changed during recovery");
    expect(marks()).toBe(2);
    expect(storedContents()).toEqual(["one", "two", "three", "four", "five", "six", "seven", "eight"]);
  });

  it("still fills the times of the messages after the damage", async () => {
    const { input, captured } = await storedSession();
    blankFrom(offsetOf("five"));
    appendFileSync(path, "\n" + JSON.stringify({ timestamp: "2026-01-01T00:00:00.000Z", message: { role: "user", content: "seven" } }) + "\n");
    await captured();
    db.exec("UPDATE messages SET event_at = NULL, event_time_source = NULL");
    expect((await backfillSessionEventTimes(db, input, new ScrubEngine([], []))).updated).toBe(1);
    expect(db.prepare("SELECT content FROM messages WHERE event_at IS NOT NULL").all()).toEqual([{ content: "seven" }]);
  });

  it("leaves neither marks nor rows behind when the write fails", async () => {
    const { capture, captured } = await storedSession();
    blankFrom(offsetOf("five"));
    appendFileSync(path, `\n${lines("seven")}`);
    vi.spyOn(capture.summaryStore, "appendContextMessages").mockRejectedValueOnce(new Error("disk full"));
    await expect(captured()).rejects.toThrow("disk full");
    expect(marks()).toBe(0);
    expect(storedContents()).toHaveLength(6);
    expect(await captured()).toEqual(["seven"]);
  });
});

describe("a transcript that is still refused", () => {
  it("is another copy of the session's transcript, where the cursor's offset means nothing", async () => {
    const { input, capture, captured } = await storedSession();
    const intact = path;
    const copies = join(dir, "copy");
    mkdirSync(copies);
    path = join(copies, "session.jsonl");
    writeFileSync(path, readFileSync(intact));
    blankFrom(offsetOf("five"));
    appendFileSync(path, `\n${lines("stray")}`);
    await expect(capture.captureTranscript({ ...input, transcriptPath: path })).rejects.toThrow("stored history");
    expect(marks()).toBe(0);
    appendFileSync(intact, line("seven"));
    expect(await captured()).toEqual(["seven"]);
  });

  it("still holds stored messages after the damage, because its bytes moved", async () => {
    const { capture, input, captured } = fixture();
    const minute = (value: number) => `2026-01-01T00:0${value}:00.000Z`;
    const stored = ["one", "two", "three", "four", "five"].map((content, index) => line(content, minute(index)));
    writeFileSync(path, stored.join(""));
    await capture.captureTranscript(input);
    // A line that grew pushes "four" and "five" past the byte capture stopped at; the damage ends before them.
    const grown = Buffer.from(JSON.stringify({ padding: "x".repeat(stored[3].length + stored[4].length) }) + "\n" + stored.join(""));
    const readTo = Buffer.byteLength(stored.join(""));
    const intactFrom = grown.indexOf(stored[3]);
    expect(readTo).toBeLessThanOrEqual(intactFrom);
    grown.fill(0, grown.indexOf(stored[2]), intactFrom - 1);
    writeFileSync(path, Buffer.concat([grown, Buffer.from(line("six", minute(9)))]));
    await expect(captured()).rejects.toThrow("prefix differs from stored history");
    expect(marks()).toBe(0);
    expect(storedContents()).toEqual(["one", "two", "three", "four", "five"]);
  });

  it("was cut short and regrown without NUL bytes", async () => {
    const { captured } = await storedSession();
    writeFileSync(path, lines("one", "two", "three", "four", "seven", "eight", "nine"));
    await expect(captured()).rejects.toThrow("prefix differs from stored history");
    await expect(captured()).rejects.toThrow("--rebuild");
    expect(marks()).toBe(0);
  });

  it("also changed before the damage, and the error does not send the user to a rebuild", async () => {
    const { captured } = await storedSession();
    blankFrom(offsetOf("five"));
    writeFileSync(path, readFileSync(path).toString("latin1").replace("two", "TWO") + `\n${lines("seven")}`, "latin1");
    const refusal = await captured().then(() => "", (error: Error) => error.message);
    expect(refusal).toContain("prefix differs from stored history");
    expect(refusal).toContain("NUL bytes where lcm had already read messages");
    expect(refusal).not.toContain("--rebuild");
    expect(refusal).toContain("no later than the lost messages");
    expect(storedContents()).toHaveLength(6);
    expect(marks()).toBe(0);
  });
});

it("a rebuild leaves a damaged session alone before capture has recovered it", async () => {
  const { input, capture } = await storedSession();
  // Every stored message occurs in what is left of the transcript, so only the damage tells.
  db.exec("UPDATE messages SET content = 'one' WHERE content IN ('five', 'six')");
  blankFrom(offsetOf("five"));
  const { plan } = await capture.rebuildTranscript({ ...input, client: "claude" });
  expect(plan).toMatchObject({ kind: "ambiguous", reason: expect.stringContaining("blanked") });
  expect(storedContents()).toHaveLength(6);
});

it.each([
  // The last byte capture read survives in both: a hole ends before it, or the record's newline was not written yet.
  ["a hole before the last record", lines("one", "same", "same", "four"), (bytes: Buffer) => {
    const second = bytes.lastIndexOf(line("same"));
    return bytes.fill(0, second, second + line("same").length - 1);
  }],
  ["NULs straight after the last record", lines("one", "same", "same").trimEnd(), (bytes: Buffer) => Buffer.concat([bytes, Buffer.alloc(40), Buffer.from("\n")])],
])("a rebuild leaves alone a session that lost a message to %s", async (_label, original, damage) => {
  const { input, capture } = fixture();
  writeFileSync(path, original);
  await capture.captureTranscript({ ...input, source: "import" });
  const before = storedContents();
  writeFileSync(path, damage(readFileSync(path)));
  appendFileSync(path, line("later"));
  const { plan } = await capture.rebuildTranscript({ ...input, client: "claude" });
  expect(plan).toMatchObject({ kind: "ambiguous", reason: expect.stringContaining("blanked") });
  expect(storedContents()).toEqual(before);
});

it("a rebuild still repairs a session when the crash blanked only a record without a message", async () => {
  const { input, capture } = await storedSession();
  const system = JSON.stringify({ type: "system", subtype: "turn_duration" }) + "\n";
  appendFileSync(path, system);
  await capture.captureTranscript(input);
  blankFrom(readFileSync(path).length - system.length);
  // A gap an earlier lcm left: the transcript holds every stored message.
  db.exec("DELETE FROM context_items WHERE message_id = (SELECT message_id FROM messages WHERE content = 'two')");
  db.exec("DELETE FROM messages WHERE content = 'two'");
  expect((await capture.rebuildTranscript({ ...input, client: "claude" })).plan.kind).toBe("repairable");
  expect(storedContents()).toEqual(["one", "two", "three", "four", "five", "six"]);
});

describe("a rebuild of a recovered session", () => {
  async function recovered() {
    const session = await storedSession();
    blankFrom(offsetOf("five"));
    appendFileSync(path, `\n${lines("seven")}`);
    await session.captured();
    return session;
  }

  it("finds it aligned", async () => {
    const { input, capture } = await recovered();
    expect((await capture.rebuildTranscript({ ...input, client: "claude" })).plan.kind).toBe("aligned");
  });

  it("never deletes the rows the transcript lost", async () => {
    const { input, capture } = await recovered();
    // A gap the rebuild could otherwise repair: every row it compares is in the transcript.
    db.exec("DELETE FROM context_items WHERE message_id = (SELECT message_id FROM messages WHERE content = 'two')");
    db.exec("DELETE FROM messages WHERE content = 'two'");
    const { plan } = await capture.rebuildTranscript({ ...input, client: "claude" });
    expect(plan).toMatchObject({ kind: "ambiguous", reason: expect.stringContaining("2 stored messages") });
    expect(storedContents()).toEqual(["one", "three", "four", "five", "six", "seven"]);
  });
});
