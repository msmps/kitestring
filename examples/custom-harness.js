// Run with Node 22.18+. No model, framework or external dependencies.
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";

const id = (bytes) => randomBytes(bytes).toString("hex");
function attributes(fields) {
  return Object.entries(fields).map(([key, stringValue]) => ({
    key,
    value: { stringValue },
  }));
}

export function synthetic() {
  const traceId = id(16),
    root = id(8),
    session = id(8);
  const end = Date.now();
  const nanos = (ms) => String(ms) + "000000";
  function span(operation, name, start, finish, fields) {
    const isRoot = operation === "invoke_agent";
    return {
      traceId,
      spanId: isRoot ? root : id(8),
      ...(!isRoot && { parentSpanId: root }),
      name: operation + " " + name,
      kind: operation === "chat" ? 3 : 1,
      startTimeUnixNano: nanos(end + start),
      endTimeUnixNano: nanos(end + finish),
      status: { code: 1 },
      attributes: attributes({
        "gen_ai.operation.name": operation,
        "gen_ai.conversation.id": session,
        "gen_ai.agent.id": "example",
        "gen_ai.agent.name": "example",
        "gen_ai.provider.name": "synthetic",
        ...fields,
      }),
    };
  }
  const spans = [
    span("invoke_agent", "example", -100, 0, {}),
    span("chat", "example-model", -90, -40, {
      "gen_ai.request.model": "example-model",
    }),
    span("execute_tool", "clock", -30, -10, {
      "gen_ai.tool.name": "clock",
      "gen_ai.tool.call.id": id(8),
    }),
  ];
  return {
    traceId,
    body: JSON.stringify({
      resourceSpans: [
        {
          resource: {
            attributes: attributes({ "service.name": "custom-harness" }),
          },
          scopeSpans: [{ scope: { name: "example" }, spans }],
        },
      ],
    }),
  };
}

export async function submit({ url, token: bearer, clientId, clientSecret }) {
  const endpoint = new URL(url);
  if (
    endpoint.protocol !== "https:" ||
    endpoint.pathname !== "/v1/traces" ||
    endpoint.username ||
    endpoint.password ||
    (bearer !== undefined
      ? typeof bearer !== "string" ||
        !bearer.trim() ||
        !!clientId ||
        !!clientSecret
      : !clientId || !clientSecret)
  )
    throw new Error("Invalid endpoint or missing credentials.");
  const { traceId, body } = synthetic();
  const response = await fetch(endpoint, {
    method: "POST",
    redirect: "error",
    signal: AbortSignal.timeout(10000),
    headers: {
      "content-type": "application/json",
      ...(bearer
        ? { Authorization: "Bearer " + bearer }
        : {
            "CF-Access-Client-Id": clientId,
            "CF-Access-Client-Secret": clientSecret,
          }),
    },
    body,
  }).catch((error) => {
    if (["ENOTFOUND", "EAI_AGAIN"].includes(error.cause?.code))
      throw new Error(
        "DNS cannot resolve " +
          endpoint.hostname +
          " yet. Your resolver may cache a missing record. Wait for DNS propagation; do not redeploy.",
      );
    throw new Error("Network error. Check DNS and certificate activation.");
  });
  await response.body?.cancel();
  if (!response.ok)
    throw new Error(
      "Trace rejected (HTTP " +
        response.status +
        "). Check credentials and Agent tracing settings.",
    );
  return traceId;
}

if (import.meta.main) {
  try {
    const credentials = JSON.parse(
      readFileSync(homedir() + "/.config/kitestring/access.json", "utf8"),
    );
    console.log("Accepted", await submit(credentials));
  } catch (error) {
    console.error(
      error instanceof SyntaxError || error instanceof TypeError
        ? "Check your local access.json."
        : error.message,
    );
    process.exitCode = 1;
  }
}
