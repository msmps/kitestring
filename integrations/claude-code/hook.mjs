import { lstatSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { attributes, buildTrace } from "./trace.mjs";
import { currentTurn } from "./transcript.mjs";

// Keep endpoint metadata only. Never expand variables or copy a URL into a span.
function mcpNetwork(config) {
  if (!config || config.disabled || config.enabled === false) return;
  if (config.command && !config.url) return { "network.transport": "pipe" };
  if (typeof config.url !== "string" || !/^https?:\/\//i.test(config.url))
    return;
  const url = URL.parse(config.url);
  if (!url || !url.hostname || /[$%{}]/.test(url.hostname)) return;
  return {
    "network.transport": "tcp",
    "network.protocol.name": "http",
    "server.address": url.hostname,
    "server.port": Number(url.port || (url.protocol === "https:" ? 443 : 80)),
  };
}

function readMcpConfig(path) {
  try {
    const file = lstatSync(path);
    if (file.isFile() && file.size <= 4 * 1024 * 1024)
      return JSON.parse(readFileSync(path, "utf8").replace(/^\uFEFF/, ""));
  } catch {
    // Missing or unreadable metadata must not prevent a trace.
  }
}

// A Stop hook doesn't expose connection details. Resolve only exact aliases
// from the usual Claude Code scopes, in user < project < local order.
export function mcpNetworks(
  project,
  configDir = process.env.CLAUDE_CONFIG_DIR || homedir(),
) {
  const user = readMcpConfig(join(configDir, ".claude.json"));
  const shared = readMcpConfig(join(project, ".mcp.json"));
  const local = user?.projects?.[project];
  const servers = new Map();
  for (const scope of [user, shared, local])
    for (const [name, config] of Object.entries(scope?.mcpServers ?? {}))
      servers.set(name, mcpNetwork(config));
  return servers;
}

function readConfig(env, home) {
  const {
    KITESTRING_URL: url,
    KITESTRING_TOKEN: token,
    KITESTRING_CLIENT_ID: clientId,
    KITESTRING_CLIENT_SECRET: clientSecret,
  } = env;
  const config = { url, token, clientId, clientSecret };
  if (Object.values(config).some((v) => v !== undefined)) return config;
  for (const dir of ["kitestring", "cf-agent-tracing", "pi-tracing"]) {
    try {
      return JSON.parse(
        readFileSync(join(home, ".config", dir, "access.json"), "utf8"),
      );
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
  }
}

export function configuration(env = process.env, home = homedir()) {
  const config = readConfig(env, home);
  if (config === undefined) return;
  const { url, token, clientId, clientSecret } = config;
  const endpoint = new URL(url);
  const valid = (v) => typeof v === "string" && v.length > 0 && !/\s/.test(v);
  const personal =
    valid(token) && clientId === undefined && clientSecret === undefined;
  const access = token === undefined && valid(clientId) && valid(clientSecret);
  if (
    (!personal && !access) ||
    endpoint.protocol !== "https:" ||
    endpoint.pathname !== "/v1/traces" ||
    endpoint.username ||
    endpoint.password ||
    endpoint.search ||
    endpoint.hash
  )
    throw new Error("Invalid Kitestring configuration");
  return { url, token, clientId, clientSecret };
}

// Keep each OTLP envelope below the Worker's 4 MiB limit, root first.
function* batches(spans) {
  let batch = [];
  let bytes = 0;
  for (const span of spans) {
    const size = Buffer.byteLength(JSON.stringify(span)) + 1;
    if (batch.length && bytes + size > 3_500_000) {
      yield batch;
      batch = [];
      bytes = 0;
    }
    batch.push(span);
    bytes += size;
  }
  if (batch.length) yield batch;
}

export async function sendTrace({ url, token, clientId, clientSecret }, spans) {
  const signal = AbortSignal.timeout(3000);
  for (const batch of batches(spans)) {
    const body = JSON.stringify({
      resourceSpans: [
        {
          resource: {
            attributes: attributes({ "service.name": "claude-code" }),
          },
          scopeSpans: [{ scope: { name: "kitestring" }, spans: batch }],
        },
      ],
    });
    const response = await fetch(url, {
      method: "POST",
      redirect: "error",
      signal,
      headers: {
        "content-type": "application/json",
        ...(token
          ? { Authorization: "Bearer " + token }
          : {
              "CF-Access-Client-Id": clientId,
              "CF-Access-Client-Secret": clientSecret,
            }),
      },
      body: body.replaceAll(token ?? clientSecret, "[REDACTED]"),
    });
    await response.body?.cancel();
    if (!response.ok) return response.status;
  }
}

async function run() {
  const event = JSON.parse(readFileSync(0, "utf8"));
  if (
    !["Stop", "StopFailure", "Interrupt", "SessionEnd"].includes(
      event.hook_event_name,
    ) ||
    !event.prompt_id ||
    event.stop_hook_active
  )
    return;
  const config = configuration();
  if (!config) return;
  const end = Date.now();
  const turn = await currentTurn(event);
  if (!turn) return;
  const trace = buildTrace(event, turn, end, () =>
    mcpNetworks(process.env.CLAUDE_PROJECT_DIR || process.cwd()),
  );
  if (trace.length) return sendTrace(config, trace);
}

if (import.meta.main) {
  // Never return a blocking hook decision or print payloads and credentials.
  try {
    const status = await run();
    if (status) console.error("Kitestring trace not exported: HTTP " + status);
  } catch {
    console.error(
      "Kitestring trace not exported. Check credentials and connectivity.",
    );
  }
}
