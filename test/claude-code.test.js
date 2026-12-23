import test from "node:test";
import assert from "node:assert/strict";
import { timingSafeEqual } from "node:crypto";
import {
  appendFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import worker from "../src/worker.js";
import {
  configuration,
  sendTrace,
  mcpNetworks,
} from "../integrations/claude-code/hook.mjs";
import { currentTurn } from "../integrations/claude-code/transcript.mjs";
import { buildTrace } from "../integrations/claude-code/trace.mjs";

const url = "https://proxy.invalid/v1/traces";
const token = "fixture-only-write-key";
const start = Date.parse("2026-04-01T12:00:00Z");
const text = (text) => ({ type: "text", text });
const call = (id, name = "Read") => ({
  type: "tool_use",
  id,
  name,
  input: { file_path: "fruit.txt" },
});
const result = (id, content, is_error = false) => ({
  type: "tool_result",
  tool_use_id: id,
  content,
  is_error,
});
const row = (type, ms, fields) => ({
  type,
  sessionId: "session",
  timestamp: new Date(start + ms).toISOString(),
  ...fields,
});
const user = (ms, content, fields) =>
  row("user", ms, { promptId: "prompt", message: { content }, ...fields });
const request = (ms, id) =>
  row("api-request", ms, { id, params: { model: "claude-test" } });
const reply = (ms, id, block, stop = "end_turn") =>
  row("assistant", ms, {
    requestRef: id + "-ref",
    message: {
      id,
      model: "claude-test",
      content: [block],
      stop_reason: stop,
      usage: {
        input_tokens: 3,
        cache_creation_input_tokens: 5,
        cache_read_input_tokens: 7,
        output_tokens: 11,
      },
    },
  });
const attrs = (span) =>
  Object.fromEntries(
    span.attributes.map(({ key, value }) => [
      key,
      value.stringValue ?? Number(value.intValue),
    ]),
  );
const lines = (rows) => rows.map((r) => JSON.stringify(r) + "\n").join("");

function fixture(t, rows = []) {
  const home = mkdtempSync(join(tmpdir(), "kitestring-claude-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const event = {
    hook_event_name: "Stop",
    session_id: "session",
    prompt_id: "prompt",
    transcript_path: join(home, "session.jsonl"),
    last_assistant_message: "done",
  };
  writeFileSync(event.transcript_path, lines(rows));
  return { home, event };
}

test("Claude Code identifies MCP tools without exporting MCP metadata or rejected calls as requests", async (t) => {
  const tool = "mcp__fruit_box__get_fruit";
  const { home, event } = fixture(t, [
    user(0, "fruit"),
    reply(1, "first", call("a", tool), "tool_use"),
    user(2, [result("a", "pear")], { mcpMeta: { _meta: "PRIVATE" } }),
    reply(3, "second", call("b", tool), "tool_use"),
    user(4, [result("b", "denied", true)], {
      permissionDecision: { decision: "reject" },
    }),
    reply(5, "third", call("c", "mcp__lookup"), "tool_use"),
    user(6, [result("c", "ordinary")]),
    reply(7, "fourth", call("d", tool), "tool_use"),
    user(8, [result("d", "no such fruit", true)]),
    reply(9, "last", text("done")),
  ]);
  const http = {
    url: "http://fruit.example/PRIVATE?secret=PRIVATE",
    headers: { X: "PRIVATE" },
  };
  writeFileSync(
    join(home, ".claude.json"),
    JSON.stringify({
      mcpServers: {
        fruit_box: { command: "PRIVATE" },
        pipe: http,
        unknown: { url: "https://${HOST}/mcp" },
      },
      projects: { [home]: { mcpServers: { fruit_box: http } } },
    }),
  );
  writeFileSync(
    join(home, ".mcp.json"),
    JSON.stringify({
      mcpServers: {
        fruit_box: { url: "https://wrong.invalid" },
        pipe: { command: "PRIVATE" },
      },
    }),
  );
  const map = mcpNetworks(home, home);
  assert.deepEqual(map.get("pipe"), { "network.transport": "pipe" });
  assert.equal(map.get("unknown"), undefined);
  const spans = buildTrace(
    event,
    await currentTurn(event),
    start + 10,
    () => map,
  );
  const tools = spans.filter((s) => s.name.startsWith("execute_tool "));
  assert.equal(tools.length, 4);
  const [ok, denied, other, bad] = tools;
  assert.equal(ok.kind, 3);
  assert.equal(attrs(ok)["server.address"], "fruit.example");
  assert.equal(attrs(ok)["server.port"], 80);
  assert.equal(attrs(ok)["network.protocol.name"], "http");
  assert.equal(attrs(ok)["network.transport"], "tcp");
  assert.equal(attrs(ok)["gen_ai.tool.type"], "extension");
  assert.equal(attrs(ok)["gen_ai.tool.name"], tool);
  assert.equal(attrs(ok)["mcp.method.name"], "tools/call");
  assert.equal(attrs(ok)["cloudflare.mcp.tool.name"], "get_fruit");
  assert.equal(attrs(ok)["cloudflare.mcp.outcome"], "success");
  assert.equal(denied.status.code, 2);
  assert.equal(attrs(denied)["mcp.method.name"], undefined);
  assert.equal(attrs(bad)["cloudflare.mcp.outcome"], "tool_error");
  assert.equal(attrs(bad)["error.type"], "tool_error");
  assert.equal(attrs(other)["mcp.method.name"], undefined);
  assert.doesNotMatch(
    JSON.stringify(spans),
    /PRIVATE|jsonrpc|cloudflare\.mcp\.server\./,
  );
});

test("resumed prompts share a session but never replay earlier turns", async (t) => {
  const { event } = fixture(t, [
    user(0, "old private text", { promptId: "previous" }),
    reply(1, "old", text("old private answer")),
    user(2, "new prompt"),
    row("attachment", 3, { content: "private attachment" }),
    row("assistant", 4, {
      sessionId: "other",
      message: { id: "other", content: "private" },
    }),
    reply(5, "new", text("done")),
  ]);
  const turn = await currentTurn(event);
  const spans = buildTrace(event, turn, start + 6);
  assert.deepEqual(
    spans.map((s) => s.name),
    ["invoke_agent claude-code", "chat claude-test"],
  );
  assert.doesNotMatch(JSON.stringify(spans), /private/);
  assert.match(attrs(spans[1])["gen_ai.input.messages"], /new prompt/);
  assert.equal(spans[1].parentSpanId, spans[0].spanId);
  assert.equal(spans[0].startTimeUnixNano, String(start + 2) + "000000");
  assert.equal(spans[0].parentSpanId, undefined);
  assert.match(spans[0].traceId, /^[a-f0-9]{32}$/);
  assert.match(spans[0].spanId, /^[a-f0-9]{16}$/);
  const next = { ...event, prompt_id: "next" };
  appendFileSync(
    event.transcript_path,
    lines([
      user(7, "again", { promptId: "next" }),
      reply(8, "b", text("done")),
    ]),
  );
  const [second] = buildTrace(next, await currentTurn(next));
  assert.notEqual(spans[0].traceId, second.traceId);
  assert.equal(attrs(second)["gen_ai.conversation.id"], "session");
  assert.equal(
    await currentTurn({ ...next, hook_event_name: "SessionEnd" }),
    undefined,
  );
  assert.equal(await currentTurn(event), undefined);
});

test("stream blocks with interleaved tools count usage once and preserve request timing", async (t) => {
  const { event } = fixture(t, [
    user(0, [
      text("read fruit"),
      { type: "image", source: { data: "excluded-image" } },
    ]),
    request(10, "a-ref"),
    reply(
      15,
      "a",
      { type: "thinking", thinking: "excluded-thinking" },
      "tool_use",
    ),
    reply(20, "a", text("checking"), "tool_use"),
    reply(30, "a", call("a1"), "tool_use"),
    user(33, [
      result("a1", [text("pear"), { type: "image", data: "excluded-output" }]),
    ]),
    reply(40, "a", call("a2"), "tool_use"),
    user(44, [result("a2", "file not found", true)]),
    request(50, "b-ref"),
    reply(60, "b", text("done")),
  ]);
  const spans = buildTrace(event, await currentTurn(event), start + 64);
  const [root, a, b, first, second] = spans;
  assert.equal(spans.length, 5);
  assert.ok(
    spans
      .slice(1)
      .every(
        (s) => s.parentSpanId === root.spanId && s.traceId === root.traceId,
      ),
  );
  assert.equal(new Set(spans.map((s) => s.spanId)).size, spans.length);
  assert.equal(a.startTimeUnixNano, String(start + 10) + "000000");
  assert.equal(a.endTimeUnixNano, String(start + 40) + "000000");
  assert.equal(attrs(a)["gen_ai.usage.input_tokens"], 15);
  assert.equal(attrs(a)["gen_ai.usage.output_tokens"], 11);
  assert.equal(attrs(a)["gen_ai.usage.cache_read.input_tokens"], 7);
  const [out] = JSON.parse(attrs(a)["gen_ai.output.messages"]);
  assert.deepEqual(
    out.parts.map((p) => p.type),
    ["text", "tool_call", "tool_call"],
  );
  assert.equal(out.finish_reason, "tool_call");
  assert.doesNotMatch(JSON.stringify(spans), /excluded/);
  assert.match(attrs(b)["gen_ai.input.messages"], /pear/);
  assert.equal(attrs(first)["gen_ai.tool.call.result"], "pear");
  assert.equal(
    JSON.parse(attrs(first)["gen_ai.tool.call.arguments"]).file_path,
    "fruit.txt",
  );
  assert.equal(first.startTimeUnixNano, String(start + 30) + "000000");
  assert.equal(first.endTimeUnixNano, String(start + 33) + "000000");
  assert.deepEqual(second.status, { code: 2, message: "file not found" });
  assert.equal(root.status.code, 1);
});

test("only a matching completed subagent nests under the tool that started it", async (t) => {
  const { event, home } = fixture(t, [
    user(0, "delegate"),
    reply(2, "a", call("one", "Agent"), "tool_use"),
    user(10, [result("one", "pear")], {
      toolUseResult: {
        agentId: "child",
        agentType: "Explore",
        status: "completed",
      },
    }),
    reply(13, "b", text("done")),
  ]);
  const dir = join(home, "session", "subagents");
  mkdirSync(dir, { recursive: true });
  const path = join(dir, "agent-child.jsonl");
  const rows = await currentTurn(event);
  const trace = () => buildTrace(event, rows, start + 15);
  assert.equal(trace().length, 4);
  const child = [
    user(3, "read"),
    reply(4, "a", call("one"), "tool_use"),
    user(6, [result("one", "pear")]),
    reply(8, "b", text("pear")),
  ].map((r) => ({ ...r, agentId: "child", isSidechain: true }));
  writeFileSync(path, lines(child));
  const spans = trace();
  const agent = spans.find(
    (s) => s.name === "invoke_agent claude-code/Explore",
  );
  assert.equal(spans.length, 8);
  assert.equal(new Set(spans.map((s) => s.spanId)).size, 8);
  assert.equal(
    agent.parentSpanId,
    spans.find((s) => s.name === "execute_tool Agent").spanId,
  );
  assert.equal(
    spans.find((s) => s.name === "execute_tool Read").parentSpanId,
    agent.spanId,
  );
  assert.ok(spans.every((s) => s.traceId === spans[0].traceId));
  writeFileSync(
    path,
    lines(child.map((r) => ({ ...r, promptId: "unrelated" }))),
  );
  assert.equal(trace().length, 4);
});

test("an interrupted turn is distinct from a model failure and preserves unfinished tools", async (t) => {
  const { event } = fixture(t, [
    user(0, "try"),
    reply(5, "x", call("a"), "tool_use"),
  ]);
  event.hook_event_name = "Interrupt";
  delete event.last_assistant_message;
  const spans = buildTrace(event, await currentTurn(event), start + 7);
  assert.equal(attrs(spans[0])["claude_code.outcome"], "interrupted");
  assert.equal(spans[0].status.code, 0);
  assert.equal(spans.at(-1).status.code, 2);
  assert.equal(spans.at(-1).endTimeUnixNano, String(start + 7) + "000000");
});

test("API failure marks the last request, without counting a synthetic reply or exporting twice", async (t) => {
  const failure = {
    ...reply(5, "fake", text("synthetic-error")),
    isApiErrorMessage: true,
    apiErrorType: "invalid_request_error",
  };
  const { event } = fixture(t, [
    user(0, "try"),
    request(2, "attempt"),
    failure,
  ]);
  event.hook_event_name = "StopFailure";
  event.error = "invalid_request";
  const spans = buildTrace(event, await currentTurn(event), start + 7);
  assert.deepEqual(
    spans.map((s) => s.status.code),
    [2, 2],
  );
  assert.equal(attrs(spans[1])["error.type"], event.error);
  assert.doesNotMatch(JSON.stringify(spans), /synthetic-error/);
  writeFileSync(
    event.transcript_path,
    lines([
      user(0, "try"),
      request(2, "attempt"),
      { ...failure, entrypoint: "sdk-cli" },
    ]),
  );
  assert.deepEqual(buildTrace(event, await currentTurn(event)), []);
  const exit = { ...event, hook_event_name: "SessionEnd" };
  delete exit.error;
  const [root, chat] = buildTrace(exit, await currentTurn(exit));
  assert.equal(root.status.code, 2);
  assert.equal(attrs(chat)["error.type"], "invalid_request_error");
});

test("a partially flushed transcript is retried across UTF-8 chunk boundaries", async (t) => {
  const { event } = fixture(t, [
    user(0, "read"),
    reply(2, "a", call("x"), "tool_use"),
  ]);
  const data = lines([
    user(4, [result("x", "🍐".repeat(40000))]),
    reply(7, "b", text("done")),
  ]);
  appendFileSync(event.transcript_path, data.slice(0, 8));
  const pending = currentTurn(event);
  appendFileSync(event.transcript_path, data.slice(8));
  const spans = buildTrace(event, await pending);
  assert.equal(spans.length, 4);
  assert.doesNotMatch(JSON.stringify(spans), /�/);
  assert.match(
    attrs(spans.at(-1))["gen_ai.tool.call.result"],
    /🍐…\[truncated\]$/,
  );
});

test("configuration stays idle without credentials and never mixes methods or sources", (t) => {
  const { home } = fixture(t);
  const config = (env = {}) => configuration(env, home);
  assert.equal(config(), undefined);
  const dir = join(home, ".config", "kitestring");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "access.json"), JSON.stringify({ url, token }), {
    mode: 0o600,
  });
  assert.equal(config().token, token);
  const access = {
    KITESTRING_URL: url,
    KITESTRING_CLIENT_ID: "example",
    KITESTRING_CLIENT_SECRET: "example-secret",
  };
  assert.equal(config(access).token, undefined);
  for (const env of [
    { KITESTRING_URL: url },
    { KITESTRING_TOKEN: "" },
    { ...access, KITESTRING_TOKEN: token },
    { ...access, KITESTRING_CLIENT_SECRET: "" },
  ])
    assert.throws(() => config(env));
  for (const bad of [
    "http://proxy.invalid/v1/traces",
    url + "/wrong",
    url + "?key=bad",
    "https://user@proxy.invalid/v1/traces",
  ]) {
    assert.throws(() => config({ ...access, KITESTRING_URL: bad }));
  }
});

