# Onboarding audit: local agent → Cloudflare Agents

**Design notes.** For current instructions, see [the setup guide](../README.md). For a personal installation, default to a `workers.dev` endpoint protected by a generated bearer token. Keep the existing Access deployment working. A domain and an authentication method are separate decisions. Authentication is required; Access is one way to provide it.

## What the user actually needs

| Step | New personal proxy | Existing trusted endpoint |
| --- | --- | --- |
| Select a Cloudflare account | Confirm the intended account and permission to deploy a Worker and configure a secret. A user without an account starts with [Workers onboarding](https://developers.cloudflare.com/workers/get-started/dashboard/). | The owner handles Cloudflare. Client installation needs no dashboard login. |
| Install tooling | This checkout needs npm and a Node version supported by [package.json](../package.json). `npm ci` supplies Cloudflare tools. Git is only one way to get the source. | Only the chosen client and its runtime. No proxy checkout needed for a published client. |
| Enable Agent tracing | The account must have [Agent tracing](https://developers.cloudflare.com/agents/runtime/observability/tracing/) enabled. For the dashboard, store the traces in Cloudflare, not just an external destination. Worker tracing is separate. | Owner responsibility. Viewing the dashboard still requires permission. |
| Obtain an HTTPS endpoint | Use the account's [workers.dev subdomain](https://developers.cloudflare.com/workers/configuration/routing/workers-dev/). If absent, help the user choose a free account subdomain. Check availability and use the actual deployment URL. | Confirm the exact URL with the owner. |
| Authenticate ingestion | Generate a dedicated, high-entropy write credential and store it securely. No account API key on the client. | Use an owner-issued credential matching the endpoint's auth mode. |
| Connect a client | Pi or another harness emitting [GenAI spans](https://developers.cloudflare.com/agents/runtime/observability/tracing/#custom-harnesses). Explain that Pi sends full traces before installing the extension. | Same. Never infer that a second client should share the first client's secret. |
| Prove delivery | With permission, check unauthenticated rejection and submit one synthetic run. Report acceptance and indexing separately. Sampling, export-only settings or exhausted ingestion allowance can explain a missing ID. | The owner can check the ID. A client need not have Cloudflare administration rights. |

## What to leave out of the beginner flow

- Domain purchase, registrar changes, DNS migration, zone enumeration, custom hostname selection and certificate management. Cloudflare recommends [custom domains or routes](https://developers.cloudflare.com/workers/configuration/routing/workers-dev/) for business-critical production use. Ask about them only when the user needs one.
- Zero Trust enrollment, Access application, issuer, audience, policy and service tokens. These belong only to Access deployments, useful for centrally managed per-device credentials or revocation. [Access can protect workers.dev](https://developers.cloudflare.com/workers/configuration/routing/workers-dev/); custom DNS does not imply Access or vice versa.
- Requiring a paid plan up front. [Observability pricing](https://developers.cloudflare.com/observability/pricing/) lists a shared Free allowance and paid overages. Check actual account availability and usage; do not promise unlimited or universally free service.
- Global Cloudflare CLI, MCP, local collector, OpenTelemetry SDK, named login profile, dashboard walkthrough when already configured, or model calls for verification. The [official example](https://developers.cloudflare.com/agents/runtime/observability/tracing/) mentions `cf o11y config datasets update`, but the repo's pinned `cf` 1.1.0 rejects `o11y config`. Use the dashboard for enablement until a supported command is verified.

## Authentication boundary

The personal preset uses a [Worker secret](https://developers.cloudflare.com/workers/configuration/secrets/), not a plaintext binding, with [timing-safe comparison](https://developers.cloudflare.com/workers/examples/protect-against-timing-attacks/). This protects ingestion, not invocation costs. Anyone holding the credential can submit traces until rotation. Managed deployments require a signed Access assertion instead; there is no fallback between modes.
