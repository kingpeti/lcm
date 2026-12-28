---
"@lossless-claude/lcm": patch
---

The `precompact.estimate` record's `leaf_calls` and `condensed_calls` now count every pass that started its model call: a pass discarded because its source changed counts, and a run that failed reports the passes it made instead of 0.
