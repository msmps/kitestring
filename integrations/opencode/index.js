import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";

const nanos = (ms) => `${ms}000000`;

// Every open project loads its own copy of this plugin. Deriving IDs from
// OpenCode's own lets copies agree on a parent span without talking.
const id = (bytes, ...parts) =>
  createHash("sha256")
    .update(parts.join("\0"))
    .digest("hex")
    .slice(0, bytes * 2);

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

function textOf(content) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .filter((p) => p.type === "text")
    .map((p) => p.text)
    .join("\n");
}

function resultText({ type, value } = {}) {
  if (type === "content") return textOf(value);
  return typeof value === "string" ? value : encode(value);
}

function messageRecord({ role, content }) {
  const parts = [];
  for (const p of content ?? []) {
    if (p.type === "text") parts.push({ type: "text", content: clip(p.text) });
    if (p.type === "tool-call")
      parts.push({
        type: "tool_call",
        id: p.id,
        name: p.name,
        arguments: p.input,
      });
    if (p.type === "tool-result")
      parts.push({
        type: "tool_call_response",
        id: p.id,
        response: clip(resultText(p.result)),
      });
  }
  return parts.length ? { role, parts } : undefined;
}

function requestFields({ system, messages, tools }) {
  const definitions = Object.entries(tools ?? {}).map(([name, tool]) => ({
    type: "function",
    name,
    description: tool.description,
    parameters: tool.input,
  }));
  const all = encode(definitions);

  // Keep the newest history that fits.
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

  return {
    "gen_ai.system_instructions": encode([
      {
        type: "text",
        content: clip(system.map((p) => p.text).join("\n\n"), 128000),
      },
    ]),
    "gen_ai.tool.definitions":
      all.length <= 128000
        ? all
        : encode(definitions.map(({ type, name }) => ({ type, name }))),
    "gen_ai.input.messages": "[" + history.reverse().join(",") + "]",
  };
}

function usageFields(tokens) {
  if (!tokens) return {};
  const { input, output, reasoning, cache } = tokens;
  return {
    "gen_ai.usage.input_tokens": input + cache.read + cache.write,
    "gen_ai.usage.output_tokens": output + reasoning,
    "gen_ai.usage.reasoning.output_tokens": reasoning,
    "gen_ai.usage.cache_read.input_tokens": cache.read,
    "gen_ai.usage.cache_creation.input_tokens": cache.write,
  };
}

