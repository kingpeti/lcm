---
"@lossless-claude/lcm": patch
---

A compaction pass now writes its summary, the summary's source links and the context range it replaces in one transaction. An interrupted pass, or one whose context replace fails, no longer leaves an orphan summary behind for `lcm doctor` to report.