test("the Worker accepts authenticated OTLP batches, with the root first and secrets removed", async (t) => {
  const { event } = fixture(t, [user(0, token), reply(1, "a", text("done"))]);
  const spans = buildTrace(event, await currentTurn(event));
  const received = [];
  const env = {
    AUTH_MODE: "bearer",
    TRACE_TOKEN: token,
    OTLP: {
      ingest(raw, { contentType }) {
        assert.equal(contentType, "application/json");
        assert.ok(
          !raw.includes(token) && Buffer.byteLength(raw) < 4 * 1024 * 1024,
        );
        received.push(JSON.parse(raw).resourceSpans[0]);
        return { ok: true };
      },
    },
  };
  Object.defineProperty(crypto.subtle, "timingSafeEqual", {
    value: timingSafeEqual,
    configurable: true,
  });
  t.after(() => delete crypto.subtle.timingSafeEqual);
  t.mock.method(globalThis, "fetch", async (url, init) => {
    assert.equal(init.redirect, "error");
    return worker.fetch(new Request(url, init), env);
  });
  assert.equal(await sendTrace({ url, token: "wrong" }, spans), 401);
  assert.equal(received.length, 0);
  const large = Array.from({ length: 65 }, (_, i) => ({
    ...spans[1],
    spanId: String(i + 1).padStart(16, "0"),
    attributes: [
      {
        key: "gen_ai.tool.call.result",
        value: { stringValue: "x".repeat(64000) },
      },
    ],
  }));
  assert.equal(
    await sendTrace({ url, token }, [...spans, ...large]),
    undefined,
  );
  assert.equal(received.length, 2);
  assert.equal(attrs(received[0].resource)["service.name"], "claude-code");
  assert.equal(
    received[0].scopeSpans[0].spans[0].name,
    "invoke_agent claude-code",
  );
  assert.equal(received.flatMap((r) => r.scopeSpans[0].spans).length, 67);
});

