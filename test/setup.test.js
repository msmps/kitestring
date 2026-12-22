import test from "node:test";
import childProcess from "node:child_process";
import { cloudflare, configDir, legacyDirs } from "../scripts/cloudflare.js";
import assert from "node:assert/strict";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  writeFileSync,
  statSync,
  rmSync,
  existsSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import {
  check,
  fresh,
  provision,
  setup,
  deployedHostname,
} from "../scripts/setup.js";
import { verify, waitForEndpoint, runVerification } from "../scripts/verify.js";
import { synthetic, submit } from "../examples/custom-harness.js";

test("readiness tolerates propagation without sending credentials or retrying a trace", async (t) => {
  const url = "https://proxy.invalid/v1/traces";
  const attempts = [];
  t.mock.method(globalThis, "fetch", async (dest, options) => {
    attempts.push({ dest, options });
    if (attempts.length === 1) throw new Error("DNS pending");
    return new Response(null, { status: attempts.length === 2 ? 503 : 403 });
  });
  await waitForEndpoint(url, async () => {});
  assert.equal(attempts.length, 3);
  for (const { dest, options } of attempts) {
    assert.equal(dest, url);
    assert.equal(options.method, "POST");
    assert.equal(options.redirect, "manual");
    assert.equal(options.headers, undefined);
    assert.equal(options.body, undefined);
  }
});

test("a cached DNS miss explains how to recover without redeploying", async (t) => {
  t.mock.method(globalThis, "fetch", async () => {
    throw new TypeError("fetch failed", { cause: { code: "ENOTFOUND" } });
  });
  await assert.rejects(
    submit({
      url: "https://proxy.invalid/v1/traces",
      clientId: "test",
      clientSecret: "example-secret",
    }),
    /DNS cannot resolve proxy\.invalid.*do not redeploy/,
  );
});

