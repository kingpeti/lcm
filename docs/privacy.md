# Privacy & Data Handling

lcm stores your conversation history locally to enable memory across sessions. This document explains exactly what is stored, what leaves your machine, and how to control sensitive data.

## What is stored locally

All storage is on your machine:

- **`~/.lossless-claude/projects/{hash}/db.sqlite`** — Conversation messages, summaries, selected transcript tool-call inputs and outcomes, and promoted long-term memory for each project. The hash is a SHA-256 of the project directory path.
- **`~/.lossless-claude/projects/{hash}/sensitive-patterns.txt`** — Per-project sensitive patterns (if configured).
- **`~/.lossless-claude/events/{hash}.db`** — The passive-learning sidecar (see [passive-learning.md](passive-learning.md)): structured metadata extracted from tool calls and prompts. Raw tool input and output are not stored, except that an `AskUserQuestion` event keeps the truncated question and the answer you chose, which is the decision it exists to record. One extractor and one truncation rule cover both harnesses; a row also records `client` (`claude` or `codex`, the harness that produced it) and `model` (the model that issued the call, when known). Neither field changes what an extractor is allowed to read.
- **`~/.lossless-claude/config.json`** — Global configuration including the optional `security.sensitivePatterns` array.
- **`~/.lossless-claude/daemon.pid`** — Daemon process ID (transient).

Transcript tool calls in the project database retain selected input beside the
existing message rows:

| Tool class | Retained input |
|---|---|
| Shell (Claude Bash, Codex exec_command, OMP bash) | Command, scrubbed and capped at 2048 UTF-8 bytes |
| Script (Codex exec) | Raw script text, scrubbed and capped at 2048 UTF-8 bytes |
| Write, Edit, MultiEdit, NotebookEdit, apply_patch | File paths and original input byte size; no file body or replacement text |
| Read, Grep, Glob | Paths, patterns and range flags |
| MCP tools | Input JSON, scrubbed and capped at 2048 UTF-8 bytes |
| Agent / Task | Subagent type and description; no prompt |
| Other tools | Name only |

Selected input uses the same secret-redaction rules as message capture.
Capped input ends with `[truncated]` and carries a truncation flag.
Each call also retains its result outcome, the harness's error flag separately,
and an exit code when exposed. Missing evidence remains unknown.
Calls reference their original stored message; keyword search can find retained
commands without changing that message's text. Incremental results update prior
calls, and `lcm import --backfill-event-times` fills verified existing sessions
whose transcripts remain available. Declared summarize worker sessions are excluded.

No data is sent to any lcm server. There is no telemetry.

## What leaves your machine

lcm is a local runtime: nothing goes to any lcm server, and there is no telemetry.

The only component that can send data off your machine is the summarizer. Nothing is
configured out of the box, so `llm.provider` is `auto`, which means "use the CLI of the
harness that is running" — messages go to Anthropic via the `claude` CLI in a Claude
session (your Claude subscription), to OpenAI via `codex` in a Codex session, to GitHub via
`copilot` in a Copilot session, to whichever model the `omp` CLI is configured with in an
OMP session. Set `llm.provider` to `disabled` to keep everything local.

| Summarizer (`llm.provider`) | Data sent externally |
|-----------------------------|----------------------|
| `auto` (default) | Whatever the running harness's CLI sends: Anthropic via `claude-process`, OpenAI via `codex-process`, GitHub via `copilot-process`, or whichever model `omp-process` is configured with |
| `disabled` | Nothing |
| `claude-process` | Messages sent to Anthropic via the `claude` CLI (your Claude subscription) |
| `codex-process` | Messages sent to OpenAI via the `codex` CLI (your OpenAI subscription) |
| `copilot-process` | Messages sent to GitHub via the `copilot` CLI (your Copilot subscription) |
| `omp-process` | Messages sent via the `omp` CLI to whichever model it is configured with (your own OMP account and credentials) |
| `anthropic` | Messages sent to Anthropic API (your API key) |
| `openai` | Messages sent to OpenAI API (your API key) |

When using an external summarizer, only the text being summarized is sent — not your full history. The summarizer receives a batch of recent messages to compress into a summary. When that batch contains failed or blocked shell calls, a leaf summary call also receives those calls' scrubbed commands, the commands that worked after them and the masked block reasons, within the caps in [configuration](configuration.md#leaf-summary-input).

## Secret redaction

lcm scrubs secrets from message content **before writing to SQLite** and **before sending to the summarizer**. Redaction happens at both write points to ensure secrets are never persisted or transmitted. The same rules apply to the skill and slash-command arguments stored beside a message, and their matches are counted with the message's.

Capture prepares scrubbed message text and string arguments before opening its write transaction, yielding to the event loop whenever its 10 ms work budget is spent. One scrub can overrun that budget. The message delta, parts, redaction counts and checkpoint still commit together.

### Built-in patterns

Two sets are always active, regardless of configuration:

- The **gitleaks** rule set, generated into `src/generated-patterns.ts` (204 patterns at the time of writing; `lcm sensitive list` prints the current count).
- A **native** set in `src/scrub.ts` that fills the gaps gitleaks covers only with surrounding context: bare OpenAI, Anthropic, GitHub, AWS, npm, Slack, Stripe, Google, SendGrid, Twilio, Shopify, Vault and Doppler tokens, PEM key headers, bearer tokens, password assignments, and database connection strings with embedded credentials.

