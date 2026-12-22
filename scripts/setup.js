import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { cloudflare, configDir, legacyDirs } from "./cloudflare.js";

const workerName = "kitestring-proxy";

export function fresh(dir = configDir, legacy = legacyDirs) {
  for (const path of [dir, ...legacy])
    for (const file of ["deployment.json", "access.json"]) {
      if (existsSync(join(path, file)))
        throw new Error(
          "Found " +
            join(path, file) +
            ". Nothing overwritten. Use the existing endpoint or inspect the previous installation.",
        );
    }
}

function list(cf, command, target) {
  const result = [];
  for (let page = 1; page <= 1000; page++) {
    const items = cf.run(
      command,
      ["--per-page", "50", "--page", String(page)],
      target,
    );
    if (!Array.isArray(items)) throw new Error("Cannot verify " + command);
    result.push(...items);
    if (items.length < 50) return result;
  }
  throw new Error(
    "Too many results to check " + command + ". Nothing created.",
  );
}

export function check(cf, target) {
  const { zoneId, hostname } = target;
  if (hostname) {
    const dns = cf.run(
      "dns records list",
      ["--zone", zoneId, "--name", hostname],
      target,
    );
    // Workers custom domains create managed DNS records at this exact hostname.
    if (!Array.isArray(dns) || dns.length)
      throw new Error("DNS record or custom domain in use: " + hostname);
    for (const app of list(cf, "zero-trust access applications list", target)) {
      const domains = [
        app.domain,
        ...(app.self_hosted_domains ?? []),
        ...(app.destinations ?? []).map((d) => d.uri),
      ];
      for (const domain of domains.filter(Boolean)) {
        const host = domain
          .toLowerCase()
          .replace(/^https?:\/\//, "")
          .split("/")[0];
        if (
          host === hostname ||
          (host.startsWith("*.") && hostname.endsWith(host.slice(1)))
        )
          throw new Error("An Access application already covers " + hostname);
      }
    }
  }
  if (
    list(cf, "workers list", target).some(
      (w) => w.name === workerName || w.id === workerName,
    )
  )
    throw new Error(
      "Worker " + workerName + " exists. Refusing to replace it.",
    );
}

// Only trust the exact production hostname reported by the pinned cf deploy.
export function deployedHostname(output) {
  const hosts = new Set(
    [
      ...output.matchAll(
        /https:\/\/(kitestring-proxy\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.workers\.dev)(?=\/|\s|$)/gi,
      ),
    ].map((m) => m[1].toLowerCase()),
  );
  if (hosts.size !== 1)
    throw new Error("Could not confirm the workers.dev URL.");
  return [...hosts][0];
}

export function provision(cf, target, log, dir = configDir) {
  const { hostname, profile, accountId, team } = target;
  const name = "Agent traces: " + hostname;
  const save = (file, data) =>
    writeFileSync(join(dir, file), JSON.stringify(data, null, 2) + "\n", {
      flag: "wx",
      mode: 0o600,
    });
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (target.auth === "bearer") {
    const bearer = randomBytes(32).toString("base64url");
    try {
      const deployed = deployedHostname(cf.deploy(target, bearer));
      save("access.json", {
        url: "https://" + deployed + "/v1/traces",
        token: bearer,
      });
      save("deployment.json", { ...target, hostname: deployed });
      log("Endpoint: https://" + deployed + "/v1/traces");
      return;
    } catch (error) {
      throw new Error(
        (error.code ? "Could not save local settings." : error.message) +
          " Check Workers & Pages for " +
          workerName +
          " and your workers.dev subdomain. If a Worker was created but its credential was lost, rotate the secret before use. Do not rerun setup over existing resources.",
      );
    }
  }
  if (target.auth !== "access" || !hostname || !team)
    throw new Error("Incomplete Access configuration.");
  let recovery =
    "Check Access for a new token named " +
    name +
    ". If present, revoke it before retrying.";
  try {
    const credential = cf.run(
      "zero-trust access service-tokens create",
      ["--body", JSON.stringify({ name, duration: "8760h" })],
      target,
    );
    if (!credential.id || !credential.client_id || !credential.client_secret)
      throw new Error("Incomplete service token.");
    save("access.json", {
      url: "https://" + hostname + "/v1/traces",
      clientId: credential.client_id,
      clientSecret: credential.client_secret,
    });
    log("Saved one-year service token in " + join(dir, "access.json"));
    recovery =
      "Token saved. Inspect the Access app and token named " +
      name +
      " before retrying. Revoke unused tokens; do not rerun setup over existing files.";
    const app = cf.run(
      "zero-trust access applications create",
      [
        "--body",
        JSON.stringify({
          name,
          domain: hostname,
          type: "self_hosted",
          app_launcher_visible: false,
          policies: [
            {
              name: "Tracing service token",
              decision: "non_identity",
              precedence: 1,
              include: [{ service_token: { token_id: credential.id } }],
            },
          ],
        }),
      ],
      target,
    );
    const policy = app.policies?.[0];
    if (
      !app.aud ||
      app.domain !== hostname ||
      app.policies?.length !== 1 ||
      policy.decision !== "non_identity" ||
      policy.include?.length !== 1 ||
      policy.include[0].service_token?.token_id !== credential.id
    )
      throw new Error(
        "Cannot confirm Service Auth policy. Worker not deployed.",
      );
    log("Access application and Service Auth policy created");
    const deployment = {
      auth: "access",
      hostname,
      profile,
      accountId,
      team,
      aud: app.aud,
    };
    save("deployment.json", deployment);
    recovery =
      "Access created and settings saved. Check Worker and domain status in the selected account before any manual deployment. Do not rerun setup.";
    cf.deploy(deployment);
    log(`Endpoint: https://${hostname}/v1/traces`);
  } catch (error) {
    throw new Error(
      (error.code ? "Could not save local settings." : error.message) +
        " " +
        recovery,
    );
  }
}

function managedTarget(cf, scope, hostname) {
  const parent = hostname.split(".").slice(1).join(".");
  const { accountId } = scope;
  const zones = cf.run(
    "zones list",
    ["--name", parent, "--account-id", accountId],
    scope,
  );
  const zone = zones.find(
    (z) =>
      z.name === parent && z.status === "active" && z.account?.id === accountId,
  );
  if (!zone?.id)
    throw new Error(
      "Expected one subdomain of an active zone in the selected account.",
    );
  const org = cf.run("zero-trust organization get", [], scope);
  const team = /^([a-z0-9-]+)\.cloudflareaccess\.com$/.exec(
    org.auth_domain,
  )?.[1];
  if (!team) throw new Error("Create a Cloudflare Zero Trust team first.");

  return { ...scope, hostname, team, zoneId: zone.id };
}

export function setup(
  args,
  cf = cloudflare,
  log = console.log,
  dir = configDir,
  legacy = legacyDirs,
) {
  const { values, tokens } = parseArgs({
    args,
    tokens: true,
    options: {
      "account-id": { type: "string" },
      hostname: { type: "string" },
      auth: { type: "string", default: "bearer" },
      profile: { type: "string", default: "default" },
      apply: { type: "boolean" },
    },
  });
  if (new Set(tokens.map((t) => t.name)).size !== tokens.length)
    throw new Error("Specify each setup option only once.");
  const { "account-id": accountId, profile, auth } = values;
  const hostname = values.hostname?.toLowerCase();
  if (values.apply && !accountId)
    throw new Error(
      "Choose an account first. Run npm run setup without --apply.",
    );
  if (
    (accountId !== undefined && !/^[a-f0-9]{32}$/i.test(accountId)) ||
    !/^[a-z0-9_][a-z0-9_.-]*$/i.test(profile) ||
    !["bearer", "access"].includes(auth)
  )
    throw new Error(
      "Usage: npm run setup -- --account-id ID [--profile NAME] [--auth access --hostname otel.example.com] [--apply]",
    );
  if (auth === "bearer" && hostname !== undefined)
    throw new Error("Custom hostnames require --auth access.");
  if (
    auth === "access" &&
    (!hostname ||
      hostname.length > 253 ||
      hostname.split(".").length < 3 ||
      !hostname
        .split(".")
        .every((s) => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(s)))
  )
    throw new Error(
      "Access requires --hostname with one subdomain of an active zone.",
    );

  fresh(dir, legacy);
  const scope = { accountId, profile, auth };
  const user = cf.run("auth whoami", [], scope);
  if (!user.authenticated || user.tokenValid === false)
    throw new Error(
      profile === "default"
        ? "Sign in with npx cf auth login, then run npm run setup again."
        : "Sign in to the requested Cloudflare profile and retry. Check npx cf auth list.",
    );
  if (!user.accounts?.length)
    throw new Error(
      "No Cloudflare accounts found. Check your login and account permissions.",
    );
  if (!accountId) {
    log(`Cloudflare accounts (profile: ${profile}):`);
    for (const account of user.accounts)
      log(`  ${account.name}: ${account.id}`);
    log(
      "Preview only: npm run setup -- --account-id ACCOUNT_ID" +
        (profile === "default" ? "" : " --profile " + profile),
    );
    return;
  }
  const account = user.accounts.find((a) => a.id === accountId);
  if (!account)
    throw new Error(
      "The selected account is not available to this profile. Run npm run setup to list accounts.",
    );
  const target = auth === "access" ? managedTarget(cf, scope, hostname) : scope;
  check(cf, target);
  log(`Account: ${account.name} (${accountId}) · profile ${profile}`);
  log(
    `Enable Agent tracing: https://dash.cloudflare.com/${accountId}/observability/settings`,
  );
  log(
    auth === "access"
      ? `Create a one-year Access token, Service Auth application and Worker ${workerName} on ${hostname}.`
      : `Deploy ${workerName} on workers.dev with a generated bearer credential. No custom domain or Access required.`,
  );
  log(`Save credentials in ${dir}. Observability charges may apply.`);
  log(
    "The Pi, OpenCode and Claude Code extensions send full traces, which can include conversation history, code, tool output and secrets.",
  );
  if (!values.apply) {
    log("Preview only. After approval, deploy with:");
    log("npm run setup -- " + args.join(" ") + " --apply");
    return;
  }
  provision(cf, target, log, dir);
  log("Test the endpoint with npm run verify. No client was installed.");
}

if (import.meta.main) {
  try {
    setup(process.argv.slice(2));
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
