---
"@lossless-claude/lcm": patch
---

A damaged `messages_fts` no longer fails every migration, and with it ingest: the full-text backfill is skipped and `lcm verify` reports the index. The backfill also no longer marks itself complete over a message that another connection stored unindexed while it ran.
