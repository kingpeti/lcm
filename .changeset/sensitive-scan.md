---
"@lossless-claude/lcm": minor
---

Add `lcm sensitive scan [--all] [--json]`, a read-only check of stored text against the active redaction patterns. It counts, per column and rule, the rows a scrub would still change (drift) and the rows a second scrub would change again (residual), marks each column as scrubbed on write or stored unscrubbed, never prints stored text (`--json` adds row ids), and exits 1 only for residual rows.
