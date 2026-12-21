import childProcess from "node:child_process";
import { homedir, tmpdir } from "node:os";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { stripVTControlCharacters } from "node:util";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

export const configDir = join(homedir(), ".config", "kitestring");
// Earlier names, newest first. Still read, never written.
export const legacyDirs = ["cf-agent-tracing", "pi-tracing"].map((name) =>
  join(homedir(), ".config", name),
);
const root = fileURLToPath(new URL("../", import.meta.url));
const bin = join(root, "node_modules", "cf", "bin", "cf");

function run(command, args, target, timeout = 30000) {
  const env = { ...process.env, CLOUDFLARE_ACCOUNT_ID: target.accountId };
  delete env.CF_ACCOUNT_ID;
  delete env.CLOUDFLARE_ZONE_ID;
  delete env.CF_TRACING_DEPLOYMENT;
  if (command === "deploy") env.CF_TRACING_DEPLOYMENT = JSON.stringify(target);
  const { stdout, stderr, status } = childProcess.spawnSync(
    process.execPath,
    [bin, ...command.split(" "), ...args, "--profile", target.profile],
    {
      cwd: root,
      env,
      timeout,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      maxBuffer: 16 * 1024 * 1024,
    },
  );
  if (status !== 0) {
    // Child output and argv can contain credentials. Only expose the operation.
    const failure = new Error(
      "cf " +
        command +
        " failed. Check login, profile, permissions and connectivity.",
    );
    if (
      /\b(401|403|10000)\b|permission denied|authentication error/i.test(
        stderr ?? "",
      )
    )
      failure.reason = "denied";
    else if (/\b404\b|trace not found/i.test(stderr ?? ""))
      failure.reason = "missing";
    throw failure;
  }
  // cf writes human-readable deployment URLs to stderr, unlike API results.
  if (command === "deploy")
    return stripVTControlCharacters(stdout + "\n" + stderr);
  try {
    return JSON.parse(stdout);
  } catch {
    throw new Error("Unexpected response from cf " + command);
  }
}

// Upload the secret with the first version, never as an argument or text var.
function deploy(target, bearer) {
  if (target.auth === "access") return run("deploy", [], target, 180000);
  if (target.auth !== "bearer" || !bearer)
    throw new Error("Missing personal deployment secret.");
  const dir = mkdtempSync(join(tmpdir(), "cf-tracing-"));
  try {
    const file = join(dir, "secrets.json");
    writeFileSync(file, JSON.stringify({ TRACE_TOKEN: bearer }), {
      flag: "wx",
      mode: 0o600,
    });
    return run("deploy", ["--secrets-file", file], target, 180000);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

export const cloudflare = { run, deploy };
