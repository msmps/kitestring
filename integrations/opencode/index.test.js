import assert from "node:assert/strict";
import test from "node:test";
import { timingSafeEqual } from "node:crypto";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import plugin, { configuration, createTracer } from "./index.js";
import worker from "../../src/worker.js";

const here = { directory: "/project" };
const model = { id: "model", providerID: "provider" };
const tokens = {
  input: 2,
  output: 3,
  reasoning: 4,
  cache: { read: 5, write: 6 },
};
const user = (text) => ({ role: "user", content: [{ type: "text", text }] });
const read = (span) =>
  Object.fromEntries(
    span.attributes.map(({ key, value }) => [
      key.replace("gen_ai.", ""),
      value.stringValue ?? Number(value.intValue),
    ]),
  );

/** Plays OpenCode's event stream, one millisecond per event. */
function session(tracers, sessionID = "session") {
  let now = Date.now() + 1000;
  const emit = (type, data = {}, location = here) => {
    now += 1;
    for (const tracer of tracers)
      tracer.event({
        type: `session.${type}`,
        created: now,
        location,
        data: { sessionID, ...data },
      });
  };
  return {
    emit,
    ask: (messages, extra) =>
      tracers[0].request(
        {
          sessionID,
          system: [{ type: "text", text: "SYSTEM" }],
          messages,
          tools: { read: { description: "Reads", input: {} } },
        },
        extra,
      ),
    step: (id) =>
      emit("step.started", { assistantMessageID: id, started: now, model }),
    end: (id, finish = "stop") =>
      emit("step.ended", { assistantMessageID: id, finish, tokens }),
    tool(message, id, name, input) {
      const call = { assistantMessageID: message, id };
      emit("tool.input.started", { ...call, name });
      emit("tool.called", { ...call, input });
      return call;
    },
  };
}

function tracer(directory = here.directory) {
  const sent = [];
  return Object.assign(
    createTracer({ location: { directory }, send: (s) => sent.push(s) }),
    { sent },
  );
}

test("MCP hooks enrich the matching event once, even ahead of the stream", () => {
  const t = tracer();
  const s = session([t]);
  t.mcpServers([
    [
      "fruit.box",
      {
        type: "remote",
        url: "http://fruit.example:8787/PRIVATE?key=PRIVATE",
        headers: { X: "PRIVATE" },
      },
    ],
  ]);
  const info = { name: "get_fruit", options: { namespace: "fruit_box" } };
  const tool = "fruit_box_get_fruit";
  const hook = {
    sessionID: "session",
    messageID: "m1",
    id: "c1",
    tool,
    info,
    codemode: false,
  };
  t.toolStart(hook);
  t.toolEnd({ ...hook, status: "completed" });
  s.emit("execution.started");
  const ok = s.tool("m1", "c1", tool, { item: "pear" });
  s.emit("tool.success", { ...ok, content: "green" });
  // Neither a similar name nor a plugin namespace proves this is an MCP tool.
  t.toolStart({
    ...hook,
    messageID: "m2",
    info: { name: "get_fruit", options: { namespace: "other" } },
  });
  const other = s.tool("m2", "c1", tool, {});
  s.emit("tool.success", other);
  t.toolStart({ ...hook, messageID: "m3" });
  const denied = s.tool("m3", "c1", tool, {});
  s.emit("tool.failed", {
    ...denied,
    error: { type: "permission.rejected", message: "denied" },
  });
  t.mcpServers([["fruit.box"], ["fruit_box"]]);
  t.toolStart({ ...hook, messageID: "m4" });
  const ambiguous = s.tool("m4", "c1", tool, {});
  s.emit("tool.success", ambiguous);
  t.mcpServers([["fruit_box", { url: "https://${HOST}/mcp" }]]);
  t.toolStart({ ...hook, messageID: "m5" });
  s.emit("tool.success", s.tool("m5", "c1", tool, {}));
  s.emit("execution.succeeded");
  assert.equal(t.sent[0].length, 6);
  const [root, first, ...rest] = t.sent[0];
  const unknown = rest.pop();
  assert.equal(read(unknown)["mcp.method.name"], "tools/call");
  assert.equal(read(unknown)["server.address"], undefined);
  assert.equal(first.parentSpanId, root.spanId);
  assert.equal(read(first)["tool.name"], tool);
  assert.equal(read(first)["tool.type"], "extension");
  assert.equal(first.kind, 3);
  assert.equal(read(first)["server.address"], "fruit.example");
  assert.equal(read(first)["server.port"], 8787);
  assert.equal(read(first)["network.protocol.name"], "http");
  assert.equal(read(first)["network.transport"], "tcp");
  assert.equal(read(first)["mcp.method.name"], "tools/call");
  assert.equal(read(first)["cloudflare.mcp.tool.name"], "get_fruit");
  assert.equal(read(first)["cloudflare.mcp.outcome"], "success");
  assert.doesNotMatch(
    JSON.stringify(t.sent),
    /PRIVATE|fruit\.box|jsonrpc|cloudflare\.mcp\.server\./,
  );
  for (const span of rest)
    assert.equal(read(span)["mcp.method.name"], undefined);
});

