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
