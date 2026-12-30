---
"@lossless-claude/lcm": patch
---

Resume capture of a Claude Code session after a crash blanked part of its transcript with NUL bytes that capture had already read. The stored messages the file lost are kept and marked as no longer in the transcript, what follows the damage is appended, and the daemon log records `ingest.transcript_damaged` or `compact.transcript_damaged`. Every `/ingest` of such a session, and every `/compact` that reads its transcript, answered 400 before, and its subagents were not captured.

A rebuild is refused while the stored messages may be the only copy of what the crash blanked, and the error for a damaged transcript that capture still refuses no longer recommends one. An earlier version refuses a recovered session again.