test("Code Mode MCP hooks pair parallel calls by ID without re-parsing the script", () => {
  const t = tracer();
  const s = session([t]);
  t.mcpServers([
    [
      "fruit_box",
      { type: "local", command: ["PRIVATE"], environment: { X: "PRIVATE" } },
    ],
  ]);
  s.emit("execution.started");
  const outer = s.tool("m", "code", "execute", { code: "synthetic" });
  const child = (item) => ({
    sessionID: "session",
    messageID: "m",
    id: item,
    tool: "fruit_box_get_fruit",
    info: { name: "get_fruit", options: { namespace: "fruit_box" } },
    input: { item },
    codemode: true,
  });
  t.toolStart(child("pear"));
  t.toolStart(child("missing"));
  t.toolEnd({
    ...child("missing"),
    status: "error",
    error: { message: "not found" },
  });
  t.toolEnd({
    ...child("pear"),
    status: "completed",
    result: {
      content: [{ type: "text", text: "green" }],
      metadata: { secret: "PRIVATE" },
    },
  });
  s.emit("tool.success", { ...outer, content: "done" });
  s.emit("execution.succeeded");
  const [root, code, ok, bad] = t.sent[0];
  assert.equal(t.sent[0].length, 4);
  assert.equal(code.parentSpanId, root.spanId);
  assert.equal(read(code)["mcp.method.name"], undefined);
  assert.equal(ok.parentSpanId, code.spanId);
  assert.equal(bad.parentSpanId, code.spanId);
  assert.equal(read(ok)["network.transport"], "pipe");
  assert.equal(read(ok)["server.address"], undefined);
  assert.equal(read(ok)["tool.call.result"], "green");
  assert.equal(read(ok)["tool.call.arguments"], '{"item":"pear"}');
  assert.equal(read(bad)["tool.call.id"], "missing");
  assert.equal(read(bad)["tool.call.result"], "not found");
  assert.equal(read(bad)["cloudflare.mcp.outcome"], "tool_error");
  assert.equal(read(bad)["error.type"], "tool_error");
  assert.equal(bad.status.code, 2);
  assert.doesNotMatch(JSON.stringify(t.sent), /PRIVATE/);
  s.emit("execution.started");
  s.emit("execution.succeeded");
  assert.equal(t.sent[1].length, 1);
});

test("records requests, replies, tools, usage and errors in one trace", () => {
  const t = tracer();
  const s = session([t]);
  s.emit("execution.started");
  s.ask([user("QUESTION")]);
  s.step("m1");
  const call = s.tool("m1", "c1", "read", { path: "FILE" });
  // OpenCode prepares the next request before it ends the previous step.
  s.emit("tool.failed", { ...call, error: { message: "MISSING" } });
  s.end("m1", "tool-calls");
  s.ask([
    user("QUESTION"),
    {
      role: "tool",
      content: [
        {
          type: "tool-result",
          id: "c1",
          result: { type: "error", value: "MISSING" },
        },
      ],
    },
  ]);
  s.step("m2");
  s.emit("text.ended", { assistantMessageID: "m2", text: "ANSWER" });
  s.end("m2");
  s.emit("execution.succeeded");

  assert.equal(t.sent.length, 1);
  const [run, tool, first, second] = t.sent[0];
  assert.equal(new Set(t.sent[0].map((x) => x.traceId)).size, 1);
  assert.match(run.traceId, /^[a-f0-9]{32}$/);
  assert.equal(run.name, "invoke_agent opencode");
  assert.equal(run.status.code, 1);
  for (const child of [tool, first, second])
    assert.equal(child.parentSpanId, run.spanId);
  assert.deepEqual(tool.status, { code: 2, message: "MISSING" });
  assert.equal(read(tool)["tool.call.arguments"], '{"path":"FILE"}');
  assert.match(read(first)["input.messages"], /QUESTION/);
  assert.doesNotMatch(read(first)["input.messages"], /MISSING/);
  assert.match(read(first)["output.messages"], /"finish_reason":"tool_call"/);
  assert.match(read(second)["input.messages"], /tool_call_response.*MISSING/);
  assert.match(read(second)["output.messages"], /ANSWER/);
  assert.match(read(second)["system_instructions"], /SYSTEM/);
  assert.match(read(second)["tool.definitions"], /Reads/);
  assert.equal(read(second)["usage.input_tokens"], 13);
  assert.equal(read(second)["usage.output_tokens"], 7);
  assert.equal(t.active, false);
});

