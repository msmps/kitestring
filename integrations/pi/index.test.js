import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import tracing, { startRun, configuration } from "./index.js";
import legacy from "../../pi-tracing.js";

test("legacy extension and new package share the same implementation and load credentials from every path", (t) => {
  assert.equal(legacy, tracing);
  const root = mkdtempSync(join(tmpdir(), "pi-"));
  const env = { ...process.env };
  const clear = () => {
    for (const key of Object.keys(process.env))
      if (key.startsWith("PI_TRACE_")) delete process.env[key];
  };
  t.after(() => {
    clear();
    Object.assign(process.env, env);
    rmSync(root, { recursive: true, force: true });
  });
  clear();
  process.env.HOME = root;
  for (const folder of ["pi-tracing", "cf-agent-tracing", "kitestring"]) {
    const dir = join(root, ".config", folder);
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      join(dir, "access.json"),
      JSON.stringify({
        url: "https://proxy.invalid/v1/traces",
        clientId: folder,
        clientSecret: "fake",
      }),
    );
    assert.equal(configuration().clientId, folder);
  }
});

test("Pi reads endpoints only for MCP, honors project trust, and exports only host and port", async (t) => {
  const cwd = mkdtempSync(join(tmpdir(), "pi-mcp-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  mkdirSync(join(cwd, ".pi"));
  const env = process.env;
  t.after(() => {
    process.env = env;
  });
  process.env = {
    HOME: cwd,
    PI_CODING_AGENT_DIR: cwd,
    PI_TRACE_URL: "https://proxy.invalid/v1/traces",
    PI_TRACE_TOKEN: "test-trace-write-key",
  };
  const save = (file, config) =>
    writeFileSync(
      join(cwd, file),
      JSON.stringify({ mcpServers: { fruit: config } }),
    );
  save("mcp.json", {
    url: "https://user:PRIVATE@fruit.example/PRIVATE?a=PRIVATE#PRIVATE",
    headers: { X: "PRIVATE" },
  });
  save(".pi/mcp.json", { command: "PRIVATE" });
  const events = {};
  let body;
  t.mock.method(globalThis, "fetch", async (_, opts) => {
    body = opts.body;
    return new Response(null);
  });
  tracing({
    on: (k, f) => (events[k] = f),
    getMcpServers: () => [
      { name: "fruit", config: { url: "https://overridden.invalid" } },
    ],
  });
  async function run(trusted) {
    const ctx = {
      cwd,
      isProjectTrusted: () => trusted,
      sessionManager: { getSessionId: () => "fixture" },
    };
    events.agent_start({}, ctx);
    const call = { toolCallId: "1", toolName: "mcp__fruit__get", args: {} };
    events.tool_execution_start(call);
    events.tool_execution_end({
      ...call,
      result: { details: { server: "fruit", tool: "get" } },
    });
    await events.agent_settled({}, ctx);
    assert.doesNotMatch(body, /PRIVATE|overridden/);
    const [, tool] = JSON.parse(body).resourceSpans[0].scopeSpans[0].spans;
    assert.equal(tool.kind, 3);
    return Object.fromEntries(
      tool.attributes.map(({ key, value }) => [
        key,
        value.stringValue ?? Number(value.intValue),
      ]),
    );
  }
  const http = await run(false);
  assert.equal(http["server.address"], "fruit.example");
  assert.equal(http["server.port"], 443);
  assert.equal(http["network.protocol.name"], "http");
  assert.equal(http["network.transport"], "tcp");
  const pipe = await run(true);
  assert.equal(pipe["network.transport"], "pipe");
  assert.equal(pipe["server.address"], undefined);
  assert.equal(pipe["server.port"], undefined);
  save(".pi/mcp.json", { exposure: "codemode" });
  assert.equal((await run(true))["server.address"], "fruit.example");
});

test("Pi nests parallel MCP calls and keeps original names and tool errors", () => {
  let loads = 0;
  const run = startRun("session", () => {
    loads++;
    return new Map([["fruit-box", { "network.transport": "pipe" }]]);
  });
  const parent = { toolCallId: "code", toolName: "codemode" };
  run.toolStart(parent);
  const calls = ["pear", "missing"].map((item) => ({
    toolName: "mcp__fruit_box__get_fruit",
    toolCallId: item,
    parentToolCallId: "code",
    args: { item },
  }));
  for (const call of calls) run.toolStart(call);
  for (const call of calls.reverse()) {
    const isError = call.toolCallId === "missing";
    run.toolEnd({
      ...call,
      isError,
      result: {
        content: [{ type: "text", text: isError ? "missing" : "green" }],
        details: {
          server: "fruit-box",
          tool: "get.fruit",
          fullOutputPath: "PRIVATE",
        },
        structuredContent: { isError, _meta: "PRIVATE" },
      },
    });
  }
  run.toolEnd(parent);
  const [root, bad, good, code] = run.finish(false);
  assert.equal(loads, 1);
  const fields = (s) =>
    Object.fromEntries(
      s.attributes.map(({ key, value }) => [key, value.stringValue]),
    );
  assert.equal(code.parentSpanId, root.spanId);
  assert.equal(fields(code)["mcp.method.name"], undefined);
  for (const span of [good, bad]) {
    assert.equal(span.parentSpanId, code.spanId);
    const a = fields(span);
    assert.equal(a["gen_ai.tool.type"], "extension");
    assert.equal(a["gen_ai.tool.name"], calls[0].toolName);
    assert.equal(a["mcp.method.name"], "tools/call");
    assert.equal(a["network.transport"], "pipe");
    assert.equal(a["cloudflare.mcp.tool.name"], "get.fruit");
    assert.doesNotMatch(
      JSON.stringify(span),
      /PRIVATE|fruit-box|jsonrpc|cloudflare\.mcp\.server\./,
    );
  }
  assert.equal(fields(good)["cloudflare.mcp.outcome"], "success");
  assert.equal(fields(bad)["cloudflare.mcp.outcome"], "tool_error");
  assert.equal(fields(bad)["error.type"], "tool_error");
  assert.equal(bad.status.code, 2);
  assert.equal(good.status.code, 1);
  assert.equal(code.status.code, 1);
});

test("Pi keeps a late MCP cancellation under the script that started it", () => {
  const run = startRun("session");
  const code = { toolName: "codemode", toolCallId: "code" };
  const child = {
    toolName: "mcp__fruit__get",
    toolCallId: "code/1",
    parentToolCallId: "code",
  };
  run.toolStart(code);
  run.toolStart(child);
  run.toolEnd(code);
  run.toolResult(child);
  run.toolEnd({ ...child, isError: true, result: "cancelled" });

  const [root, script, cancelled] = run.finish(false);
  assert.equal(script.parentSpanId, root.spanId);
  assert.equal(cancelled.parentSpanId, script.spanId);
  assert.equal(cancelled.status.code, 2);
});

test("Pi does not infer an MCP reply from a denied tool or ordinary tool details", () => {
  const run = startRun("session");
  run.toolStart({ toolCallId: "aborted" });
  run.toolStart({ toolCallId: "one", parentToolCallId: "aborted" });
  run.toolEnd({
    toolCallId: "one",
    toolName: "mcp__foo__lookup",
    isError: true,
    result: "Denied",
  });
  run.toolEnd({
    toolCallId: "two",
    toolName: "lookup",
    result: { details: { server: "foo", tool: "lookup" } },
  });
  run.toolStart({ toolCallId: "three" });
  run.toolResult({ toolCallId: "three" });
  run.toolEnd({
    toolCallId: "three",
    toolName: "mcp__foo__lookup",
    isError: true,
    result: { details: {} },
  });
  const [root, one, two, three] = run.finish(true);
  assert.match(JSON.stringify(three), /mcp\.method\.name/);
  assert.equal(one.parentSpanId, root.spanId);
  assert.equal(one.status.code, 2);
  assert.doesNotMatch(JSON.stringify([one, two]), /mcp\.method|mcp\.outcome/);
});

test("records history, tool data and errors across retries", () => {
  const run = startRun("session");
  run.turn();
  run.context([
    { role: "system", content: "PRIVATE", toolsAdded: [{ name: "PRIVATE" }] },
    { role: "user", content: "PRIVATE" },
  ]);
  run.assistant({
    model: "model",
    provider: "test",
    stopReason: "error",
    errorMessage: "PRIVATE",
    content: "PRIVATE",
  });
  const tool = {
    toolCallId: "tool",
    toolName: "read",
    args: { value: "PRIVATE" },
    result: "PRIVATE",
    isError: true,
  };
  run.toolStart(tool);
  run.toolEnd(tool);
  run.turn();
  run.assistant({ model: "model", provider: "test", content: "PRIVATE" });
  const spans = run.finish(false);
  assert.equal(spans[1].status.message, "PRIVATE");
  assert.equal(spans[2].status.message, "PRIVATE");
  assert.match(JSON.stringify(spans[1].attributes), /PRIVATE/);
  assert.equal(spans.length, 4);
  assert.equal(new Set(spans.map((s) => s.traceId)).size, 1);
  assert.equal(spans[0].status.code, 1);
});
