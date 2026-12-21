import test from "node:test";
import assert from "node:assert/strict";
import worker from "../src/worker.js";
import tracing, { configuration, sendTrace } from "../pi-tracing.js";
import { timingSafeEqual } from "node:crypto";
import { submit } from "../examples/custom-harness.js";

import { generateKeyPair, exportJWK, SignJWT } from "jose";

const url = "https://proxy.invalid/v1/traces";
const access = {
  AUTH_MODE: "access",
  ACCESS_TEAM: "test",
  ACCESS_AUD: "traces",
};
const issuer = "https://test.cloudflareaccess.com";
const { publicKey, privateKey } = await generateKeyPair("RS256");
const jwk = await exportJWK(publicKey);
const assertion = await new SignJWT({})
  .setProtectedHeader({ alg: "RS256" })
  .setIssuer(issuer)
  .setAudience("traces")
  .setExpirationTime("5m")
  .sign(privateKey);
const certs = async () => Response.json({ keys: [jwk] });
test.beforeEach((t) => {
  t.mock.method(globalThis, "fetch", certs);
});
const headers = {
  "Cf-Access-Jwt-Assertion": assertion,
  "content-type": "application/json",
};
const post = (env, options) =>
  worker.fetch(
    new Request(url, { method: "POST", headers, body: "{}", ...options }),
    env,
  );

test("personal authentication fails closed and never falls back to Access", async (t) => {
  Object.defineProperty(crypto.subtle, "timingSafeEqual", {
    value: timingSafeEqual,
    configurable: true,
  });
  t.after(() => delete crypto.subtle.timingSafeEqual);
  const key = "fixture-value";
  const personal = { AUTH_MODE: "bearer", TRACE_TOKEN: key };
  const valid = {
    "content-type": "application/json",
    authorization: ["Bearer", key].join(" "),
  };
  for (const [env, h] of [
    [personal, headers],
    [personal, {}],
    [personal, { authorization: ["Bearer", "wrong"].join(" ") }],
    [access, valid],
    [{ AUTH_MODE: "bearer" }, valid],
    [{ TRACE_TOKEN: key }, valid],
    [{ ...personal, AUTH_MODE: "none" }, valid],
    [{ ...personal, ACCESS_TEAM: "team" }, valid],
  ])
    assert.equal((await post(env, { headers: h })).status, 401);
  const original = process.env;
  process.env = { PI_TRACE_URL: url, PI_TRACE_TOKEN: key };
  t.after(() => {
    process.env = original;
  });
  const client = configuration();
  process.env.PI_TRACE_CLIENT_ID = "mixed";
  assert.throws(() => configuration(), /not both/);
  const bodies = [];
  t.mock.method(globalThis, "fetch", async (dest, opts) => {
    const request = new Request(dest, opts);
    assert.equal(request.headers.has("CF-Access-Client-Secret"), false);
    return worker.fetch(request, {
      ...personal,
      OTLP: {
        ingest(body) {
          bodies.push(body);
          return new Response("{}");
        },
      },
    });
  });
  assert.equal(await sendTrace(client, [{ name: key }]), undefined);
  assert.match(await submit(client), /^[a-f0-9]{32}$/);
  assert.equal(bodies.length, 2);
  assert(!bodies.join("").includes(key));
});
test("rejects unauthorized and unsupported requests before ingestion", async () => {
  const env = access;
  assert.equal((await post({ ...access, ACCESS_AUD: "other" })).status, 401);
  assert.equal(
    (
      await post(env, {
        headers: { ...headers, "Cf-Access-Jwt-Assertion": "invalid" },
      })
    ).status,
    401,
  );
  assert.equal((await post({})).status, 401);
  assert.equal((await post(env, { headers: {} })).status, 401);
  assert.equal(
    (await post(env, { headers: { authorization: "Bearer nope" } })).status,
    401,
  );
  assert.equal(
    (await post(env, { body: new Uint8Array(4194305) })).status,
    413,
  );
  assert.equal(
    (await post(env, { headers: { ...headers, "content-encoding": "gzip" } }))
      .status,
    415,
  );
});

