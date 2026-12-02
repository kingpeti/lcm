---
"@lossless-claude/lcm": patch
---

Check the repository's text files out with LF line endings on every platform. A Claude Code marketplace install is a git checkout, and Git for Windows defaults to `core.autocrlf=true`, so an install on Windows got CRLF copies of the hooks and manifests that differed byte for byte from the release. The plugin is served as 0.16.0-kp.7; the bundle is unchanged.
