#!/bin/sh
# Exercise the published artifacts without a registry, real credentials or a real home.
set -eu
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
for integration in pi opencode; do
  cmp LICENSE "integrations/$integration/LICENSE"
  npm pack "./integrations/$integration" --pack-destination "$work"
done
# Claude Code installs only the marketplace entry's source directory.
cmp LICENSE integrations/claude-code/LICENSE
cp -R integrations/claude-code "$work/plugin"
mkdir "$work/home" "$work/client"
cd "$work/client"
export HOME="$work/home"
npm install --offline --ignore-scripts --no-fund --no-audit "$work"/*.tgz
env -i HOME="$HOME" PATH="$PATH" node --input-type=module <<'JS'
import assert from "node:assert/strict";
import {mkdirSync,writeFileSync,readFileSync,readdirSync} from "node:fs";
import {homedir} from "node:os";
import tracing, {configuration} from "@userzero/pi-kitestring";
import opencode, {configuration as opencodeConfiguration} from "@userzero/opencode-kitestring";
import {configuration as claudeConfiguration} from "../plugin/hook.mjs";
const manifests=["pi","opencode"].map(name=>{
  const pkg=`node_modules/@userzero/${name}-kitestring`;
  assert.deepEqual(readdirSync(pkg).sort(),["LICENSE","README.md","index.js","package.json"]);
  const manifest=JSON.parse(readFileSync(pkg+"/package.json"));
  assert.equal(manifest.license,"MIT");
  assert(!manifest.dependencies);
  return manifest;
});
assert.deepEqual(manifests[0].pi.extensions,["./index.js"]);
const dir=homedir()+"/.config/kitestring";
mkdirSync(dir,{recursive:true});
writeFileSync(dir+"/access.json",JSON.stringify({url:"https://proxy.invalid/v1/traces",token:"local-fixture"}),{mode:0o600});
assert.equal(configuration().url,"https://proxy.invalid/v1/traces");
const events={};
tracing({on(name,fn){events[name]=fn}});
assert.equal(typeof events.agent_settled,"function");
assert.deepEqual(opencodeConfiguration(),configuration());
assert.deepEqual(claudeConfiguration(),configuration());
assert.equal(opencode.id,"userzero.kitestring");
assert.equal(typeof opencode.setup,"function");
console.log("Packaged integrations load with no checkout dependencies.");
JS
