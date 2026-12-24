import { randomBytes } from "node:crypto";
import { lstatSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";

const id = (bytes) => randomBytes(bytes).toString("hex");
const nanos = (ms) => `${ms}000000`;

function attributes(fields) {
  return Object.entries(fields)
    .filter(([, value]) => value != null)
    .map(([key, value]) => ({
      key,
      value:
        typeof value === "number"
          ? { intValue: String(value) }
          : { stringValue: value },
    }));
}

function textOf(content) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .filter((p) => p.type === "text")
    .map((p) => p.text)
    .join("\n");
}

function clip(value, limit = 64000) {
  return value.length > limit ? value.slice(0, limit) + "…[truncated]" : value;
}

function encode(value) {
  try {
    return JSON.stringify(value) ?? "null";
  } catch {
    return "null";
  }
}

function messageRecord(message) {
  const { role, content } = message;
  if (role === "toolResult") {
    return {
      role: "tool",
      parts: [
        {
          type: "tool_call_response",
          id: message.toolCallId,
          response: clip(textOf(content)),
        },
      ],
    };
  }
  if (role !== "user" && role !== "assistant") return;
  const parts = [];
  for (const p of typeof content === "string"
    ? [{ type: "text", text: content }]
    : (content ?? [])) {
    if (p.type === "text") parts.push({ type: "text", content: clip(p.text) });
    if (p.type === "toolCall")
      parts.push({
        type: "tool_call",
        id: p.id,
        name: p.name,
        arguments: p.arguments,
      });
  }
  return {
    role,
    parts,
    finish_reason:
      message.stopReason === "toolUse" ? "tool_call" : message.stopReason,
  };
}

function contextFields(messages) {
  const fields = {};
  const instructions = [];
  const sections = new Map();
  const definitions = new Map();
  for (const m of messages) {
    if (m.role !== "system") continue;
    instructions.push(textOf(m.content));
    for (const [key, value] of Object.entries(m.sections ?? {})) {
      if (value === null) sections.delete(key);
      else sections.set(key, value);
    }
    for (const { name, description, parameters } of m.toolsAdded ?? [])
      definitions.set(name, {
        type: "function",
        name,
        description,
        parameters,
      });
    for (const tool of m.toolsRemoved ?? []) definitions.delete(tool.name);
  }
  fields["gen_ai.system_instructions"] = encode([
    {
      type: "text",
      content: clip(
        [...instructions, ...sections.values()].join("\n\n"),
        128000,
      ),
    },
  ]);

  const all = encode([...definitions.values()]);
  fields["gen_ai.tool.definitions"] =
    all.length <= 128000
      ? all
      : encode(
          [...definitions.keys()].map((name) => ({ type: "function", name })),
        );

  const history = [];
  let remaining = 192000;
  for (let i = messages.length - 1; i >= 0; i--) {
    const record = messageRecord(messages[i]);
    if (!record) continue;
    const item = encode(record);
    if (item.length > remaining) break;
    history.push(item);
    remaining -= item.length;
  }
  fields["gen_ai.input.messages"] = "[" + history.reverse().join(",") + "]";
  return fields;
}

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

// Pi's registry lists extension servers only. mcp.json wins over those,
// and trusted project entries can override just the exposure of a global server.
function mcpNetworks(pi, ctx) {
  const servers = new Map();
  const dir =
    process.env.PI_CODING_AGENT_DIR?.replace(/^~(?=\/|$)/, homedir()) ||
    join(homedir(), ".pi", "agent");
  for (const { name, config } of pi.getMcpServers?.() ?? [])
    servers.set(name, mcpNetwork(config));
  const global = readMcpConfig(join(dir, "mcp.json"));
  for (const [name, config] of Object.entries(global?.mcpServers ?? {}))
    servers.set(name, mcpNetwork(config));
  if (ctx.isProjectTrusted?.() && ctx.cwd) {
    const local = readMcpConfig(join(ctx.cwd, ".pi", "mcp.json"));
    for (const [name, config] of Object.entries(local?.mcpServers ?? {}))
      if (config?.url || config?.command || config?.type)
        servers.set(name, mcpNetwork(config));
  }
  return servers;
}

