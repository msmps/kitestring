import { createHash } from "node:crypto";
import { subagentTurn } from "./transcript.mjs";

const id = (...parts) =>
  createHash("sha256").update(parts.join("\0")).digest("hex");
const clip = (s) => (s.length > 64000 ? s.slice(0, 64000) + "…[truncated]" : s);
const text = (content) =>
  typeof content === "string"
    ? content
    : (content ?? [])
        .filter((p) => p.type === "text")
        .map((p) => p.text)
        .join("\n");

export function attributes(fields) {
  return Object.entries(fields)
    .filter(([, v]) => v != null)
    .map(([key, v]) => ({
      key,
      value:
        typeof v === "number" ? { intValue: String(v) } : { stringValue: v },
    }));
}

function mcpTool(name) {
  if (typeof name !== "string" || !name.startsWith("mcp__")) return;
  const [, server, tool, extra] = name.split("__");
  if (server && tool && extra === undefined) return { server, tool };
}

function parts(content) {
  if (typeof content === "string")
    return [{ type: "text", content: clip(content) }];
  const result = [];
  for (const p of content ?? []) {
    if (p.type === "text") result.push({ type: "text", content: clip(p.text) });
    if (p.type === "tool_use") {
      const args = p.input ?? {};
      result.push({
        type: "tool_call",
        id: p.id,
        name: p.name,
        arguments: JSON.stringify(args).length > 64000 ? "[truncated]" : args,
      });
    }
    if (p.type === "tool_result")
      result.push({
        type: "tool_call_response",
        id: p.tool_use_id,
        response: clip(text(p.content)),
      });
  }
  return result;
}

// Limit the encoded message, not the JSON string: clipping the latter
// would leave Cloudflare with unparseable arguments or message parts.
function message(role, content, finish_reason) {
  const parts = [];
  let remaining = 192000;
  for (const part of content) {
    remaining -= Buffer.byteLength(JSON.stringify(part));
    if (remaining < 0) {
      parts.push({ type: "text", content: "…[truncated]" });
      break;
    }
    parts.push(part);
  }
  return JSON.stringify({ role, parts, finish_reason });
}

function usageFields(usage) {
  if (!usage) return {};
  const read = usage.cache_read_input_tokens ?? 0;
  const write = usage.cache_creation_input_tokens ?? 0;
  return {
    "gen_ai.usage.input_tokens": (usage.input_tokens ?? 0) + read + write,
    "gen_ai.usage.output_tokens": usage.output_tokens,
    "gen_ai.usage.cache_read.input_tokens": read,
    "gen_ai.usage.cache_creation.input_tokens": write,
  };
}

// A streamed response can span many assistant rows, interleaved with tool
// results. Claude repeats usage on each block. Count it once per message.
function operations(rows) {
  const requests = new Map();
  const chats = new Map();
  const tools = new Map();
  const history = [];
  let historyBytes = 0;
  let previous = Date.parse(rows[0].timestamp);
  for (const row of rows) {
    const time = Date.parse(row.timestamp);
    if (row.type === "api-request") {
      requests.set(row.id, time);
      continue;
    }
    const m = row.message;
    const content = parts(m.content);
    const blocks = Array.isArray(m.content) ? m.content : [];
    if (row.type === "assistant") {
      if (row.isApiErrorMessage || !m.id || m.model === "<synthetic>") continue;
      const chat = chats.get(m.id) ?? {
        start: requests.get(row.requestRef) ?? previous,
        input: "[" + history.join(",") + "]",
        output: [],
      };
      chat.end = time;
      chat.message = m;
      chat.requestedModel = row.requestedModel;
      chat.output.push(...content);
      chats.set(m.id, chat);
      for (const call of blocks) {
        if (call.type === "tool_use") tools.set(call.id, { call, start: time });
      }
    } else {
      for (const part of blocks) {
        if (part.type !== "tool_result") continue;
        const tool = tools.get(part.tool_use_id);
        if (tool)
          Object.assign(tool, {
            result: part,
            end: time,
            detail: row.toolUseResult,
            denied:
              row.toolDenialKind ||
              row.toolRefusal ||
              row.permissionDecision?.decision === "reject",
          });
      }
    }
    if (content.length) {
      const item = message(row.type, content);
      history.push(item);
      historyBytes += Buffer.byteLength(item);
      while (history.length > 1 && historyBytes > 192000)
        historyBytes -= Buffer.byteLength(history.shift());
    }
    previous = time;
  }
  return { chats, tools };
}

