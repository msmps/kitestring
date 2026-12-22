---
name: kitestring
description: Set up Kitestring, Cloudflare Agent tracing for Pi, OpenCode, Claude Code or a custom OTLP harness, connect an existing proxy, verify a trace, or recover an interrupted installation.
---

# Kitestring

Work from a copy of Kitestring. If you're not already in one, ask where to put it,
then run `git clone https://github.com/msmps/kitestring.git`, or
[download the ZIP](https://github.com/msmps/kitestring/archive/refs/heads/main.zip)
if Git is missing. Continue with the `SKILL.md` in that folder. Links to files
and all commands below are relative to it.

Discover what you can locally.
Ask one missing decision at a time. For browser steps, give the user the link,
wait for completion, then check the result. Never display credentials, login
codes, access.json or conversation payloads.

## Choose the path

Confirm the client and whether the user already has a trusted endpoint.
For Pi, check `pi --version` and `pi list` before provisioning. Offer
[Pi installation](https://pi.dev/) if missing. For OpenCode, check
`opencode --version` and `opencode plugin list`. It must be version 2; offer
[OpenCode](https://opencode.ai/docs/) if it's missing or older. For Claude Code,
check `claude --version`, `claude plugin list` and `node --version` against the
[Claude Code guide](integrations/claude-code/README.md). One endpoint serves every client.

- **Existing endpoint:** go to Connect. No Cloudflare admin login needed.
- **Trace lookup or test:** go to Verify on the deploying machine.
- **Partial installation:** follow [Recovery](README.md#recovery). Identify the
  last successful step before considering writes. Never rerun provisioning to
  repair a client or verification failure.
- **Custom domain or independently revocable credentials:** use
  [Managed setup](docs/access.md) instead of Personal.
- **Otherwise:** use Personal. Explain that Cloudflare supplies the address;
  no domain purchase, DNS migration or Zero Trust setup is needed.

## Before installing a client extension

Explain that full traces go to Cloudflare and can include code, commands,
tool output, errors and secrets. Pi and OpenCode can also send earlier history
and instructions. Claude Code records the current turn across projects.
Get a clear yes before installing it. If the user doesn't want to share content,
skip the extension. Custom harnesses control their own recording.

## Personal

1. Check Node and npm against [package.json](package.json). For missing tools
   or a missing account, walk through only the relevant [getting ready
   steps](README.md#1-get-ready). Ask before installing software on the
   machine. Then run `npm ci`, which only installs inside this folder. Warnings
   about unapproved install scripts are safe to leave.
2. Run `npm run setup` to list accounts (or `npm run setup -- --profile NAME`
   for a named login). If signed out, have the user run `npx cf auth login`
   in their terminal and recheck. Use a permanent account, not a temporary
   deployment. Confirm the account by name and ID. Setup doesn't check for a
   workers.dev subdomain, so on a new account have the user confirm or choose
   one in [Workers & Pages](https://dash.cloudflare.com/?to=/:account/workers-and-pages) first.
3. Preview with `npm run setup -- --account-id ACCOUNT_ID`, substituting the
   confirmed ID and adding agreed flags. Stop on conflicts. This creates nothing.
4. Explain the Worker, generated write credential, local file location and
   [possible usage charges](https://developers.cloudflare.com/observability/pricing/).
   Obtain approval for the exact preview. Then ask the user to open the printed
   settings URL and check **Agent tracing** is on with Cloudflare storage.
   Workers tracing is separate.
5. Repeat the preview command with `--apply` only after approval. Once setup
   reports the endpoint, follow Verify, then Connect.

## Verify

With a trace ID, run `npm run verify -- TRACE_ID` for a read-only lookup.
Otherwise obtain permission for one synthetic run and use `npm run verify`.
Report acceptance and indexing separately. If accepted but unverified, retry
only the ID lookup. If deployment settings are missing, ask the owner to check
the ID. An indexed trace proves the proxy works, not the client.

## Connect

- **Pi:** Check `pi list` and `~/.pi/agent/extensions/` for an earlier tracing
  extension, so runs aren't recorded twice. With the user's yes from above,
  follow the [Pi guide](integrations/pi/README.md).
  Reuse setup credentials or have the owner supply credentials privately.
  Check environment overrides by name only. Confirm one installed copy and
  ask the user to restart Pi or run `/reload`. Point them to the account's
  Agents view: `invoke_agent example` is the synthetic test; `invoke_agent pi`
  appears after their next completed turn. On the deploying machine you can
  check for it with `npx cf o11y agents traces list --agent pi`, setting
  `CLOUDFLARE_ACCOUNT_ID` to the confirmed account and adding any `--profile`.
  Report only whether a new run arrived.
- **OpenCode:** With the user's yes from above, follow the
  [OpenCode guide](integrations/opencode/README.md). Reuse setup credentials or
  have the owner supply credentials privately. Check environment overrides by
  name only. Confirm `userzero.kitestring` is listed once, then have the user
  run `opencode service restart` when no session is working. Runs appear as
  `invoke_agent opencode`; check for one as above with `--agent opencode`.
- **Claude Code:** With the user's yes for tracing across projects, follow the
  [Claude Code guide](integrations/claude-code/README.md). Confirm one enabled
  `kitestring@userzero` and ask the user to restart Claude Code. Check for
  `invoke_agent claude-code` as above with `--agent claude-code`.
- **Custom harness:** point to the [OTLP examples](README.md#custom-harnesses).
  Provide the endpoint and credential file location. Leave other clients untouched.

## Remove

Follow [Remove](README.md#remove). Confirm nothing else uses the Worker before
deleting it.