// Pi normalizes the model-facing name. Its result retains the original names.
function mcpTool(name, result, executed) {
  if (typeof name !== "string" || !name.startsWith("mcp__")) return;
  const { server, tool } = result?.details ?? {};
  if (server && tool && typeof server === "string" && typeof tool === "string")
    return { server, tool };

  // A thrown call may lose its details. Only fall back to the exposed
  // name after tool_result: a blocked call also emits tool_execution_end.
  if (!executed || server || tool) return;
  const [, alias, original, extra] = name.split("__");
  if (alias && original && extra === undefined)
    return { server: alias, tool: original };
}

export function startRun(sessionId, loadNetworks) {
  let networks;
  let input = {};
  const traceId = id(16);
  const rootId = id(8);
  const start = Date.now();
  const identity = {
    "gen_ai.agent.name": "pi",
    "gen_ai.agent.id": process.env.PI_TRACE_AGENT_ID || "pi-local",
    "gen_ai.conversation.id": sessionId,
  };
  const spans = [];
  const tools = new Map();
  const nested = [];
  let chatStart = start;
  let failed = false;

  function span(operation, label, since, fields, error, description) {
    const root = operation === "invoke_agent";
    const record = {
      traceId,
      spanId: root ? rootId : id(8),
      parentSpanId: root ? undefined : rootId,
      name: `${operation} ${label}`,
      kind: operation === "chat" || fields["mcp.method.name"] ? 3 : 1,
      startTimeUnixNano: nanos(since),
      endTimeUnixNano: nanos(Date.now()),
      attributes: attributes({
        "gen_ai.operation.name": operation,
        ...identity,
        ...fields,
      }),
      status: {
        code: error ? 2 : 1,
        message: error && description ? description.slice(0, 500) : undefined,
      },
    };
    spans.push(record);
    return record;
  }

  return {
    context(messages) {
      input = contextFields(messages);
    },
    turn() {
      input = {};
      chatStart = Date.now();
    },
    assistant(message) {
      const { model, provider, usage, stopReason } = message;
      failed = stopReason === "error" || stopReason === "aborted";
      span(
        "chat",
        model,
        chatStart,
        {
          ...input,
          "gen_ai.output.messages": encode([messageRecord(message)]),
          "gen_ai.provider.name": provider,
          "gen_ai.request.model": model,
          "gen_ai.response.model": model,
          "gen_ai.usage.input_tokens":
            usage &&
            usage.input + (usage.cacheRead ?? 0) + (usage.cacheWrite ?? 0),
          "gen_ai.usage.output_tokens": usage?.output,
          "gen_ai.usage.cache_read.input_tokens": usage?.cacheRead,
          "gen_ai.usage.cache_creation.input_tokens": usage?.cacheWrite,
        },
        failed,
        message.errorMessage,
      );
    },
    toolStart({ toolCallId, parentToolCallId, args }) {
      tools.set(toolCallId, {
        parent: tools.get(parentToolCallId),
        time: Date.now(),
        args: clip(encode(args)),
      });
    },
    toolResult({ toolCallId }) {
      const tool = tools.get(toolCallId);
      if (tool) tool.executed = true;
    },
    toolEnd({ toolCallId, toolName, isError, result }) {
      const tool = tools.get(toolCallId);
      const output = textOf(result?.content ?? result);
      const mcp = mcpTool(toolName, result, tool?.executed);
      if (mcp) networks ??= loadNetworks?.();
      const toolFailed =
        isError || (mcp && result?.structuredContent?.isError === true);
      const record = span(
        "execute_tool",
        toolName,
        tool?.time ?? Date.now(),
        {
          "gen_ai.tool.call.arguments": tool?.args,
          "gen_ai.tool.call.result": clip(output),
          "gen_ai.tool.name": toolName,
          "gen_ai.tool.call.id": toolCallId,
          ...(mcp && {
            "gen_ai.tool.type": "extension",
            "mcp.method.name": "tools/call",
            "cloudflare.mcp.tool.name": mcp.tool,
            "cloudflare.mcp.outcome": toolFailed ? "tool_error" : "success",
            "error.type": toolFailed ? "tool_error" : undefined,
            ...networks?.get(mcp.server),
          }),
        },
        toolFailed,
        output,
      );
      if (tool) tool.spanId = record.spanId;
      if (tool?.parent) nested.push({ record, parent: tool.parent });
      tools.delete(toolCallId);
    },
    finish(aborted) {
      // Cancellation can finish after the script. Only link to parents that emitted a span.
      for (const { record, parent } of nested)
        record.parentSpanId = parent.spanId ?? rootId;
      span("invoke_agent", "pi", start, {}, aborted || failed);
      // Agents uses the first span as the summary root when timestamps tie.
      const root = spans.pop();
      return [root, ...spans];
    },
  };
}

