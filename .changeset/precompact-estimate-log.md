---
"@lossless-claude/lcm": patch
---

A PreCompact whose reply budget was estimated now logs one `precompact.estimate` record when its run ends, pairing the estimate it decided on (`raw_formula_calls`, `planned_leaf_calls`, `estimated_ms`, `remaining_ms`, `decision`) with what followed (`deferred`, `outcome`, `leaf_calls`, `condensed_calls`, `elapsed_ms`), so the estimate's error can be measured before it is changed. Decisions are unchanged.
