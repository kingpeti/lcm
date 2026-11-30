---
"@lossless-claude/lcm": minor
---

Add `capture.rules` (default `[]`). A rule `{ name, agentType?, description?, action: "noCompact" }` matches subagent conversations by the globs over their sidecar attribution (`*` stops at `:`, `**` spans it; a field the sidecar did not carry never matches), and the live leaf trigger, the SessionStart sweep and any unforced `/compact` then leave them alone. Their raw history is still captured and a forced `/compact` still summarizes them. Each skip is logged as `compact.skipped` with `reason: "no-compact-rule"` and the rule's name, and `lcm doctor` counts them per rule over the last 24 hours. A bad rule stops the daemon from loading its config.
