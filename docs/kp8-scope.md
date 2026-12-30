# kp.8 release scope

Planned contents of the fork release after `v0.16.0-kp.7`. `v0.16.0-kp.8` ships the
prerequisite and the items marked done; the others are not implemented yet and move
to the next release. Line numbers refer to `v0.16.0-kp.7` (`16d0205`).

## Prerequisite

Done: the fork PRs kingpeti/lcm#1 to kingpeti/lcm#13 are merged, except
kingpeti/lcm#10, which was closed because item 10 replaces it.

## Carried over from kp.7

Found while preparing kp.7 and deferred, because kp.7 had to ship the already
deployed bundle byte for byte.

1. Upstream install hints. `src/doctor/doctor.ts:123`, `:134` and `:612`,
   `src/hooks/fail-open.ts:39` and `installer/install.ts:299` still name
   `lcm@lossless-claude` or the `lossless-claude` plugin cache. Point them at
   `lcm@kingpeti-lcm`.
2. Retire `scripts/sync-plugin-cache.sh`. `build:bundle` mirrors the bundle and
   hooks into `~/.claude/plugins/cache/lossless-claude/lcm/<version>`, which is no
   longer the installed plugin. A development build should not write into an
   installed cache at all.
3. `scripts/write-build-id.mjs` never runs as a script on Windows. `isMain()`
   compares `import.meta.url` with `` `file://${process.argv[1]}` ``, which does
   not match a Windows path. Compare against `pathToFileURL(process.argv[1]).href`.
4. Scrubbing is not idempotent. `src/scrub.ts:109` relies on idempotence, but an
   adjacent PEM header and footer merge and need a second pass to settle. Fix the
   pattern and add a `scrub(scrub(text)) === scrub(text)` test.
5. The function-hooks module does not abort timed-out requests.
   `hooks/lcm-hooks.ts:403-407` races `$.http.fetch` against `$.clock.sleep`, so a
   timeout releases the hook while the daemon request keeps running. Pass an abort
   signal and abort it when the timer wins.
6. `docs/fts5.md` says official Node 22 builds include FTS5. Node v22.14.0 does
   not. Correct the claim.

## From the compaction backlog investigation (2026-12)

`lcm compact --all --dry-run` on a long-running install listed a large backlog.
About three quarters of it was subagent work that the SessionStart sweep never
reaches. The rest was mostly conversations that can never be compacted but are
still listed.

7. Make summarizer auth failures visible. When the summarizer login expires,
   every compaction fails with error class `oauth-expired`, and the only trace is
   `compact.failed` in `daemon.log`. Forced runs (SessionEnd, sweep) use log-only
   `onError` and are not retried. Surface the failure in `lcm doctor` and as a
   hook notice.
8. Align the CLI candidate query with the sweep.
   - `findUncompacted` counts total raw tokens for the CLI
     (`src/batch-compact.ts:105-113`) but tokens outside the fresh tail for the
     sweep (`:83-104`). The dry-run therefore lists conversations that lie entirely
     inside the fresh tail, or have fewer than 10,000 tokens outside it. Use the
     tail-excluded sum in both.
   - `findProjects` (`:43-57`) lists projects whose `meta.json` cwd no longer
     exists. Every compaction request for them fails `validateCwd`. Skip them and
     report the skip.
9. Deduplicate sessions captured into two projects. After a mid-session cwd
   change the same `session_id` is stored in two project databases. Compaction
   follows one of them, and the other copy stays uncompacted forever. Capture
   should key the session to one project.
10. Exclude subagent conversations from compaction (done).
    - Filter in `findUncompacted`, which the SessionStart sweep and the CLI both
      use: `is_timeline = 0 AND (session_id GLOB 'agent-*' OR parent_session_id IS
      NOT NULL)`. Both conditions are needed because some `agent-*` conversations
      have no `parent_session_id`.
    - Why: subagent conversations are reachable only through the sweep, which
      compacts at most `autoCompactSessionStartMax` (default 2) per session start.
      Subagent inflow is far higher, so the queue never drains. Subagents account
      for about 65% of summarizer calls, and Claude Code's restore never reads their
      summaries.
    - Cost: `/promote` stops creating memories from subagent summaries (under 0.2%
      of active promoted memories today). `lcm_expand` has no summary to expand for
      new subagent work. `lcm_grep` loses paraphrase hits on those summaries, while
      raw subagent messages stay searchable in `messages_fts`. A new Codex or OMP
      session that falls back to a subagent's conversation as the project's latest
      restores raw messages only. Existing subagent summaries are kept.
11. Thread `previous_summary` only in `--replay`. A plain `lcm compact` keeps
    `previousSummaryByCwd` (`src/batch-compact.ts:268`) and passes the latest
    summary of one conversation to the next conversation in the same cwd
    (`:386-389`). `src/compaction.ts:342` prefers that value over the
    conversation's own prior summary, so unrelated conversations seed each other's
    summaries.

## Crash recovery

12. Resume capture after a crash blanked part of a transcript (done).
    - A crash can leave NUL bytes where capture had already read messages. Stored
      history is then no longer the transcript's prefix, so every `/ingest` of
      that session, and every `/compact` that reads its transcript, answered 400.
      Its subagents were not captured either, and the error recommended a rebuild
      that cannot help.
    - Capture now keeps such rows, marks them as no longer in the transcript, and
      appends what follows the damage. A Codex or OMP transcript damaged the same
      way is still refused.

## Release housekeeping

- Delete the inherited upstream tag `v0.16.0` (`0c17dbf`) from the fork.

## Open question

- Should `lcm_expand` accept a message id? That would keep the raw text of
  uncompacted conversations, including subagent work after item 10, reachable
  from MCP. Not decided.
