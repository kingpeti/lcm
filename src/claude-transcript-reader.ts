import {
  jsonlTranscriptCaughtUp, readJsonlTranscriptDelta, type JsonlFingerprintFormat, type JsonlTranscriptCursor, type JsonlTranscriptDelta,
  type ReadJsonlTranscriptDeltaOptions, type TranscriptChunk, type TranscriptChunks,
} from "./jsonl-transcript-reader.js";
import { CLAUDE_PARSER_SHAPE, parseClaudeTranscriptRecord, type SessionUrlDeclaration } from "./transcript.js";

export interface ClaudeTranscriptCursor extends JsonlTranscriptCursor {
  /** A cursor without the validation's redaction identity cannot bypass the prefix guard. */
  redactionKey: string;
  /** Only this read's pairs, persisted with the cursor; never transcript content. */
  toolUseModels?: ReadonlyMap<string, string>;
  /** A full read replaces the index, unless the session holds messages its transcript lost; an append only adds its new pairs. */
  replaceToolUseModels?: boolean;
  /** An existing session's enrollment compared only its previously stored prefix. */
  validatedCount?: number;
  /** Loaded: the path the cursor was saved under. Its offset means nothing in another copy of the transcript. */
  transcriptPath?: string;
  /** Scrubbed, normalized digest of the tail written during that enrollment. */
  pendingFingerprint?: string;
  /** Saved with the cursor: the chunks this read hashed, over messages it accepted or stored. */
  chunks?: TranscriptChunks;
  /** Loaded: the last saved chunk, from which a resumed read continues the grid. */
  lastChunk?: TranscriptChunk;
  /**
   * Loaded: every saved chunk, while the cursor's prefix fingerprint still stands. A stored-row
   * change clears that fingerprint, so a chunk whose bytes and message range are unchanged still
   * covers rows that compared equal to what those bytes parse to.
   */
  savedChunks?: () => TranscriptChunk[];
}

/** The shared reader's delta, plus the tool-use models decoded from the records it read. */
export type ClaudeTranscriptDelta = JsonlTranscriptDelta<unknown, ReturnType<typeof parseClaudeTranscriptRecord>> & {
  toolUseModels: Map<string, string>;
  sessionUrlDeclarations: SessionUrlDeclaration[];
};

/** One identity for the reader and the caught-up check, so both fingerprint a prefix alike. */
const CLAUDE_FINGERPRINT: JsonlFingerprintFormat = {
  label: "Claude",
  fingerprintVersion: `claude-transcript-prefix-v1:${CLAUDE_PARSER_SHAPE}`,
};

/** Whether a read from this cursor would find no new record (see `jsonlTranscriptCaughtUp`). */
export function claudeTranscriptCaughtUp(path: string, cursor: JsonlTranscriptCursor): Promise<boolean> {
  return jsonlTranscriptCaughtUp(path, cursor, CLAUDE_FINGERPRINT);
}

/** Claude's parser over the common byte reader, including its best-effort malformed-line filtering. */
export async function readClaudeTranscriptDelta(path: string, options: ReadJsonlTranscriptDeltaOptions): Promise<ClaudeTranscriptDelta> {
  const models = new Map<string, string>();
  const sessionUrlDeclarations: SessionUrlDeclaration[] = [];
  const delta = await readJsonlTranscriptDelta(path, {
    ...CLAUDE_FINGERPRINT,
    hasSessionMeta: false,
    decodeUtf8: (bytes) => Buffer.from(bytes).toString("utf8"),
    isCompleteTrailingRecord: (record) => {
      try { JSON.parse(record); return true; } catch { return false; }
    },
    parseRecord: (record) => {
      const parsed = parseClaudeTranscriptRecord(record);
      if (parsed.sessionUrlDeclaration) sessionUrlDeclarations.push(parsed.sessionUrlDeclaration);
      for (const [id, model] of parsed.toolUseModels) models.set(id, model);
      return parsed;
    },
  }, options);
  return { ...delta, toolUseModels: models, sessionUrlDeclarations };
}
