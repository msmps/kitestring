import { createRemoteJWKSet, jwtVerify } from "jose";

const maxBytes = 4 * 1024 * 1024;
let keySet;
let keyIssuer;

const encoder = new TextEncoder();
const digest = (text) => crypto.subtle.digest("SHA-256", encoder.encode(text));

async function authorized(request, env) {
  if (env.AUTH_MODE === "bearer") {
    if (!env.TRACE_TOKEN || env.ACCESS_TEAM || env.ACCESS_AUD) return false;
    const supplied = /^Bearer +([^\s]+)$/i.exec(
      request.headers.get("authorization") ?? "",
    );
    if (!supplied) return false;
    const [actual, expected] = await Promise.all([
      digest(supplied[1]),
      digest(env.TRACE_TOKEN),
    ]);
    return crypto.subtle.timingSafeEqual(actual, expected);
  }
  if (env.AUTH_MODE !== "access" || env.TRACE_TOKEN) return false;
  const { ACCESS_TEAM, ACCESS_AUD } = env;
  const token = request.headers.get("Cf-Access-Jwt-Assertion");
  if (
    !token ||
    !ACCESS_AUD ||
    !ACCESS_TEAM ||
    !/^[a-z0-9-]+$/.test(ACCESS_TEAM)
  )
    return false;
  const issuer = `https://${ACCESS_TEAM}.cloudflareaccess.com`;
  if (issuer !== keyIssuer) {
    keySet = createRemoteJWKSet(new URL("/cdn-cgi/access/certs", issuer));
    keyIssuer = issuer;
  }
  try {
    await jwtVerify(token, keySet, {
      issuer,
      audience: ACCESS_AUD,
      algorithms: ["RS256"],
      requiredClaims: ["exp"],
    });
    return true;
  } catch {
    return false;
  }
}

export default {
  async fetch(request, env) {
    if (new URL(request.url).pathname !== "/v1/traces") {
      return new Response(null, { status: 404 });
    }
    if (!(await authorized(request, env))) {
      return new Response(null, { status: 401 });
    }
    if (request.method !== "POST") {
      return new Response(null, { status: 405, headers: { Allow: "POST" } });
    }
    const contentType = request.headers
      .get("content-type")
      ?.split(";")[0]
      .trim()
      .toLowerCase();
    if (
      !["application/json", "application/x-protobuf"].includes(contentType) ||
      request.headers.has("content-encoding")
    ) {
      return new Response(null, { status: 415 });
    }
    const length = Number(request.headers.get("content-length"));
    if (length > maxBytes) return new Response(null, { status: 413 });
    if (!request.body) return new Response(null, { status: 400 });
    const chunks = [];
    let size = 0;
    for await (const chunk of request.body) {
      size += chunk.byteLength;
      if (size > maxBytes) return new Response(null, { status: 413 });
      chunks.push(chunk);
    }
    if (!size) return new Response(null, { status: 400 });
    const body = new Blob(chunks);
    try {
      const payload =
        contentType === "application/json"
          ? await body.text()
          : await body.arrayBuffer();
      const result = await env.OTLP.ingest(payload, { contentType });
      if (!result.ok) return new Response(null, { status: result.status });
      return new Response(
        contentType === "application/json" ? "{}" : new Uint8Array(),
        {
          headers: { "Content-Type": contentType },
        },
      );
    } catch (error) {
      if (error.message?.includes("Agent tracing is not enabled")) {
        return new Response(
          "Enable Agent tracing in account Observability settings",
          { status: 503 },
        );
      }
      return new Response("OTLP ingestion failed", { status: 502 });
    }
  },
};