Patterns are applied in this order: gitleaks, native, global user patterns, then project patterns. `lcm sensitive list` shows every active pattern with its source.

### Project-specific patterns

Add patterns for secrets specific to your project:

```bash
# Add a pattern (stored in ~/.lossless-claude/projects/{hash}/sensitive-patterns.txt)
lcm sensitive add "MY_APP_API_KEY_[A-Z0-9]+"

# Add a global pattern (applies to all projects, stored in config.json)
lcm sensitive add --global "CORP_INTERNAL_TOKEN"

# Test what gets redacted
lcm sensitive test "token=MY_APP_API_KEY_ABCDEF123"
# → token=[REDACTED]

# List all active patterns
lcm sensitive list
```

Patterns are JavaScript-compatible regular expressions. Use specific patterns (e.g., `MY_SECRET_[A-Z0-9]+`) rather than broad ones (e.g., `MY_.*`) to avoid over-redaction.

### Checking stored rows against current patterns

A pattern applies to text captured after it is added; rows already stored keep what they had. `lcm sensitive scan` re-scrubs stored text with the patterns active now and reports which rows would change:

```bash
lcm sensitive scan               # the current project
lcm sensitive scan --all --json  # every project, with row ids
```

It reads `messages.content`, `message_parts.text_content` and `tool_input`, `transcript_tool_calls.input`, `summaries.content`, the content of memories not archived, and `session_instructions.content`. The report marks each column by how it is written:

- **Scrubbed on write**: `messages.content`, `message_parts.tool_input` and `transcript_tool_calls.input`. Capture scrubs them before storing, so a stored row should already be what a write under the current patterns would store.
- **Stored unscrubbed**: the other columns. A summary holds the summarizer's own wording (its input was scrubbed). A memory promoted from a summary or a passive event keeps that text; only `lcm_store` scrubs what it writes. Session instructions hold your CLAUDE.md files as read, and part text holds generated compaction notes.

Each row then falls into one of two classes:

- **Drift**: scrubbing the stored text changes it. In a column scrubbed on write, either the row was stored under other patterns (one added or widened since), or a pattern does not settle in one pass on what capture stored; the scan cannot tell these apart. Conversations whose capture checkpoint was validated under other patterns are listed, but revalidating a checkpoint does not rewrite older rows, so a matching checkpoint does not prove a row was stored under the current patterns. In a column stored unscrubbed, drift is simply what a scrub would change. Broad rules match ordinary text there, such as a full 40-character commit hash or "Bearer" followed by a word, so check what a drifted row holds before treating it as a leak.
- **Residual**: scrubbing that result changes it again, so the patterns do not settle on their own output. One known case in the built-in patterns: the PEM header pattern does not cross a newline, so another pattern whose match swallows the newline between a header and its `KEY-----` trailer leaves a header that only the next pass redacts.

Counts are reported per column and per rule, with a row counted once per rule. Gitleaks rules are named by id. Native patterns are named by their 1-based position among the `[native]` lines of `lcm sensitive list`, and global and project patterns by their position in their own section, since a user pattern can hold a literal secret. The text report gives counts; with `--json` it also lists row ids. Neither prints stored text.

The scan opens each database read-only and never migrates it: a column an older database lacks is reported as absent. It reads in pages of 500 rows, so a store the daemon is writing to is not read at one point in time. Without `--all` it scans the store of the current directory's project, and a directory with no store scans nothing. Exit codes: `0` no residual rows (drift alone is not a failure), `1` residual rows found, `2` bad arguments, an invalid config, a store that could not be scanned, or `--all` finding no store.

The scan never writes a database, though SQLite may create a store's `-wal` and `-shm` files when it opens one. Rewriting drifted rows in place is a separate, later change; until then `lcm sensitive purge` is the only way to remove them.

## Data retention

Messages and summaries persist until you explicitly remove them:

```bash
# Remove data for the current project
lcm sensitive purge --yes

# Remove lcm's hooks, MCP entry and daemon service (stored memory stays)
lcm uninstall

# Remove all lcm data
rm -rf ~/.lossless-claude
```

SQLite database files are stored in `~/.lossless-claude/projects/`. You can delete individual project directories manually to remove their history.

Copies made by `lcm backup` are not removed by `lcm sensitive purge`. Purge lists the backups under `~/.lossless-claude/backups`; delete them, and any you wrote elsewhere with `--out`, to remove the data for good.

## Verifying your setup

```bash
lcm doctor
```

The `Security` section of the doctor output shows:
- How many built-in patterns are active
- Whether project-specific patterns are configured

## Summary

- All data is local — SQLite in `~/.lossless-claude/`.
- External summarizer (optional) receives only the text to be summarized, plus the batch's scrubbed failed, fixed and blocked commands, after scrubbing.
- Built-in patterns redact common secret formats automatically.
- Add project-specific patterns with `lcm sensitive add`.
- `lcm uninstall` removes lcm's hooks, MCP entry and daemon service; delete stored memory by removing `~/.lossless-claude/`.
