---
"@lossless-claude/lcm": patch
---

Serve the Claude Code plugin from the `kingpeti-lcm` marketplace (github `kingpeti/lcm`), pinned to the tag of a plugin-only release `0.16.0-kp.6`, so an upstream `lossless-claude` release can no longer replace it. The plugin name stays `lcm`, so the MCP tool names (`mcp__plugin_lcm_lcm__*`) and the data home `~/.lossless-claude` do not change. The committed `bundle/` is the one built from this tree. `check-manifest` accepts a plugin version `<package version>-kp.<n>` in `plugin.json` and `marketplace.json`, with the github `ref` naming that version's own tag: a plugin-only release must not bump `package.json`, whose version the bundle embeds.
