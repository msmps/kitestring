# Kitestring for Claude Code

Send Claude Code turns to [Cloudflare Agents](https://dash.cloudflare.com/?to=/:account/agents) through a trusted [Kitestring Worker](https://github.com/msmps/kitestring). This is a Claude Code plugin, not an npm package. It needs Node on your PATH, but no dependencies or extra telemetry settings.

**Installing enables full tracing across projects.** Prompts, replies, code, commands, tool inputs and output, errors and subagent work can contain secrets. Only install if you want that content sent to the endpoint. The Worker does not redact it.

## Install

Use a current [Claude Code](https://code.claude.com/docs/en/setup) (tested on 2.1.355) and [Node.js](https://nodejs.org/en/download) 22.18+ or a current LTS.

```sh
claude plugin install kitestring --marketplace msmps/kitestring
claude plugin list
```

Check that `kitestring@userzero` is enabled once. Restart Claude Code and finish a turn. Look for `invoke_agent claude-code` in the proxy owner's Agents view. Don't load a second copy with `--plugin-dir`.

## Credentials

The plugin reuses [setup](https://github.com/msmps/kitestring#personal-setup-by-hand) credentials. For an existing proxy, get the endpoint and credentials privately from the owner. Use the same [credential file](https://github.com/msmps/kitestring/tree/main/integrations/pi#credentials) in `~/.config/kitestring/access.json`. No Cloudflare login is needed on the client.

Alternatively, set `KITESTRING_URL` and either `KITESTRING_TOKEN` or both `KITESTRING_CLIENT_ID` and `KITESTRING_CLIENT_SECRET` through a secret manager before starting Claude Code. Setting any of these replaces the entire file configuration. Without credentials the plugin stays idle.

## What gets recorded

Each prompt is one trace. Claude Code's session ID groups turns, including after a resume. The plugin reads the current turn from Claude Code's transcript at the end of the turn. It doesn't upload older turns, raw request blobs, image blocks or thinking blocks.

- `chat` spans group streamed blocks by message ID and count tokens once, including cache reads and writes. Inputs show messages from this turn, not the full API request or hidden system prompt.
- `execute_tool` spans run from the recorded call to its result. This can include approval time. Completed foreground subagents nest under the launching tool when their transcripts are available. Background work that finishes later isn't followed.
- Completed `mcp__server__tool` calls keep the model-facing name and the tool name. Permission refusals and unfinished calls stay ordinary tool spans. The plugin uses the server alias to look up the transport in Claude Code's local, project and user settings (`.claude.json` and `.mcp.json`). It doesn't copy headers, URL paths or MCP metadata. Temporary and plugin-provided servers may have no endpoint details.
- Timings use transcript timestamps. Without a request timestamp the previous message provides the start estimate. Retries without a recorded response aren't separate model spans.

Delivery is best effort. Hooks need session persistence and a matching prompt ID. If the prompt is missing from the last 16 MiB of the transcript, the plugin skips the turn rather than guessing. Large values can be truncated. Exports have a three-second network budget, no retries and no local queue. A failed export never blocks the next prompt.

## Remove

Run `claude plugin uninstall kitestring@userzero` and restart Claude Code. This does not revoke the credential or delete traces already sent.