test("matches a request to its step when the hook runs ahead of the events", (t) => {
  let now = 1000;
  t.mock.method(Date, "now", () => now);
  const tr = tracer();
  const s = session([tr]);
  s.emit("execution.started");
  const step = (id, started) =>
    s.emit("step.started", { assistantMessageID: id, started, model });
  s.ask([user("FIRST")]);
  now = 2000;
  s.ask([user("SECOND")]);
  step("m1", 1000);
  s.end("m1");
  step("m2", 2000);
  s.end("m2");
  s.emit("execution.succeeded");
  const [, first, second] = tr.sent[0];
  assert.match(read(first)["input.messages"], /FIRST/);
  assert.match(read(second)["input.messages"], /SECOND/);
});

test("compaction and the next request keep their inputs when both hooks arrive first", () => {
  const t = tracer();
  const s = session([t]);
  s.emit("execution.started");
  s.ask([user("HISTORY")], true);
  s.ask([user("NEXT")]);
  s.emit("compaction.started", { reason: "auto" });
  s.emit("compaction.ended", { model, text: "SUMMARY", tokens });
  s.step("m1");
  s.end("m1");
  s.emit("execution.succeeded");

  const [, summary, next] = t.sent[0];
  assert.match(read(summary)["input.messages"], /HISTORY/);
  assert.match(read(next)["input.messages"], /NEXT/);
});

test("keeps failed attempts when the model request is retried", () => {
  const t = tracer();
  const s = session([t]);
  s.emit("execution.started");
  s.step("m1");
  s.emit("retry.scheduled", {
    assistantMessageID: "m1",
    error: { message: "OVERLOADED" },
  });
  s.step("m1");
  s.end("m1");
  s.emit("execution.succeeded");
  const [run, failed, passed] = t.sent[0];
  assert.deepEqual(failed.status, { code: 2, message: "OVERLOADED" });
  assert.notEqual(failed.spanId, passed.spanId);
  assert.equal(passed.status.code, 1);
  assert.equal(run.status.code, 1);
});

test("only the project that owns a session sends its trace", () => {
  const mine = tracer();
  const other = tracer("/other");
  const s = session([mine, other]);
  s.emit("execution.started", {}, null);
  s.ask([user("HI")]);
  s.step("m1");
  s.end("m1");
  s.emit("execution.succeeded", {}, null);
  assert.equal(mine.sent.length, 1);
  assert.equal(other.sent.length, 0);

  // A session can move to another project between runs.
  s.emit("moved", {}, { directory: "/other" });
  s.emit("execution.started", {}, null);
  s.emit("execution.succeeded", {}, null);
  assert.equal(mine.sent.length, 1);
  assert.equal(other.sent.length, 1);
});

for (const background of [true, false])
  test(`nests a ${background ? "background" : "waiting"} subagent under its tool call`, () => {
    const t = tracer();
    // Its parent can belong to another open project.
    const elsewhere = tracer("/other");
    const parent = session([t, elsewhere], "parent");
    const child = session([t, elsewhere], "child");
    const place = background ? { directory: "/other" } : here;
    parent.emit("execution.started");
    parent.step("m1");
    const call = parent.tool("m1", "c1", "subagent", { agent: "general" });
    parent.emit("tool.progress", { ...call, metadata: { sessionID: "child" } });
    child.emit("execution.started", {}, place);
    const finish = () => child.emit("execution.succeeded", {}, place);
    if (!background) finish();
    parent.emit("tool.success", {
      ...call,
      content: [{ type: "text", text: "DONE" }],
    });
    parent.end("m1");
    parent.emit("execution.succeeded");
    if (background) finish();

    assert.equal(t.sent.length, 1);
    assert.equal(elsewhere.sent.length, background ? 1 : 0);
    const spans = [...t.sent, ...elsewhere.sent].flat();
    const tool = spans.find((x) => x.name === "execute_tool subagent");
    const sub = spans.find((x) => x.name === "invoke_agent opencode/general");
    assert.equal(sub.parentSpanId, tool.spanId);
    assert.equal(sub.traceId, tool.traceId);
    assert.equal(read(sub)["conversation.id"], "parent");

    // Talking to the subagent later is a new trace, not part of the old one.
    child.emit("execution.started");
    child.emit("execution.succeeded");
    const later = t.sent.at(-1)[0];
    assert.notEqual(later.traceId, tool.traceId);
    assert.equal(later.parentSpanId, undefined);
  });

