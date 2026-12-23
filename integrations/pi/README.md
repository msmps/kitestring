# @userzero/pi-kitestring

Send Pi agent runs, model calls and tool spans to [Cloudflare Agents](https://dash.cloudflare.com/?to=/:account/agents) through a trusted [Kitestring Worker](https://github.com/msmps/kitestring). The extension uses only Node built-ins. It needs no Cloudflare administrator login.

**The extension sends full traces.** These can include earlier messages, system instructions, source code, commands, tool definitions, arguments, results, errors and secrets. Only install it if you want to share this content with the endpoint.

## Install once

Check `pi list` and `~/.pi/agent/extensions/` for a previous installation first. If it’s not installed, run:

```sh
pi install npm:@userzero/pi-kitestring
pi list
```

Check that the extension appears once. You need a Kitestring endpoint and credentials to send traces. Installing this package does not deploy a Worker.

## Credentials

**Ran setup on this machine?** The extension uses the saved credentials automatically. Restart Pi or run `/reload`.

**Existing endpoint on another machine?** Confirm the HTTPS address with the owner. Have them provide credentials through a secure channel. Store them locally in `~/.config/kitestring/access.json` (directory `0700`, file `0600`). Keep this file out of chat and source control.

For a personal endpoint:

```json
{
  "url": "https://kitestring-proxy.example.workers.dev/v1/traces",
  "token": "<private write credential>"
}
```

For Cloudflare Access, use the custom URL and replace `token` with `clientId` and `clientSecret` for a dedicated service token authorized by the owner's Service Auth policy. Use only one authentication method.

Files from earlier versions in `~/.config/cf-agent-tracing/` or `~/.config/pi-tracing/` still work when the new file is absent. Alternatively set `PI_TRACE_URL` plus either `PI_TRACE_TOKEN` or both `PI_TRACE_CLIENT_ID` and `PI_TRACE_CLIENT_SECRET` through a secret manager. These replace the whole file. Without credentials, the extension stays idle.

## Recording

Set `PI_TRACE_AGENT_ID` to a stable, non-personal identifier to distinguish machines (default `pi-local`).

Reload after changing file settings; restart Pi for environment changes. On settlement the extension exports one `invoke_agent` run with `chat` and `execute_tool` children, grouped by Pi session ID. Delivery is best effort: three seconds per batch, no retries. Large values can be truncated. Images and thinking blocks are skipped.

Pi reports individual MCP calls inside `codemode`, including arguments and results the script didn't print. Each call nests under the script that ran it. The trace keeps the name the model used and, when available, the original tool name. Pi's local server alias is used to look up transport details in registered servers, the agent's `mcp.json` and trusted project overrides. HTTP endpoints contribute only the host and port.

## Update or remove

To stop tracing, run `pi remove "$PWD/integrations/pi"` from the checkout or `pi remove npm:@userzero/pi-kitestring` for an npm install, then restart Pi.

For local development, run `pi install "$PWD/integrations/pi"` from the repository root instead of installing from npm. Keep the checkout and reload Pi after updates. For npm installs, use `pi update npm:@userzero/pi-kitestring`. Before switching sources, remove the prior installation with `pi remove <original-source>` or remove the standalone symlink. Keep the credentials; no new proxy is needed. Removing the extension does not revoke its token.
