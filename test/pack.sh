#!/bin/sh
# Exercise the only published artifact without a registry, real credentials or Pi home.
set -eu
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
cmp LICENSE integrations/pi/LICENSE
npm pack ./integrations/pi --pack-destination "$work"
mkdir "$work/home" "$work/client"
cd "$work/client"
export HOME="$work/home"
npm install --offline --ignore-scripts --no-fund --no-audit "$work"/*.tgz
env -i HOME="$HOME" PATH="$PATH" node --input-type=module <<'JS'
import assert from "node:assert/strict";
import {mkdirSync,writeFileSync,readFileSync,readdirSync} from "node:fs";
import {homedir} from "node:os";
import tracing, {configuration} from "@userzero/pi-kitestring";
const pkg="node_modules/@userzero/pi-kitestring";
assert.deepEqual(readdirSync(pkg).sort(),["LICENSE","README.md","index.js","package.json"]);
const manifest=JSON.parse(readFileSync(pkg+"/package.json"));
assert.equal(manifest.license,"MIT");
assert.deepEqual(manifest.pi.extensions,["./index.js"]);
assert(!manifest.dependencies);
const dir=homedir()+"/.config/kitestring";
mkdirSync(dir,{recursive:true});
writeFileSync(dir+"/access.json",JSON.stringify({url:"https://proxy.invalid/v1/traces",token:"local-fixture"}),{mode:0o600});
assert.equal(configuration().url,"https://proxy.invalid/v1/traces");
const events={};
tracing({on(name,fn){events[name]=fn}});
assert.equal(typeof events.agent_settled,"function");
console.log("Packaged Pi extension loads with no checkout dependencies.");
JS
