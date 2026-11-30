---
"@lossless-claude/lcm": patch
---

Index messages that were stored without a full-text row. A store first written by a daemon on a Node runtime without FTS5 got an empty `messages_fts` when an FTS5 runtime later migrated it, so those messages never matched a full-text search. Migrations now index every message missing from `messages_fts`, with its tool-call inputs as capture indexes them, up to 500 per migration run so a large store catches up over several daemon requests instead of stalling one. A store migrated by an earlier release is checked once, and a message whose full-text insert fails during capture is picked up by the next migration on an FTS5 runtime.
