import { setTimeout as sleep } from "node:timers/promises";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { cloudflare, configDir, legacyDirs } from "./cloudflare.js";
import { submit } from "../examples/custom-harness.js";

export async function verify(cf, target, id, wait = sleep) {
  if (!/^[a-f0-9]{32}$/i.test(id))
    throw new Error("Expected a 32-digit hexadecimal trace ID.");
  const deadline = Date.now() + 60000;
  for (const delay of [0, 1000, 2000, 4000, 8000, 12000, 15000, 15000]) {
    if (Date.now() + delay >= deadline) break;
    if (delay) await wait(delay);
    const remaining = deadline - Date.now();
    if (remaining <= 0) break;
    try {
      const summary = cf.run(
        "o11y agents traces get",
        [id],
        target,
        Math.min(remaining, 10000),
      );
      if (
        (summary?.traceId ?? summary?.trace_id)?.toLowerCase() ===
        id.toLowerCase()
      )
        return "indexed";
    } catch (error) {
      if (error.reason !== "missing")
        return error.reason === "denied" ? "denied" : "lookup failed";
    }
  }
  return "pending";
}

// A new custom domain can take a few seconds to serve HTTPS. Probe without
// credentials; never retry a POST whose acceptance is unknown.
export async function waitForEndpoint(endpoint, wait = sleep, auth = "access") {
  for (const delay of [3000, 5000, 8000]) {
    await wait(delay);
    let response;
    try {
      response = await fetch(endpoint, {
        method: "POST",
        redirect: "manual",
        signal: AbortSignal.timeout(3000),
      });
      await response.body?.cancel();
    } catch {
      continue;
    }
    if (
      response.status === 401 ||
      (auth === "access" && [302, 303, 307, 403].includes(response.status))
    )
      return;
    if (response.status < 500)
      throw new Error(
        "Expected unauthenticated rejection. Check routing and authentication. No credentials sent.",
      );
  }
  throw new Error(
    "HTTPS is not ready. Check DNS and certificate activation. No trace was sent.",
  );
}

function readSettings(dir, file) {
  try {
    return JSON.parse(readFileSync(join(dir, file), "utf8"));
  } catch {
    throw new Error(
      "Cannot read " +
        join(dir, file) +
        ". Run verification on the deploying machine.",
    );
  }
}

export async function runVerification(
  args,
  cf = cloudflare,
  log = console.log,
  dir = configDir,
) {
  if (args.length > 1) throw new Error("Usage: npm run verify -- [TRACE_ID]");
  const target = readSettings(dir, "deployment.json");
  if (!target.accountId || !target.profile || !target.hostname)
    throw new Error("Incomplete deployment settings.");
  let [id] = args;
  if (!args.length) {
    const client = readSettings(dir, "access.json");
    if (client.url !== "https://" + target.hostname + "/v1/traces")
      throw new Error(
        "Credential URL does not match the saved deployment. No trace was sent.",
      );
    const auth = target.auth ?? "access";
    if (
      !["bearer", "access"].includes(auth) ||
      (auth === "bearer") !== !!client.token
    )
      throw new Error(
        "Authentication method does not match the saved deployment.",
      );
    await waitForEndpoint(client.url, sleep, auth);
    id = await submit(client);
    log("Endpoint accepted trace " + id);
  }
  const status = await verify(cf, target, id);
  if (status !== "indexed") {
    log(
      "Indexing not verified (" +
        status +
        "). Check Agent tracing and permissions. Retry without resending: npm run verify -- " +
        id,
    );
    return args.length ? 1 : 2;
  }
  log(
    "Trace " +
      id +
      " indexed: https://dash.cloudflare.com/" +
      target.accountId +
      "/agents",
  );
  return 0;
}

if (import.meta.main) {
  try {
    const dir =
      [configDir, ...legacyDirs].find((path) =>
        existsSync(join(path, "deployment.json")),
      ) ?? configDir;
    process.exitCode = await runVerification(
      process.argv.slice(2),
      cloudflare,
      console.log,
      dir,
    );
  } catch (error) {
    console.error(
      error instanceof TypeError
        ? "Invalid endpoint or configuration."
        : error.message,
    );
    process.exitCode = 1;
  }
}
