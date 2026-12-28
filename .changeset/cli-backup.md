---
"@lossless-claude/lcm": minor
---

Add `lcm backup [--all | --project <cwd>] [--out <dir>] [--json]`: a consistent `VACUUM INTO` copy of each lcm database, taken through a read-only connection while the daemon runs, into a new directory that mirrors the lcm home (default `<lcm-home>/backups/<timestamp>`). It refuses an existing directory, too little free space or, on Windows, a copy path too long for SQLite, integrity-checks and counts each copy, and writes `manifest.json` only when every database succeeded (exit 2 otherwise). `lcm sensitive purge` now lists the backups that may still hold purged data.
