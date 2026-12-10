---
"@lossless-claude/lcm": patch
---

`lcm sensitive scan` and `lcm backup` set the exit code instead of calling `process.exit()` right after writing, so a large report written to a pipe is no longer cut short. `lcm sensitive scan --all` now exits 2 when it finds no lcm store, as `lcm verify --all` does, and exits 2 rather than 1 when the projects directory cannot be listed. `lcm backup` reports a manifest it could not write as an incomplete backup with exit 2, listing the copies it made, instead of exit 1; on Windows its temp-space check reads `TMP` before `TEMP`, as SQLite does.
