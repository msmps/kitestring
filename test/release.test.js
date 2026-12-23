import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const read = (file) =>
  readFileSync(new URL("../integrations/" + file, import.meta.url), "utf8");

test("each integration's latest changelog entry matches its release manifest", () => {
  const lock = JSON.parse(read("package-lock.json"));
  for (const name of ["pi", "opencode", "claude-code"]) {
    const plugin = name === "claude-code";
    const manifest = plugin ? ".claude-plugin/plugin.json" : "package.json";
    const { version } = JSON.parse(read(`${name}/${manifest}`));
    const latest = read(`${name}/CHANGELOG.md`).match(/^## (\d+\.\d+\.\d+)$/m);
    assert.equal(latest?.[1], version, name);
    if (!plugin) assert.equal(lock.packages[name].version, version, name);
  }
});