const target = {
  auth: "access",
  accountId: "a".repeat(32),
  team: "team",
  hostname: "otel.example.com",
  zoneId: "zone",
  profile: "demo",
};
function home(t) {
  const dir = mkdtempSync(join(tmpdir(), "tracing-test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}
const { accountId } = target;
const options = [
  "--auth",
  "access",
  "--account-id",
  accountId,
  "--hostname",
  target.hostname,
  "--profile",
  target.profile,
];

function simulatedAccount() {
  const calls = [];
  const account = { id: accountId, name: "Example" };
  return {
    calls,
    run(cmd, args, scope) {
      assert.equal(scope.accountId, accountId);
      assert.equal(scope.profile, target.profile);
      assert.doesNotMatch(JSON.stringify(args), /private-secret/);
      calls.push(cmd);
      if (cmd === "auth whoami")
        return { authenticated: true, accounts: [account] };
      if (cmd === "zones list") {
        assert.deepEqual(args, [
          "--name",
          "example.com",
          "--account-id",
          accountId,
        ]);
        return [{ id: "zone", name: "example.com", status: "active", account }];
      }
      if (cmd === "zero-trust organization get")
        return { auth_domain: "team.cloudflareaccess.com" };
      if (cmd.endsWith("list")) return [];
      if (cmd.endsWith("service-tokens create"))
        return {
          id: "id",
          client_id: "client",
          client_secret: "private-secret",
        };
      if (cmd.endsWith("applications create"))
        return { aud: "aud", ...JSON.parse(args[1]) };
      assert.fail(cmd);
    },
    deploy(settings) {
      assert.deepEqual(settings, {
        auth: "access",
        profile: target.profile,
        team: "team",
        accountId,
        hostname: target.hostname,
        aud: "aud",
      });
      calls.push("deploy");
    },
  };
}

test("personal setup requires no DNS or Access, and keeps the generated secret out of output", (t) => {
  const dir = home(t),
    cf = simulatedAccount(),
    log = [];
  const args = ["--account-id", accountId, "--profile", target.profile];
  const host = "kitestring-proxy.sample.workers.dev";
  let secret;
  cf.deploy = (settings, key) => {
    cf.calls.push("deploy");
    assert.deepEqual(settings, {
      accountId,
      profile: target.profile,
      auth: "bearer",
    });
    secret = key;
    return "Deployed triggers\nhttps://" + host + "\n";
  };
  const run = (options) =>
    setup(options, cf, (line) => log.push(line), dir, [join(dir, "legacy")]);
  run(args);
  assert.deepEqual(cf.calls, ["auth whoami", "workers list"]);
  assert(!existsSync(join(dir, "access.json")));
  run([...args, "--apply"]);
  assert.deepEqual(cf.calls.slice(2), [
    "auth whoami",
    "workers list",
    "deploy",
  ]);
  const client = JSON.parse(readFileSync(join(dir, "access.json")));
  assert.match(secret, /^[\w-]{43}$/);
  assert.equal(client.token, secret);
  assert.equal(client.url, "https://" + host + "/v1/traces");
  assert.ok(!("content" in client));
  assert.match(log.join(" "), /extensions send full traces/);
  assert.equal(statSync(join(dir, "access.json")).mode & 0o777, 0o600);
  assert(
    !(
      log.join("") + readFileSync(join(dir, "deployment.json"), "utf8")
    ).includes(secret),
  );
  assert.throws(() => run([...args, "--apply"]), /Nothing overwritten/);
});

test("deploy captures the cf stderr URL and deletes its private secret file even on failure", (t) => {
  const secret = "test-only-value";
  const host = "kitestring-proxy.sample.workers.dev";
  const settings = { accountId, auth: "bearer", profile: "demo" };
  let file,
    status = 0;
  t.mock.method(childProcess, "spawnSync", (_bin, args, options) => {
    assert(!args.join(" ").includes(secret));
    assert(!options.env.CF_TRACING_DEPLOYMENT.includes(secret));
    file = args[args.indexOf("--secrets-file") + 1];
    assert.equal(statSync(file).mode & 0o777, 0o600);
    assert.deepEqual(JSON.parse(readFileSync(file)), { TRACE_TOKEN: secret });
    return {
      status,
      stdout: "",
      stderr: status ? secret : "Deployed triggers\nhttps://" + host + "\n",
    };
  });
  assert.equal(deployedHostname(cloudflare.deploy(settings, secret)), host);
  assert(!existsSync(file));
  status = 1;
  assert.throws(
    () => cloudflare.deploy(settings, secret),
    (err) =>
      !err.message.includes(secret) && err.message.includes("cf deploy failed"),
  );
  assert(!existsSync(file));
});

test("deployment discovery refuses previews, lookalikes and ambiguous hosts", () => {
  const host = "https://kitestring-proxy.sample.workers.dev";
  for (const output of [
    "",
    host + ".example.org",
    host.replace("https://", "https://preview-"),
    host + " " + host.replace("sample", "other"),
  ])
    assert.throws(() => deployedHostname(output), /confirm/);
});
test("a public or redirecting personal endpoint never receives the credential", async (t) => {
  for (const status of [200, 302, 403, 405]) {
    const stub = t.mock.method(
      globalThis,
      "fetch",
      async () => new Response(null, { status }),
    );
    await assert.rejects(
      waitForEndpoint(
        "https://proxy.invalid/v1/traces",
        async () => {},
        "bearer",
      ),
      /rejection/,
    );
    assert.equal(stub.mock.callCount(), 1);
    stub.mock.restore();
  }
});
test("managed preview has no side effects; apply repeats checks, deploys once and saves credentials only", (t) => {
  const root = home(t),
    dir = join(root, "settings"),
    legacy = join(root, "legacy");
  const cf = simulatedAccount(),
    messages = [];
  const run = (args) => setup(args, cf, (x) => messages.push(x), dir, [legacy]);
  run(options);
  assert.deepEqual(cf.calls, [
    "auth whoami",
    "zones list",
    "zero-trust organization get",
    "dns records list",
    "zero-trust access applications list",
    "workers list",
  ]);
  assert(!existsSync(dir));
  assert.match(messages.join(" "), /Preview only/);
  assert.equal(
    messages.at(-1),
    "npm run setup -- " + options.join(" ") + " --apply",
  );
  run([...options, "--apply"]);
  assert.equal(cf.calls.filter((c) => c === "workers list").length, 2);
  assert.equal(cf.calls.at(-1), "deploy");
  assert.equal(
    JSON.parse(readFileSync(join(dir, "access.json"))).content,
    undefined,
  );
  assert.doesNotMatch(messages.join(" "), /private-secret/);
  assert.throws(() => run([...options, "--apply"]), /Nothing overwritten/);
  assert.equal(cf.calls.filter((c) => c === "deploy").length, 1);
});

test("invalid or ambiguous inputs stop before Cloudflare", (t) => {
  const root = home(t),
    cf = simulatedAccount();
  const run = (args) => setup(args, cf, () => {}, root, [join(root, "legacy")]);
  for (const args of [
    ["--apply"],
    ["--account-id", accountId, "--auth", "access"],
    ["--account-id", accountId, "--hostname", target.hostname],
    ["--account-id", accountId, "--auth", "none"],
    [...options, "--recording", "metadata"],
    [...options, "--hostname", "other.example.com"],
    [...options, "--apply", "--apply"],
  ]) {
    assert.throws(() => run(args));
  }
  assert.equal(cf.calls.length, 0);
});

test("first run helps a signed-out user and lists accounts without choosing one", (t) => {
  const dir = home(t),
    output = [];
  const run = (user) =>
    setup(
      [],
      {
        run(cmd) {
          assert.equal(cmd, "auth whoami");
          return user;
        },
      },
      (line) => output.push(line),
      dir,
      [join(dir, "legacy")],
    );
  assert.throws(() => run({ authenticated: false }), /npx cf auth login/);
  run({
    authenticated: true,
    accounts: [{ name: "Example", id: accountId }],
    email: "hidden@example.invalid",
  });
  assert(output.includes("  Example: " + accountId));
  assert.match(output.at(-1), /--account-id ACCOUNT_ID/);
  assert.doesNotMatch(output.join(" "), /hidden|--apply/);
  assert(!existsSync(join(dir, "access.json")));
});

test("account mismatch stops before creating resources", (t) => {
  const dir = home(t);
  const cf = {
    run(cmd) {
      if (cmd === "auth whoami")
        return { authenticated: true, accounts: [{ id: accountId }] };
      assert.equal(cmd, "zones list");
      return [
        {
          name: "example.com",
          status: "active",
          id: "zone",
          account: { id: "other" },
        },
      ];
    },
  };
  assert.throws(
    () =>
      setup([...options, "--apply"], cf, () => {}, dir, [join(dir, "legacy")]),
    /selected account/,
  );
  assert(!existsSync(join(dir, "access.json")));
});

test("ID lookup is read-only and a mismatched credential URL never receives a request", async (t) => {
  const dir = home(t),
    id = "b".repeat(32);
  writeFileSync(join(dir, "deployment.json"), JSON.stringify(target));
  const fetch = t.mock.method(globalThis, "fetch", async () =>
    assert.fail("unexpected network request"),
  );
  const cf = {
    run(cmd, args, scope) {
      assert.equal(cmd, "o11y agents traces get");
      assert.deepEqual(args, [id]);
      assert.deepEqual(scope, target);
      return { traceId: id };
    },
  };
  assert.equal(await runVerification([id], cf, () => {}, dir), 0);
  await assert.rejects(
    runVerification(["bad"], cf, () => {}, dir),
    /hexadecimal/,
  );
  writeFileSync(
    join(dir, "access.json"),
    JSON.stringify({ url: "https://other.invalid/v1/traces" }),
  );
  await assert.rejects(
    runVerification([], cf, () => {}, dir),
    /does not match/,
  );
  assert.equal(fetch.mock.callCount(), 0);
});

test("verification submits once and reports the accepted ID for a later read-only retry", async (t) => {
  const dir = home(t),
    messages = [];
  writeFileSync(join(dir, "deployment.json"), JSON.stringify(target));
  writeFileSync(
    join(dir, "access.json"),
    JSON.stringify({
      url: "https://" + target.hostname + "/v1/traces",
      clientId: "test",
      clientSecret: "private-secret",
    }),
  );
  let traceId;
  const fetch = t.mock.method(globalThis, "fetch", async (url, options) => {
    if (!options.body) return new Response(null, { status: 403 });
    traceId = JSON.parse(options.body).resourceSpans[0].scopeSpans[0].spans[0]
      .traceId;
    return new Response("{}");
  });
  const cf = {
    run() {
      throw Object.assign(new Error(), { reason: "denied" });
    },
  };
  assert.equal(await runVerification([], cf, (x) => messages.push(x), dir), 2);
  assert.equal(fetch.mock.callCount(), 2);
  assert.match(messages[0], new RegExp("accepted trace " + traceId));
  assert(messages[1].includes("npm run verify -- " + traceId));
  assert.doesNotMatch(messages.join(" "), /private-secret/);
});

test("Access precedes deployment; saved secrets are exclusive and owner-only", (t) => {
  const dir = home(t),
    cf = simulatedAccount(),
    log = [];
  provision(cf, target, (x) => log.push(x), dir);
  assert.deepEqual(cf.calls, [
    "zero-trust access service-tokens create",
    "zero-trust access applications create",
    "deploy",
  ]);
  const access = join(dir, "access.json"),
    deployment = join(dir, "deployment.json");
  for (const file of [access, deployment])
    assert.equal(statSync(file).mode & 0o777, 0o600);
  assert.equal(JSON.parse(readFileSync(access)).content, undefined);
  assert.doesNotMatch(
    log.join("") + readFileSync(deployment, "utf8"),
    /private-secret/,
  );
  assert.throws(() => fresh(dir, ["unused"]), /Nothing overwritten/);
  assert.throws(() => fresh("unused", ["unused", dir]), /Nothing overwritten/);
});
test("lost race saving token gives revocation instructions without clobbering", (t) => {
  const dir = home(t),
    cf = simulatedAccount(),
    path = join(dir, "access.json");
  writeFileSync(path, "original");
  assert.throws(() => provision(cf, target, () => {}, dir), /revoke/);
  assert.equal(readFileSync(path, "utf8"), "original");
  assert.equal(cf.calls.length, 1);
});
test("ambiguous policy blocks deployment", (t) => {
  const cf = simulatedAccount(),
    dir = home(t),
    run = cf.run.bind(cf);
  cf.run = (...args) => {
    const result = run(...args);
    if (result.policies) result.policies[0].include = [];
    return result;
  };
  assert.throws(
    () => provision(cf, target, () => {}, dir),
    /Worker not deployed/,
  );
  assert(!existsSync(join(dir, "deployment.json")));
  assert(!cf.calls.includes("deploy"));
});
test("DNS, wildcard Access and paginated Worker conflicts stop preflight", () => {
  for (const [cmd, conflict] of [
    ["dns records list", {}],
    ["zero-trust access applications list", { domain: "*.example.com/path" }],
    ["workers list", { name: "kitestring-proxy" }],
  ]) {
    const cf = {
      run(command, args) {
        assert(command.endsWith("list"));
        if (command !== cmd) return [];
        if (command === "workers list" && args.at(-1) === "1")
          return Array(50).fill({ name: "other" });
        return [conflict];
      },
    };
    assert.throws(() => check(cf, target), /in use|already covers|exists/);
  }
});
test("synthetic submission is harness independent; match summary ID without fetching events", async (t) => {
  const { traceId: id, body } = synthetic();
  const spans = JSON.parse(body).resourceSpans[0].scopeSpans[0].spans;
  assert.deepEqual(
    spans.map((s) => s.name),
    ["invoke_agent example", "chat example-model", "execute_tool clock"],
  );
  assert(spans.every((s) => s.traceId === id));
  assert.equal(spans[1].parentSpanId, spans[0].spanId);
  t.mock.method(globalThis, "fetch", async (url, options) => {
    assert.equal(options.redirect, "error");
    assert.equal(options.headers["CF-Access-Client-Secret"], "example-secret");
    return new Response("{}");
  });
  assert.match(
    await submit({
      url: "https://proxy.invalid/v1/traces",
      clientId: "id",
      clientSecret: "example-secret",
    }),
    /^[a-f0-9]{32}$/,
  );
  let calls = 0;
  const cf = {
    run(cmd, args, scope) {
      assert.equal(scope, target);
      assert.deepEqual(args, [id]);
      assert.equal(cmd, "o11y agents traces get");
      return { traceId: ++calls === 3 ? id : "other" };
    },
  };
  const wait = async () => {};
  assert.equal(await verify(cf, target, id, wait), "indexed");
  assert.equal(calls, 3);
  assert.equal(await verify(cf, target, id, wait), "pending");
  assert.equal(calls, 11);
  cf.run = () => {
    throw Object.assign(Error(), { reason: "denied" });
  };
  assert.equal(await verify(cf, target, id, wait), "denied");
  await assert.rejects(verify(cf, target, "invalid"), /hexadecimal/);
});

test("new settings use the Kitestring folder and earlier folders still block setup", () => {
  assert.equal(basename(configDir), "kitestring");
  assert.deepEqual(
    legacyDirs.map((dir) => basename(dir)),
    ["cf-agent-tracing", "pi-tracing"],
  );
});

test("verification finds deployment settings saved under an earlier name", (t) => {
  const root = home(t);
  const dir = join(root, ".config", "cf-agent-tracing");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "deployment.json"), "{}");
  const result = childProcess.spawnSync(
    process.execPath,
    ["scripts/verify.js"],
    { env: { ...process.env, HOME: root }, encoding: "utf8" },
  );
  assert.equal(result.status, 1);
  assert.match(result.stderr, /Incomplete deployment settings/);
});