// Leave room for the OTLP envelope below the Worker's 4 MiB limit.
function* batches(spans) {
  let batch = [];
  let bytes = 0;
  for (const span of spans) {
    const size = Buffer.byteLength(JSON.stringify(span));
    if (batch.length && bytes + size > 2_500_000) {
      yield batch;
      batch = [];
      bytes = 0;
    }
    batch.push(span);
    bytes += size;
  }
  if (batch.length) yield batch;
}

export async function sendTrace(
  { url, token: bearer, clientId, clientSecret },
  spans,
) {
  for (const batch of batches(spans)) {
    const body = JSON.stringify({
      resourceSpans: [
        {
          resource: { attributes: attributes({ "service.name": "pi" }) },
          scopeSpans: [{ scope: { name: "pi-tracing" }, spans: batch }],
        },
      ],
    });
    const response = await fetch(url, {
      method: "POST",
      redirect: "error",
      signal: AbortSignal.timeout(3000),
      headers: {
        ...(bearer
          ? { Authorization: "Bearer " + bearer }
          : {
              "CF-Access-Client-Id": clientId,
              "CF-Access-Client-Secret": clientSecret,
            }),
        "content-type": "application/json",
      },
      body: body.replaceAll(bearer ?? clientSecret, "[REDACTED]"),
    });
    await response.body?.cancel();
    if (!response.ok) return `HTTP ${response.status}`;
  }
}

function readConfig() {
  const {
    PI_TRACE_URL: url,
    PI_TRACE_TOKEN: bearer,
    PI_TRACE_CLIENT_ID: clientId,
    PI_TRACE_CLIENT_SECRET: clientSecret,
  } = process.env;
  if (url || bearer || clientId || clientSecret)
    return {
      url,
      token: bearer,
      clientId,
      clientSecret,
    };
  for (const dir of ["kitestring", "cf-agent-tracing", "pi-tracing"]) {
    try {
      return JSON.parse(
        readFileSync(homedir() + "/.config/" + dir + "/access.json", "utf8"),
      );
    } catch (error) {
      if (error.code !== "ENOENT")
        throw new Error("Cannot read Pi tracing configuration");
    }
  }
  return {};
}

export function configuration() {
  const config = readConfig();
  const { url, token: bearer, clientId, clientSecret } = config;
  if (!url && !bearer && !clientId && !clientSecret) return;
  const endpoint = URL.canParse(url) ? new URL(url) : null;
  if (
    (bearer !== undefined
      ? typeof bearer !== "string" ||
        !bearer.trim() ||
        !!clientId ||
        !!clientSecret
      : !clientId || !clientSecret) ||
    endpoint?.protocol !== "https:" ||
    endpoint.pathname !== "/v1/traces" ||
    endpoint.username ||
    endpoint.password
  ) {
    throw new Error(
      "Set an HTTPS endpoint ending in /v1/traces and either PI_TRACE_TOKEN or both Access credentials, not both methods.",
    );
  }

  return { url, token: bearer, clientId, clientSecret };
}

export default function tracing(pi) {
  const config = configuration();
  if (!config) return;
  let run;
  // Keep a single trace through automatic retries and queued follow-ups.
  pi.on("agent_start", (_, ctx) => {
    run ??= startRun(ctx.sessionManager.getSessionId(), () =>
      mcpNetworks(pi, ctx),
    );
  });
  pi.on("turn_start", () => {
    run?.turn();
  });
  pi.on("context_with_system", ({ messages }) => {
    run?.context(messages);
  });
  pi.on("message_end", ({ message }) => {
    if (message.role === "assistant") run?.assistant(message);
  });
  pi.on("tool_execution_start", (event) => {
    run?.toolStart(event);
  });
  pi.on("tool_result", (event) => {
    run?.toolResult(event);
  });
  pi.on("tool_execution_end", (event) => {
    run?.toolEnd(event);
  });
  pi.on("agent_settled", async ({ aborted }, ctx) => {
    if (!run) return;
    const spans = run.finish(aborted);
    run = undefined;
    let failure;
    try {
      failure = await sendTrace(config, spans);
    } catch {
      failure = "network error or timeout";
    }
    if (failure) {
      const warning = `Pi trace not exported: ${failure}`;
      if (ctx.hasUI) ctx.ui.notify(warning, "warning");
      else console.error(warning);
    }
  });
}