test("forwards protobuf unchanged and surfaces binding failures", async () => {
  const env = {
    ...access,
    OTLP: {
      ingest(data, { contentType }) {
        assert.equal(contentType, "application/x-protobuf");
        assert.deepEqual([...new Uint8Array(data)], [0, 255]);
        return new Response(null, { status: 400 });
      },
    },
  };
  assert.equal(
    (
      await post(env, {
        headers: { ...headers, "content-type": "application/x-protobuf" },
        body: new Uint8Array([0, 255]),
      })
    ).status,
    400,
  );
  env.OTLP.ingest = () => {
    throw Error("private");
  };
  assert.equal((await post(env)).status, 502);
});

test("Pi → Worker → OTLP: full content and session grouping", async (t) => {
  const events = {};
  const batches = [];
  t.mock.method(globalThis, "fetch", async (dest, options) => {
    if (String(dest) === issuer + "/cdn-cgi/access/certs") return certs();
    const req = new Request(dest, options);
    assert.equal(req.headers.get("CF-Access-Client-Id"), "client");
    assert.equal(req.headers.get("CF-Access-Client-Secret"), "secret");
    req.headers.set("Cf-Access-Jwt-Assertion", assertion);
    return worker.fetch(req, {
      ...access,
      OTLP: {
        ingest(body, options) {
          assert.equal(options.contentType, "application/json");
          batches.push(JSON.parse(body));
          return new Response("{}");
        },
      },
    });
  });
  const originalEnv = process.env;
  process.env = { ...originalEnv };
  t.after(() => {
    process.env = originalEnv;
  });
  delete process.env.PI_TRACE_TOKEN;
  process.env.PI_TRACE_URL = url;
  process.env.PI_TRACE_CLIENT_ID = "client";
  process.env.PI_TRACE_CLIENT_SECRET = "secret";
  tracing({
    on(name, fn) {
      events[name] = fn;
    },
  });
  const ctx = { sessionManager: { getSessionId: () => "session-1" } };
  const message = {
    role: "assistant",
    model: "model",
    provider: "provider",
    usage: { input: 2, cacheRead: 5, output: 3 },
    content: "SECRET",
  };
  events.agent_start({}, ctx);
  events.turn_start();
  events.message_end({ message });
  const tool = {
    toolName: "read",
    toolCallId: "call-1",
    args: "SECRET",
    result: "SECRET",
  };
  events.tool_execution_start(tool);
  events.tool_execution_end(tool);
  events.turn_start();
  events.message_end({ message });
  await events.agent_settled({ aborted: false }, ctx);
  assert.equal(batches.length, 1);
  assert.match(JSON.stringify(batches), /SECRET/);
  events.agent_start({}, ctx);
  events.turn_start();
  events.context_with_system({
    messages: [
      {
        role: "system",
        content: "instructions",
        toolsAdded: [{ name: "read", parameters: {} }],
      },
      { role: "user", content: "question" },
    ],
  });
  events.message_end({ message });
  events.tool_execution_start(tool);
  events.tool_execution_end(tool);
  await events.agent_settled({ aborted: false }, ctx);
  const recorded = batches[1].resourceSpans[0].scopeSpans[0].spans.flatMap(
    (s) => s.attributes.map((a) => a.key),
  );
  for (const key of [
    "input.messages",
    "output.messages",
    "system_instructions",
    "tool.definitions",
    "tool.call.arguments",
    "tool.call.result",
  ])
    assert.ok(recorded.includes("gen_ai." + key), key);
  const { spans } = batches[0].resourceSpans[0].scopeSpans[0];
  assert.deepEqual(
    spans.map((s) => s.name),
    ["invoke_agent pi", "chat model", "execute_tool read", "chat model"],
  );
  const root = spans[0];
  assert.match(root.traceId, /^[a-f0-9]{32}$/);
  for (const span of spans.slice(1)) {
    assert.equal(span.traceId, root.traceId);
    assert.equal(span.parentSpanId, root.spanId);
    assert.equal(
      span.attributes.find((a) => a.key === "gen_ai.conversation.id").value
        .stringValue,
      "session-1",
    );
  }
  assert.equal(
    spans[1].attributes.find((a) => a.key === "gen_ai.usage.input_tokens").value
      .intValue,
    "7",
  );
});