export function buildTrace(event, rows, now = Date.now(), loadNetworks) {
  let networks;
  const traceId = id("claude-code", event.session_id, event.prompt_id).slice(
    0,
    32,
  );
  const spans = [];
  const seen = new Set();
  // Print mode may exit on an API error without firing StopFailure.
  // For these terminal errors only, let SessionEnd own the export.
  const last = rows.at(-1);
  const printError =
    last.entrypoint === "sdk-cli" && last.isApiErrorMessage === true;
  if ((event.hook_event_name === "SessionEnd") !== printError) return [];
  const failed = printError || event.hook_event_name === "StopFailure";
  const interrupted = event.hook_event_name === "Interrupt";

  function agent(turn, name, parent, agentId) {
    const main = !parent;
    const end = main && !printError ? now : Date.parse(turn.at(-1).timestamp);
    const spanId = (type, key) => id(traceId, agentId, type, key).slice(0, 16);
    let root;
    function span(type, label, key, start, finish, fields, error) {
      const spanIdValue = spanId(type, key);
      spans.push({
        traceId,
        spanId: spanIdValue,
        parentSpanId: type === "invoke_agent" ? parent : root,
        name: type + " " + label,
        kind: type === "chat" || fields["mcp.method.name"] ? 3 : 1,
        startTimeUnixNano: String(start) + "000000",
        endTimeUnixNano: String(Math.max(start, finish)) + "000000",
        attributes: attributes({
          "gen_ai.operation.name": type,
          "gen_ai.agent.name": name,
          "gen_ai.agent.id": agentId,
          "gen_ai.conversation.id": event.session_id,
          ...fields,
        }),
        status: error
          ? { code: 2, message: error.slice(0, 500) }
          : { code: interrupted && main && type === "invoke_agent" ? 0 : 1 },
      });
      return spanIdValue;
    }

    const { chats, tools } = operations(turn);
    const failure =
      main && failed
        ? event.error || last.apiErrorType || "API error"
        : undefined;
    const error = failure && (event.error_details || failure);
    root = span(
      "invoke_agent",
      name,
      name,
      Date.parse(turn[0].timestamp),
      end,
      {
        "claude_code.prompt_id": event.prompt_id,
        "claude_code.outcome":
          main && interrupted ? "interrupted" : error ? "error" : "completed",
        "error.type": failure,
        "gen_ai.input.messages":
          "[" + message("user", parts(turn[0].message.content)) + "]",
        "gen_ai.output.messages":
          main && event.last_assistant_message && !failed
            ? "[" +
              message("assistant", parts(event.last_assistant_message)) +
              "]"
            : undefined,
      },
      error,
    );

    for (const {
      message: m,
      start,
      end: finish,
      input,
      output,
      requestedModel,
    } of chats.values()) {
      const reason =
        { tool_use: "tool_call", end_turn: "stop", max_tokens: "length" }[
          m.stop_reason
        ] ?? m.stop_reason;
      span("chat", m.model, m.id, start, finish, {
        "gen_ai.provider.name": "anthropic",
        "gen_ai.request.model": requestedModel ?? m.model,
        "gen_ai.response.model": m.model,
        "gen_ai.response.id": m.id,
        "gen_ai.input.messages": input,
        "gen_ai.output.messages":
          "[" + message("assistant", output, reason) + "]",
        ...usageFields(m.usage),
      });
    }
    if (failure) {
      const request = turn.findLast((row) => row.type === "api-request");
      const model = request?.params?.model;
      if (model && !turn.some((row) => row.requestRef === request.id)) {
        span(
          "chat",
          model,
          request.id,
          Date.parse(request.timestamp),
          end,
          {
            "gen_ai.provider.name": "anthropic",
            "gen_ai.request.model": model,
            "error.type": failure,
          },
          error,
        );
      }
    }
    for (const tool of tools.values()) {
      const { call, start, end: finish, result, detail } = tool;
      const value = clip(text(result?.content));
      const mcp = result && !tool.denied && mcpTool(call.name);
      if (mcp) networks ??= loadNetworks?.();
      const toolId = span(
        "execute_tool",
        call.name,
        call.id,
        start,
        finish ?? end,
        {
          "gen_ai.tool.name": call.name,
          "gen_ai.tool.call.id": call.id,
          "gen_ai.tool.call.arguments": clip(JSON.stringify(call.input ?? {})),
          "gen_ai.tool.call.result": value,
          ...(mcp && {
            "gen_ai.tool.type": "extension",
            "mcp.method.name": "tools/call",
            "cloudflare.mcp.tool.name": mcp.tool,
            "cloudflare.mcp.outcome": result.is_error
              ? "tool_error"
              : "success",
            "error.type": result.is_error ? "tool_error" : undefined,
            ...networks?.get(mcp.server),
          }),
        },
        !result
          ? "Turn ended before tool result"
          : result.is_error
            ? value || "Tool failed"
            : undefined,
      );

      if (
        !["Agent", "Task"].includes(call.name) ||
        detail?.status !== "completed" ||
        !detail.agentId ||
        seen.has(detail.agentId)
      )
        continue;
      seen.add(detail.agentId);
      const child = subagentTurn(event, detail.agentId);
      if (child)
        agent(
          child,
          "claude-code/" +
            (detail.agentType || call.input?.subagent_type || "agent"),
          toolId,
          detail.agentId,
        );
    }
  }
  agent(rows, "claude-code", undefined, "claude-code-local");
  return spans;
}
