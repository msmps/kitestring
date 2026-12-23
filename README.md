# Kitestring

See local agent runs, model calls, tools, timing and token usage in [Cloudflare Agents](https://dash.cloudflare.com/?to=/:account/agents). Model requests still go directly to your provider. Only traces go to the Worker.

![Cloudflare Agents timeline for a Pi run: the edit took 10 ms and npm test was the slowest tool call.](assets/trace-timeline.png)

<details>
<summary>See the same run in Activity</summary>

In this demo, Pi changed “Submit” to “Save” and followed the project's instruction to run the tests. The edit took 10 ms. Running `npm test` took 7.63 seconds of the 18.1-second turn.

![Cloudflare Agents Activity showing Pi reading and editing index.html, running npm test and reporting eight passing browser tests.](assets/trace-activity.png)

</details>

**Personal setup needs no domain or Zero Trust account.** You get a Cloudflare-hosted HTTPS address and a generated secret. For your own hostname or credentials you can revoke per device, use [Cloudflare Access](docs/access.md).

**The Pi, OpenCode and Claude Code extensions send full traces.** These can include conversation history, system instructions, code, commands, tool definitions, arguments, results, errors and secrets. The proxy does not redact traces. Only install an extension if you trust the endpoint and want to share this content.

MCP calls appear as `execute_tool` spans with `mcp.method.name=tools/call`, the tool name and the outcome. When the endpoint is known, HTTP spans include `server.address` and `server.port`. Stdio spans show `network.transport=pipe`. Pi and OpenCode can also show calls inside Code Mode, including results the script didn't print.

## Set up with your coding agent

Copy this prompt into your agent:

```text
Set up Kitestring for my coding agent. Follow:
https://userzero.dev/kitestring/skill.md
```

**Already have an endpoint?** Skip setup. Follow the [Pi guide](integrations/pi/README.md), [OpenCode guide](integrations/opencode/README.md), [Claude Code guide](integrations/claude-code/README.md) or [custom harness instructions](#custom-harnesses). You don't need the owner's Cloudflare login.

## Personal setup by hand

### 1. Get ready

- [Create a Cloudflare account](https://dash.cloudflare.com/sign-up) or sign in. Open [Workers & Pages](https://dash.cloudflare.com/?to=/:account/workers-and-pages) and complete onboarding if prompted. Choose an available `workers.dev` subdomain if you don't have one. You can skip adding a website.
- You need permission to deploy Workers and set secrets in the chosen account. To see traces, you also need access to the Agents dashboard.
- Install [Node.js with npm](https://nodejs.org/en/download). Check `node --version`: use Node 22.23+, 24.22+ or 26.12+ within those major versions. The commands below assume macOS or Linux.
- [Download the ZIP](https://github.com/msmps/kitestring/archive/refs/heads/main.zip) and open a terminal in the extracted folder, or clone with Git:

```sh
git clone https://github.com/msmps/kitestring.git
cd kitestring
```

From the repository root, install dependencies and list your accounts:

```sh
npm ci
npm run setup
```

If you're signed out, run `npx cf auth login`, approve the browser request, then repeat `npm run setup`. You should see your account name and ID. Nothing has been deployed.

### 2. Preview, then deploy

Replace `ACCOUNT_ID` with the ID printed beside the account you want. For a named login, add `--profile NAME` to both the account listing and preview.

```sh
npm run setup -- --account-id ACCOUNT_ID
```

This checks your login and conflicts without provisioning. Open the settings link it prints. Turn on **Agent tracing** and store traces in Cloudflare so they appear in the dashboard. Workers tracing is separate. Check [Observability allowances and charges](https://developers.cloudflare.com/observability/pricing/).

After checking the account and preview, run the command printed at the end of the preview. For example, with the default settings:

```sh
npm run setup -- --account-id ACCOUNT_ID --apply
```

Use the setup script rather than running `cf deploy` directly: it checks for conflicts and provisions authentication.

Setup creates `kitestring-proxy.<your-subdomain>.workers.dev`, uploads a generated credential as the Worker secret `TRACE_TOKEN` and saves owner-only configuration in `~/.config/kitestring/`. It doesn't install a client or send data. Keep `access.json` private. Whoever holds the credential can submit traces. Rejected requests can still consume Worker quota.

### 3. Verify the endpoint

```sh
npm run verify
```

Verification checks that an unauthenticated request is rejected, then sends one synthetic run without using a model or reading conversations. **Accepted** means HTTP success; **indexed** means the same trace ID appeared in Cloudflare Agents. This tests the proxy, not your client.

If accepted but unverified (exit 2), check the ID again without sending more data:

```sh
npm run verify -- TRACE_ID
```

### 4. Connect your client

One endpoint serves every client, so you can connect more than one.

**Pi:** If needed, [install Pi](https://pi.dev/) first. Install the [Kitestring extension](integrations/pi/README.md) once:

```sh
pi install npm:@userzero/pi-kitestring
pi list
```

Check that the extension appears once. Restart Pi or run `/reload`. The extension uses the credentials saved by setup. After your next Pi turn finishes, open [Agents](https://dash.cloudflare.com/?to=/:account/agents) in the same account and look for `invoke_agent pi`. The earlier test appears as `invoke_agent example`.

**OpenCode:** If needed, [install OpenCode](https://opencode.ai/docs/) first. Install the [Kitestring plugin](integrations/opencode/README.md) once:

```sh
opencode plugin add @userzero/opencode-kitestring
opencode plugin list
```

Check that `userzero.kitestring` appears once. If the list is empty, OpenCode may still be starting, so run it again. The plugin uses the credentials saved by setup. After your next run finishes, look for `invoke_agent opencode`.

**Claude Code:** With current Claude Code and Node installed, run:

```sh
claude plugin install kitestring --marketplace msmps/kitestring
claude plugin list
```

Check that `kitestring@userzero` is enabled once. Restart Claude Code. The [plugin](integrations/claude-code/README.md) uses setup credentials and needs session persistence. Look for `invoke_agent claude-code` after your next turn.

### Custom harnesses

For an existing proxy, get the exact HTTPS endpoint and credentials from its owner. The examples use the same [credential file format](integrations/pi/README.md#credentials) as the extensions but do not require any of them.

POST [GenAI spans](https://developers.cloudflare.com/agents/runtime/observability/tracing/#custom-harnesses) to the endpoint printed by setup as uncompressed OTLP/HTTP JSON or protobuf (4 MiB maximum). For personal endpoints, set `Authorization: Bearer <token>` from protected storage at runtime. Your harness controls recording.

The [JavaScript example](examples/custom-harness.js) sends agent, model and tool spans. The [cURL example](examples/curl.sh) sends one agent span. Both read the saved file and submit **live synthetic data**:

```sh
node examples/custom-harness.js
sh examples/curl.sh              # curl, jq and openssl
```

## Recovery

- **Existing configuration or Worker:** stop. Check ownership and prior setup before changing anything. Setup never adopts existing resources. Avoid concurrent deployments.
- **Interrupted personal deployment:** check Workers & Pages. If the Worker exists but the secret was lost, replace `TRACE_TOKEN` with a new private random value in the Worker's secret settings and update the local credential securely. For managed deployments see [Access recovery](docs/access.md#recovery).
- **DNS or TLS pending:** allow activation, then retry verification, not provisioning. On 401, check the endpoint and matching credential. On 503, check Agent tracing. For a missing trace ID, check account, storage, sampling and [ingestion limits](https://developers.cloudflare.com/observability/pricing/).
- **Client installation failed:** retry only that client ([Pi](integrations/pi/README.md), [OpenCode](integrations/opencode/README.md), [Claude Code](integrations/claude-code/README.md)). Preserve existing credentials.

## Remove

To stop Pi tracing, run `pi remove npm:@userzero/pi-kitestring` and restart Pi. To stop OpenCode tracing, run `opencode plugin remove @userzero/opencode-kitestring`. To stop Claude Code tracing, run `claude plugin uninstall kitestring@userzero` and restart Claude Code. Removing a client does not revoke credentials. To retire a personal proxy you own, confirm no clients still use it, delete its Worker in Workers & Pages, then remove only the matching local settings. For managed deployments, follow [Access recovery](docs/access.md#recovery).

## Release notes

[Pi](integrations/pi/CHANGELOG.md) · [OpenCode](integrations/opencode/CHANGELOG.md) · [Claude Code](integrations/claude-code/CHANGELOG.md)

## Development

Run `npm ci`, `npm test`, `npm run build` (Worker dry run) and `npm run test:pack` (offline checks of the npm packages and standalone Claude Code plugin). With Claude Code installed, validate the marketplace and plugin with `claude plugin validate . --strict` and `claude plugin validate integrations/claude-code --strict`. The root npm package is private. See [AGENTS.md](AGENTS.md) and [how to add release notes](integrations/.changeset/README.md).

## License

[MIT](LICENSE) © 2026 Matthew Simpson.
