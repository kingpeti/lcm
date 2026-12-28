---
"@lossless-claude/lcm": patch
---

The SessionStart catch-up sweep and `lcm compact` no longer select subagent conversations: those with a session id starting with `agent-` or a parent session. Claude Code's restore never reads their summaries, yet on a busy install they took most of the sweep's slots and half of all compaction runs. Raw subagent messages stay stored and `lcm grep` finds them. Existing subagent summaries are kept, also by `lcm compact --replay --restart`; `lcm import --rebuild` and `lcm import --replay --restart` still discard them with the rest. New subagent work feeds no `lcm promote` insights, has no summary for `lcm_expand`, and a new Codex or OMP session that restores a subagent's conversation as the project's latest gets its raw messages only.
