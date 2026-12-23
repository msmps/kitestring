# Kitestring for Claude Code

## Unreleased

- Completed MCP calls now show the tool name, outcome and, when available, HTTP hostname and port on the existing tool span. Permission refusals and unfinished calls stay ordinary tool spans.

## 0.1.0

- Initial marketplace release. Trace each Claude Code turn, including model usage, tool calls and completed foreground subagents, without replaying earlier turns.
