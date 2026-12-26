#!/usr/bin/env node
/* Stamp one build name/id everywhere it must agree:
   docs/index.html (meta + APP_BUILD + APP_BUILD_ID), src parts,
   docs/version.json, docs/sw.js cache name.
   Usage: node scripts/stamp-build.mjs 2.0.17 2026122617 [--sw 50] [--ai on|off]
   Rollback = stamp the OLD content with a NEW higher buildId (see ROLLBACK.md). */
import { readFileSync, writeFileSync, existsSync } from "node:fs";

const [build, idArg] = process.argv.slice(2);
const buildId = Number(idArg);
if (!build || !Number.isInteger(buildId) || buildId <= 0) {
  console.error("usage: stamp-build.mjs <build> <buildId> [--sw N] [--ai on|off]");
  process.exit(2);
}
const args = process.argv.slice(4);
const opt = (name) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : null;
};

function stampHtml(path) {
  if (!existsSync(path)) return;
  let s = readFileSync(path, "utf8");
  const before = s;
  s = s.replace(/<meta name="build" content="[^"]*" \/>/,
    `<meta name="build" content="${build}" />`);
  s = s.replace(/const APP_BUILD = "[^"]*";/, `const APP_BUILD = "${build}";`);
  s = s.replace(/const APP_BUILD_ID = \d+;/, `const APP_BUILD_ID = ${buildId};`);
  if (s !== before) { writeFileSync(path, s); console.log("stamped", path); }
}
stampHtml("docs/index.html");
for (const p of ["src/01-head.html", "src/03-app.html"]) stampHtml(p);

const vPath = "docs/version.json";
const v = existsSync(vPath) ? JSON.parse(readFileSync(vPath, "utf8")) : {};
v.build = build;
v.buildId = buildId;
v.app = v.app || "Deutsch Lernen bei mir";
const ai = opt("--ai");
if (ai === "on") v.aiEnabled = true;
if (ai === "off") v.aiEnabled = false;
if (v.aiEnabled === undefined) v.aiEnabled = true;
writeFileSync(vPath, JSON.stringify(v) + "\n");
console.log("stamped", vPath, JSON.stringify(v));

const sw = opt("--sw");
if (sw) {
  const p = "docs/sw.js";
  let s = readFileSync(p, "utf8");
  s = s.replace(/deutsch-lernen-bei-mir-v\d+/, `deutsch-lernen-bei-mir-v${sw}`);
  writeFileSync(p, s);
  console.log("stamped", p, "cache v" + sw);
}
