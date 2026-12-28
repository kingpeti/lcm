---
"@lossless-claude/lcm": patch
---

Add `scripts/bench-compare.mts`, which pairs two saved `scripts/bench-corpora.mts run <file>` runs question by question and reports gained, lost and tied questions, an exact two-sided sign test, the empty-rate and p95 changes, and each corpus's direction. It refuses runs that do not pair: a corpus scored in only one run, a session count that changed, or a question id that is missing, duplicated or reused for another question.
