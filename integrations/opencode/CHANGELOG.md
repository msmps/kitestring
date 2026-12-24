# @userzero/opencode-kitestring

## 0.2.1

### Patch Changes

- 79df8c2: Keep the next prompt on its own chat span when OpenCode delivers request hooks before compaction events. Previously, the prompt could appear on the compaction span instead.

## 0.2.0

### Minor Changes

- b4216e5: See the original MCP tool name, outcome and, when available, HTTP hostname and port on the existing tool span. Code Mode traces now include individual MCP calls and their arguments and results, even when the script doesn't print them.

## 0.1.1

### Patch Changes

- Published with [npm provenance](https://github.com/msmps/kitestring/actions/runs/51180100821). Corrected the capitalization of OpenCode in messages and documentation.

## 0.1.0

- Initial release. Trace OpenCode sessions, model steps, tools and subagents in Cloudflare Agents.
