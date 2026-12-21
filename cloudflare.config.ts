import { bindings, defineConfig } from "cf/config";

// Setup supplies only the reviewed, non-secret deployment settings.
const deployment = process.env.CF_TRACING_DEPLOYMENT
  ? JSON.parse(process.env.CF_TRACING_DEPLOYMENT)
  : undefined;

if (deployment && !["bearer", "access"].includes(deployment.auth))
  throw new Error("Missing or unknown deployment authentication method.");
const managed = deployment?.auth === "access";
export default defineConfig({
  accountId: deployment?.accountId,
  worker: {
    name: "kitestring-proxy",
    compatibilityDate: "2026-12-10",
    entrypoint: "src/worker.js",
    workersDev: !managed,
    previewUrls: false,
    domains: managed ? [deployment.hostname] : [],
    env: {
      AUTH_MODE: bindings.text(managed ? "access" : "bearer"),
      ...(managed
        ? {
            ACCESS_TEAM: bindings.text(deployment.team),
            ACCESS_AUD: bindings.text(deployment.aud),
          }
        : { TRACE_TOKEN: bindings.secret() }),
      OTLP: bindings.otlp({}),
    },
  },
});
