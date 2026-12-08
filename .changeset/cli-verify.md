---
"@lossless-claude/lcm": minor
---

Add `lcm verify`, a read-only integrity check of the current project's store (or every store with `--all`). It runs `PRAGMA quick_check` (`integrity_check` with `--full`), which includes the FTS5 indexes when the runtime has FTS5, plus foreign keys, summary DAG lineage (sources in another conversation, summaries without sources, depth order, cycles), context items and context coverage, orphan summaries, FTS rows against their source tables, and transcript cursors against file sizes (stat only). It opens each store read-only without migrations in one read snapshot, so it is safe while the daemon runs, and it is not exposed through MCP. `--json` prints per-check counts and timings; the exit code is 0 when everything passes, 1 on any failure or when there is no store to verify, and 2 on warnings only.
