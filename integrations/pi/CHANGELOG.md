# @userzero/pi-kitestring

## 0.2.1

### Patch Changes

- 79df8c2: Keep cancelled MCP calls under their Code Mode script in the trace, even when cancellation finishes after the script returns.

## 0.2.0

### Minor Changes

- b4216e5: See the original MCP tool name, outcome and, when available, HTTP hostname and port on the existing tool span. Code Mode traces now include individual MCP calls and their arguments and results, even when the script doesn't print them.

## 0.1.1

### Patch Changes

- Published with [npm provenance](https://github.com/msmps/kitestring/actions/runs/51180096359). The extension code is unchanged.

## 0.1.0

- Initial release. Trace Pi runs, model calls, token usage and tool execution in Cloudflare Agents, grouped by Pi session.