function modelFields(model) {
  return {
    "gen_ai.provider.name": model?.providerID,
    "gen_ai.request.model": model?.id,
    "gen_ai.response.model": model?.id,
  };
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

function mcpFields(mcp, result) {
  if (!mcp || result.denied || result.unfinished) return;
  return {
    "gen_ai.tool.type": "extension",
    "mcp.method.name": "tools/call",
    ...mcp.network,
    "cloudflare.mcp.tool.name": mcp.name,
    "cloudflare.mcp.outcome": result.error ? "tool_error" : "success",
    "error.type": result.error ? "tool_error" : undefined,
  };
}

/** Turns OpenCode's hooks and events into one trace per run. */
export function createTracer({ location, send }) {
  const runs = new Map();
  const owned = new Map();
  const requests = new Map();
  // Compaction hooks and ordinary requests can both get ahead of the event stream.
  const compactionRequests = new Map();
  const links = new Map();
  // Tool hooks can run ahead of session events. Match by message and call ID,
  // not by order or the flattened server_tool name.
  const mcp = new Map();
  const servers = new Map();

  function start(sessionID, created) {
    const link = links.get(sessionID);
    const parent = link && !link.used ? link : undefined;
    if (parent) parent.used = true;
    const run = {
      sessionID,
      parent,
      traceId: parent?.traceId ?? id(16, "trace", sessionID, created),
      rootId: id(8, "run", sessionID, created),
      start: created,
      agent: link?.agent ?? "opencode",
      conversation: link?.conversation ?? sessionID,
      spans: [],
      steps: new Map(),
      tools: new Map(),
      names: new Map(),
      executors: new Map(),
    };
    runs.set(sessionID, run);
    return run;
  }

  function span(run, operation, label, fields) {
    const { spanId, since, until, error, parentSpanId, attrs } = fields;
    return {
      traceId: run.traceId,
      spanId,
      parentSpanId,
      name: `${operation} ${label}`,
      kind: operation === "chat" || attrs?.["mcp.method.name"] ? 3 : 1,
      startTimeUnixNano: nanos(since),
      endTimeUnixNano: nanos(Math.max(since, until)),
      attributes: attributes({
        "gen_ai.operation.name": operation,
        "gen_ai.agent.name": run.agent,
        "gen_ai.agent.id": "opencode-local",
        "gen_ai.conversation.id": run.conversation,
        ...attrs,
      }),
      status: { code: error ? 2 : 1, message: error?.slice(0, 500) },
    };
  }

  function takeRequest(sessionID, before) {
    // Hooks run ahead of the event stream, so a newer request may be waiting.
    const waiting = requests.get(sessionID) ?? [];
    const request = waiting.findLast((r) => r.time <= before);
    const later = waiting.filter((r) => r.time > before);
    if (later.length) requests.set(sessionID, later);
    else requests.delete(sessionID);
    return request?.fields;
  }

  function endStep(run, messageID, { created, tokens, finish, error }) {
    const step = run.steps.get(messageID);
    if (!step) return;
    run.steps.delete(messageID);
    const output = messageRecord({ role: "assistant", content: step.content });
    run.spans.push(
      span(run, "chat", step.model.id, {
        spanId: id(8, "chat", messageID, step.since),
        parentSpanId: run.rootId,
        since: step.since,
        until: step.streamed ?? created,
        error,
        attrs: {
          ...step.request,
          "gen_ai.output.messages": encode([
            {
              role: "assistant",
              parts: [],
              ...output,
              finish_reason: finish === "tool-calls" ? "tool_call" : finish,
            },
          ]),
          ...modelFields(step.model),
          ...usageFields(tokens),
        },
      }),
    );
  }

  function recordTool(run, tool, result) {
    const { created, content, error } = result;
    run.spans.push(
      span(run, "execute_tool", tool.name, {
        spanId: tool.spanId,
        parentSpanId: tool.parentSpanId ?? run.rootId,
        since: tool.since,
        until: created,
        error,
        attrs: {
          "gen_ai.tool.name": tool.name,
          "gen_ai.tool.call.id": tool.callID,
          ...mcpFields(tool.mcp, result),
          "gen_ai.tool.call.arguments": tool.args ?? clip(encode(tool.input)),
          "gen_ai.tool.call.result": clip(textOf(content) || error || ""),
        },
      }),
    );
  }

  function endTool(run, callID, result) {
    const tool = run.tools.get(callID);
    if (!tool) return;
    run.tools.delete(callID);
    const calls = mcp.get(run.sessionID);
    tool.mcp = calls?.get(tool.spanId)?.mcp;
    calls?.delete(tool.spanId);
    if (tool.name === "execute") {
      // The hook has a message ID but no parent ID. Don't guess between parallel scripts.
      const parents = run.executors;
      parents.set(
        tool.messageID,
        parents.has(tool.messageID) ? null : tool.spanId,
      );
    }
    recordTool(run, tool, result);
  }

  function endCompaction(run, { created, model, text, tokens, error }) {
    const compaction = run.compaction;
    if (!compaction) return;
    run.compaction = undefined;
    run.spans.push(
      span(run, "chat", model?.id ?? "compaction", {
        spanId: id(8, "compaction", run.sessionID, compaction.since),
        parentSpanId: run.rootId,
        since: compaction.since,
        until: created,
        error,
        attrs: {
          ...compaction.request,
          "gen_ai.output.messages":
            text &&
            encode([
              messageRecord({
                role: "assistant",
                content: [{ type: "text", text }],
              }),
            ]),
          ...modelFields(model),
          ...usageFields(tokens),
        },
      }),
    );
  }

  function finish(run, created, error) {
    const unfinished = {
      created,
      error: error ?? "Run ended first",
      unfinished: true,
    };
    for (const messageID of [...run.steps.keys()])
      endStep(run, messageID, unfinished);
    for (const callID of [...run.tools.keys()])
      endTool(run, callID, unfinished);
    // Code Mode's inner calls have hooks but no session.tool.* events.
    const calls = mcp.get(run.sessionID);
    for (const call of calls?.values() ?? []) {
      if (call.nested && run.executors.has(call.messageID)) {
        call.parentSpanId = run.executors.get(call.messageID);
        recordTool(run, call, call.result ?? unfinished);
      } else if (call.since > created) {
        // The next run's hooks may already have arrived.
        continue;
      }
      calls.delete(call.spanId);
    }
    if (!calls?.size) mcp.delete(run.sessionID);
    endCompaction(run, unfinished);
    runs.delete(run.sessionID);
    const mine = owned.get(run.sessionID);
    owned.delete(run.sessionID);
    if (!mine) return;

    // Agents uses the first span as the summary root when timestamps tie.
    const spans = [
      span(run, "invoke_agent", run.agent, {
        spanId: run.rootId,
        parentSpanId: run.parent?.spanId,
        since: run.start,
        until: created,
        error,
      }),
      ...run.spans,
    ];
    // Subagents run in the background, so the parent may have been sent already.
    const parent = run.parent && runs.get(run.parent.sessionID);
    if (parent?.traceId === run.traceId && owned.get(parent.sessionID))
      parent.spans.push(...spans);
    else send(spans);
  }

  return {
    get active() {
      return runs.size > 0;
    },

    mcpServers(entries) {
      servers.clear();
      for (const [alias, config] of entries) {
        const namespace = alias.replace(/[^a-zA-Z0-9_-]/g, "_");
        // An unknown transport is still MCP. A colliding namespace is ambiguous.
        servers.set(
          namespace,
          servers.has(namespace) ? null : (mcpNetwork(config) ?? {}),
        );
      }
    },

    toolStart(event) {
      const { sessionID, messageID, id: callID, info, codemode } = event;
      const network = servers.get(info?.options?.namespace);
      if (!network || !info.name) return;
      const spanId = id(8, "tool", messageID, callID);
      if (!mcp.has(sessionID)) mcp.set(sessionID, new Map());
      mcp.get(sessionID).set(spanId, {
        mcp: { network, name: info.name },
        name: event.tool,
        spanId,
        messageID,
        callID,
        nested: codemode,
        since: Date.now(),
        args: codemode ? clip(encode(event.input)) : undefined,
      });
    },

    toolEnd({ sessionID, messageID, id: callID, status, result, error }) {
      const calls = mcp.get(sessionID);
      const call = calls?.get(id(8, "tool", messageID, callID));
      if (!call?.nested) return;
      call.result = {
        created: Date.now(),
        content: clip(textOf(result?.content)),
        error:
          status === "completed"
            ? undefined
            : clip(error?.message || "Tool failed"),
        denied: [
          "Permission.BlockedError",
          "Permission.CorrectedError",
        ].includes(error?.error?._tag),
      };
    },

    /** Hooks only run in the project that owns the session. */
    request(event, compaction = false) {
      owned.set(event.sessionID, true);
      const time = Date.now();
      const fields = requestFields(event);
      if (compaction) {
        const run = runs.get(event.sessionID);
        if (run?.compaction) run.compaction.request = fields;
        else compactionRequests.set(event.sessionID, fields);
        return;
      }
      const waiting = requests.get(event.sessionID) ?? [];
      requests.set(event.sessionID, [...waiting, { time, fields }]);
    },

    event({ type, created, data, location: from }) {
      const sessionID = data?.sessionID;
      if (!sessionID || !type.startsWith("session.")) return;
      // Events reach every open project. The latest location wins, as sessions can move.
      if (from)
        owned.set(
          sessionID,
          from.directory === location.directory &&
            from.workspaceID === location.workspaceID,
        );

      const active = () => runs.get(sessionID) ?? start(sessionID, created);
      const run = runs.get(sessionID);
      switch (type) {
        case "session.execution.started":
          if (!run) start(sessionID, created);
          break;
        case "session.step.started":
          active().steps.set(data.assistantMessageID, {
            since: data.started,
            model: data.model,
            request: takeRequest(sessionID, data.started),
            content: [],
          });
          break;
        case "session.text.ended":
          run?.steps
            .get(data.assistantMessageID)
            ?.content.push({ type: "text", text: data.text });
          break;
        case "session.step.streamed": {
          const step = run?.steps.get(data.assistantMessageID);
          if (step) step.streamed = created;
          break;
        }
        case "session.step.ended":
        case "session.step.failed":
        case "session.retry.scheduled":
          if (run)
            endStep(run, data.assistantMessageID, {
              ...data,
              created,
              error: data.error?.message,
            });
          break;
        case "session.tool.input.started":
          active().names.set(data.id, data.name);
          break;
        case "session.tool.called": {
          const run = active();
          const name = run.names.get(data.id) ?? "tool";
          run.names.delete(data.id);
          run.tools.set(data.id, {
            name,
            callID: data.id,
            messageID: data.assistantMessageID,
            input: data.input,
            since: created,
            spanId: id(8, "tool", data.assistantMessageID, data.id),
          });
          run.steps.get(data.assistantMessageID)?.content.push({
            type: "tool-call",
            id: data.id,
            name,
            input: data.input,
          });
          break;
        }
        case "session.tool.progress": {
          const tool = run?.tools.get(data.id);
          const child = data.metadata?.sessionID;
          if (tool?.name !== "subagent" || typeof child !== "string") break;
          if (links.get(child)?.spanId === tool.spanId) break;
          links.set(child, {
            sessionID,
            traceId: run.traceId,
            spanId: tool.spanId,
            conversation: run.conversation,
            agent: `opencode/${tool.input?.agent ?? "subagent"}`,
          });
          break;
        }
        case "session.tool.success":
        case "session.tool.failed":
          if (run)
            endTool(run, data.id, {
              ...data,
              denied: data.error?.type === "permission.rejected",
              created,
              error: data.error?.message,
            });
          break;
        case "session.compaction.started": {
          const alone = !run;
          const compacting = active();
          compacting.compaction = {
            since: created,
            alone,
            request: compactionRequests.get(sessionID),
          };
          compactionRequests.delete(sessionID);
          break;
        }
        case "session.compaction.ended":
        case "session.compaction.failed": {
          if (!run?.compaction) break;
          const { alone } = run.compaction;
          const error = data.error?.message;
          endCompaction(run, { ...data, created, error });
          if (alone) finish(run, created, error);
          break;
        }
        case "session.execution.succeeded":
          if (run) finish(run, created);
          break;
        case "session.execution.failed":
          if (run) finish(run, created, data.error.message);
          break;
        case "session.execution.interrupted":
          if (run) finish(run, created, `Interrupted: ${data.reason}`);
          break;
        case "session.deleted":
          if (run) finish(run, created, "Session deleted");
          for (const map of [owned, requests, compactionRequests, links, mcp])
            map.delete(sessionID);
          break;
      }
    },

    close() {
      // Finish subagents first so they can join a parent that is still open.
      for (const run of [...runs.values()].reverse())
        finish(run, Date.now(), "OpenCode closed");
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
          resource: { attributes: attributes({ "service.name": "opencode" }) },
          scopeSpans: [{ scope: { name: "kitestring" }, spans: batch }],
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
    KITESTRING_URL: url,
    KITESTRING_TOKEN: token,
    KITESTRING_CLIENT_ID: clientId,
    KITESTRING_CLIENT_SECRET: clientSecret,
  } = process.env;
  if (url || token || clientId || clientSecret)
    return { url, token, clientId, clientSecret };
  for (const dir of ["kitestring", "cf-agent-tracing", "pi-tracing"]) {
    try {
      return JSON.parse(
        readFileSync(homedir() + "/.config/" + dir + "/access.json", "utf8"),
      );
    } catch (error) {
      if (error.code !== "ENOENT")
        throw new Error("Cannot read Kitestring configuration");
    }
  }
  return {};
}

export function configuration() {
  const { url, token, clientId, clientSecret } = readConfig();
  if (!url && !token && !clientId && !clientSecret) return;
  const endpoint = URL.canParse(url) ? new URL(url) : null;
  if (
    (token !== undefined
      ? typeof token !== "string" ||
        !token.trim() ||
        !!clientId ||
        !!clientSecret
      : !clientId || !clientSecret) ||
    endpoint?.protocol !== "https:" ||
    endpoint.pathname !== "/v1/traces" ||
    endpoint.username ||
    endpoint.password
  ) {
    throw new Error(
      "Set an HTTPS endpoint ending in /v1/traces and either KITESTRING_TOKEN or both Access credentials, not both methods.",
    );
  }
  return { url, token, clientId, clientSecret };
}

export default {
  id: "userzero.kitestring",
  async setup(ctx) {
    const config = configuration();
    if (!config) return;

    const warn = (reason) =>
      console.error(`Kitestring trace not exported: ${reason}`);
    const sending = new Set();
    const tracer = createTracer({
      location: ctx.location,
      send(spans) {
        const sent = sendTrace(config, spans)
          .then((failure) => failure && warn(failure))
          .catch(() => warn("network error or timeout"))
          .finally(() => sending.delete(sent));
        sending.add(sent);
      },
    });
    // Tracing must never break a session.
    const safely = (fn) => {
      try {
        fn();
      } catch {
        warn("unexpected OpenCode data");
      }
    };

    await ctx.session.hook("context", (event) =>
      safely(() => tracer.request(event)),
    );
    await ctx.session.hook("compaction", (event) =>
      safely(() => tracer.request(event, true)),
    );
    if (ctx.mcp?.transform && ctx.tool?.hook) {
      await ctx.mcp.transform((editor) =>
        safely(() => tracer.mcpServers(editor.list())),
      );
      await ctx.tool.hook("execute.before", (event) =>
        safely(() => tracer.toolStart(event)),
      );
      await ctx.tool.hook("execute.after", (event) =>
        safely(() => tracer.toolEnd(event)),
      );
    }
    const stop = new AbortController();
    const listening = (async () => {
      for await (const event of ctx.event.subscribe({ signal: stop.signal }))
        safely(() => tracer.event(event));
    })().catch(() => {
      if (!stop.signal.aborted) warn("event stream ended");
    });

    return async () => {
      const moment = () => new Promise((done) => setTimeout(done, 100));
      // The last events can trail the shutdown.
      if (tracer.active) await moment();
      stop.abort();
      await Promise.race([listening, moment()]);
      safely(() => tracer.close());
      await Promise.all(sending);
    };
  },
};