test("records compaction on its own and closes interrupted work", () => {
  const t = tracer();
  const s = session([t]);
  s.ask([user("HISTORY")], true);
  s.emit("compaction.started");
  s.emit("compaction.ended", { model, text: "SUMMARY", tokens });
  assert.equal(t.sent.length, 1);
  assert.match(read(t.sent[0][1])["input.messages"], /HISTORY/);
  assert.match(read(t.sent[0][1])["output.messages"], /SUMMARY/);

  s.emit("execution.started");
  s.step("m1");
  s.tool("m1", "c1", "shell", {});
  s.emit("execution.interrupted", { reason: "user" });
  assert.deepEqual(
    t.sent[1].map((x) => x.status.message),
    Array(3).fill("Interrupted: user"),
  );

  s.emit("execution.started");
  t.close();
  assert.equal(t.sent[2][0].status.message, "OpenCode closed");
});

function home(t) {
  const root = mkdtempSync(join(tmpdir(), "opencode-"));
  const original = { ...process.env };
  const clear = () => {
    for (const key of Object.keys(process.env))
      if (key.startsWith("KITESTRING_")) delete process.env[key];
  };
  clear();
  process.env.HOME = root;
  t.after(() => {
    clear();
    Object.assign(process.env, original);
    rmSync(root, { recursive: true, force: true });
  });
  return (folder, value) => {
    const dir = join(root, ".config", folder);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "access.json"), JSON.stringify(value));
  };
}

test("loads saved credentials and rejects unsafe configuration", async (t) => {
  const save = home(t);
  assert.equal(configuration(), undefined);
  assert.equal(await plugin.setup({}), undefined);
  const url = "https://proxy.invalid/v1/traces";
  for (const folder of ["pi-tracing", "cf-agent-tracing", "kitestring"]) {
    save(folder, { url, token: folder });
    assert.equal(configuration().token, folder);
  }
  for (const bad of [
    { url, token: "t", clientId: "c" },
    { url, token: " " },
    { url, clientId: "c" },
    { url: "http://proxy.invalid/v1/traces", token: "t" },
    { url: "https://user:pass@proxy.invalid/v1/traces", token: "t" },
    { url: "https://proxy.invalid/other", token: "t" },
  ]) {
    save("kitestring", bad);
    assert.throws(() => configuration(), /HTTPS endpoint/);
  }
  process.env.KITESTRING_URL = url;
  process.env.KITESTRING_TOKEN = "environment";
  assert.equal(configuration().token, "environment");
});

test("OpenCode → Worker → OTLP: sends before unloading and hides the credential", async (t) => {
  home(t);
  const key = "k".repeat(43);
  process.env.KITESTRING_URL = "https://proxy.invalid/v1/traces";
  process.env.KITESTRING_TOKEN = key;
  Object.defineProperty(crypto.subtle, "timingSafeEqual", {
    value: timingSafeEqual,
    configurable: true,
  });
  t.after(() => delete crypto.subtle.timingSafeEqual);
  const bodies = [];
  t.mock.method(globalThis, "fetch", (url, options) =>
    worker.fetch(new Request(url, options), {
      AUTH_MODE: "bearer",
      TRACE_TOKEN: key,
      OTLP: {
        ingest(body) {
          bodies.push(body);
          return new Response("{}");
        },
      },
    }),
  );
  const hooks = {};
  const created = Date.now();
  const base = { sessionID: "session" };
  const events = [
    { type: "session.execution.started", data: base },
    { type: "session.unexpected" },
    { type: "session.execution.failed", data: base },
    {
      type: "session.execution.failed",
      data: { ...base, error: { message: `leaked ${key}` } },
    },
  ];
  const warnings = t.mock.method(console, "error", () => {});
  const unload = await plugin.setup({
    location: here,
    session: { hook: (name, fn) => (hooks[name] = fn) },
    event: {
      async *subscribe() {
        for (const event of events) yield { created, location: here, ...event };
        // Never ends, even when asked to: unloading must not wait for it.
        await new Promise(() => {});
      },
    },
  });
  // Malformed input is reported, never thrown into the session.
  assert.doesNotThrow(() => hooks.context(base));
  await unload();
  assert.equal(warnings.mock.callCount(), 2);
  assert.equal(bodies.length, 1);
  assert.match(bodies[0], /leaked \[REDACTED\]/);
  assert(!bodies[0].includes(key));
});
