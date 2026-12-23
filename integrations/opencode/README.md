# @userzero/opencode-kitestring

Send OpenCode runs, model calls and tool spans to [Cloudflare Agents](https://dash.cloudflare.com/?to=/:account/agents) through a trusted [Kitestring Worker](https://github.com/msmps/kitestring). The plugin has no dependencies and needs no Cloudflare administrator login. It requires OpenCode version 2 or later.

**The plugin sends full traces.** These can include earlier messages, system instructions, source code, commands, tool definitions, arguments, results, errors and secrets. Only install it if you want to share this content with the endpoint.

## Install

```sh
opencode plugin add @userzero/opencode-kitestring
opencode plugin list
```

Check that `userzero.kitestring` appears once. If the list is empty, OpenCode may still be starting, so run it again. You need a Kitestring endpoint and credentials to send traces. Installing this package does not deploy a Worker.

## Credentials

**Ran setup on this machine?** The plugin uses the saved credentials automatically.

**Existing endpoint on another machine?** Confirm the HTTPS address with the owner. Have them provide credentials through a secure channel. Store them locally in `~/.config/kitestring/access.json` (directory `0700`, file `0600`). Keep this file out of chat and source control.

For a personal endpoint:

```json
{
  "url": "https://kitestring-proxy.example.workers.dev/v1/traces",
  "token": "<private write credential>"
}
```

For Cloudflare Access, use the custom URL and replace `token` with `clientId` and `clientSecret` for a dedicated service token authorized by the owner's Service Auth policy. Use only one authentication method.

Alternatively set `KITESTRING_URL` plus either `KITESTRING_TOKEN` or both `KITESTRING_CLIENT_ID` and `KITESTRING_CLIENT_SECRET` through a secret manager. These replace the whole file, and must be set where the OpenCode server starts. Run `opencode service restart` after changing credentials. Without them, the plugin stays idle.

## Recording

Each run is one trace: an `invoke_agent opencode` span with a `chat` span for every model request, including failed attempts and compaction, and an `execute_tool` span for every tool call. Runs are grouped by OpenCode session.

A subagent is recorded as `opencode/<agent>` under the tool call that started it. OpenCode runs subagents in the background, so their spans can arrive after the parent's.

OpenCode's MCP registry and tool hooks identify MCP calls and their transport. Only the host and port of an HTTP endpoint are recorded from the URL. Calls inside Code Mode get their own spans under `execute`, including arguments and results the script didn't print. If several scripts share a model message, the child calls stay under the agent rather than guessing a parent. Without these hooks, only ordinary session events are traced.

Delivery is best effort: three seconds per batch, no retries. Large values can be truncated. Images and reasoning are skipped, as is the request that names a session.

## Remove

Run `opencode plugin remove @userzero/opencode-kitestring`. This does not revoke the credential, which other integrations may still use.

For local development, add the absolute path of `integrations/opencode` to `plugins` in `opencode.json` instead of installing from npm.