test("Access export uses only service credentials and stops on the first rejection", async (t) => {
  const clientSecret = "fixture-access-secret";
  const send = t.mock.method(globalThis, "fetch", async (url, init) => {
    const headers = new Headers(init.headers);
    assert.ok(!headers.has("authorization"));
    assert.equal(headers.get("CF-Access-Client-Id"), "fixture-id");
    assert.equal(headers.get("CF-Access-Client-Secret"), clientSecret);
    assert.ok(!init.body.includes(clientSecret));
    return new Response(null, { status: 403 });
  });
  assert.equal(
    await sendTrace({ url, clientId: "fixture-id", clientSecret }, [
      { name: clientSecret },
    ]),
    403,
  );
  assert.equal(send.mock.callCount(), 1);
});

test("the marketplace ships standalone non-blocking hooks, even with invalid configuration", (t) => {
  const { event, home } = fixture(t, [user(0, "not for logs")]);
  const read = (path) => JSON.parse(readFileSync(path, "utf8"));
  const market = read(".claude-plugin/marketplace.json");
  const plugin = market.plugins.find((p) => p.name === "kitestring");
  const root = plugin.source;
  assert.equal(read(root + "/.claude-plugin/plugin.json").name, plugin.name);
  const { hooks } = read(root + "/hooks/hooks.json");
  assert.deepEqual(Object.keys(hooks).sort(), [
    "Interrupt",
    "SessionEnd",
    "Stop",
    "StopFailure",
  ]);
  for (const [entry] of Object.values(hooks)) {
    assert.deepEqual(entry, hooks.Stop[0]);
    assert.equal(entry.hooks[0].command, "node");
  }
  const script = hooks.Stop[0].hooks[0].args[0].replace(
    "${CLAUDE_PLUGIN_ROOT}",
    root,
  );
  const env = { HOME: home, PATH: process.env.PATH };
  const run = (extra) =>
    spawnSync(process.execPath, [script], {
      input: JSON.stringify(event),
      env: { ...env, ...extra },
      encoding: "utf8",
    });
  const idle = run({});
  assert.equal(idle.status, 0);
  assert.equal(idle.stdout + idle.stderr, "");
  const invalid = run({ KITESTRING_TOKEN: token });
  assert.equal(invalid.status, 0);
  assert.equal(invalid.stdout, "");
  assert.match(invalid.stderr, /Kitestring trace not exported/);
  assert.ok(
    !invalid.stderr.includes(token) && !invalid.stderr.includes("not for logs"),
  );
});
