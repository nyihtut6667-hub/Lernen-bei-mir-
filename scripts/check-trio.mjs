#!/usr/bin/env node
/* Release gate: the coherent trio must agree before anything ships.
   docs/index.html meta build == APP_BUILD == version.json build,
   APP_BUILD_ID == version.json buildId, sw cache version present,
   every inline script parses, src/ parts rebuild docs/index.html,
   no duplicated large data-URI images. */
import { readFileSync, existsSync } from "node:fs";
import vm from "node:vm";
import { buildHtml } from "./build.mjs";

const fail = [];
const html = readFileSync("docs/index.html", "utf8");
const version = JSON.parse(readFileSync("docs/version.json", "utf8"));
const sw = readFileSync("docs/sw.js", "utf8");

const meta = (html.match(/<meta name="build" content="([^"]*)" \/>/) || [])[1];
const appBuild = (html.match(/const APP_BUILD = "([^"]*)";/) || [])[1];
const appBuildId = Number((html.match(/const APP_BUILD_ID = (\d+);/) || [])[1]);
if (!meta || meta !== appBuild || meta !== version.build)
  fail.push(`build mismatch meta=${meta} APP_BUILD=${appBuild} version.json=${version.build}`);
if (!appBuildId || appBuildId !== version.buildId)
  fail.push(`buildId mismatch APP_BUILD_ID=${appBuildId} version.json=${version.buildId}`);
if (typeof version.aiEnabled !== "boolean")
  fail.push("version.json aiEnabled must be true or false");
if (!/deutsch-lernen-bei-mir-v\d+/.test(sw))
  fail.push("sw.js cache name has no version");

/* inline scripts must parse */
const scripts = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((m) => m[1]);
scripts.forEach((code, i) => {
  try { new vm.Script(code); }
  catch (e) { fail.push(`inline script ${i} does not parse: ${e.message}`); }
});
try { new vm.Script(sw); } catch (e) { fail.push("sw.js does not parse: " + e.message); }

/* src parts rebuild the shipped file */
if (existsSync("src/01-head.html")) {
  try {
    if (buildHtml() !== html)
      fail.push("docs/index.html differs from src/ parts (run node scripts/build.mjs)");
  } catch (e) { fail.push("src build failed: " + e.message); }
}

/* no duplicated large embedded images */
const uris = [...html.matchAll(/data:image\/[a-z+]+;base64,([A-Za-z0-9+/=]{4000,})/g)]
  .map((m) => m[1]);
const seen = new Map();
for (const u of uris) seen.set(u, (seen.get(u) || 0) + 1);
for (const [u, n] of seen)
  /* the app icon legitimately appears 3x: favicon, apple-touch-icon, CSS var */
  if (n > 3) fail.push(`embedded image duplicated ${n}x (${u.length} chars)`);

console.log(`build ${version.build} id ${version.buildId} aiEnabled=${version.aiEnabled}`);
console.log(`index.html ${html.length} chars, ${scripts.length} inline scripts, ` +
  `${uris.length} embedded images`);
if (fail.length) {
  console.error("CHECK FAILED:\n- " + fail.join("\n- "));
  process.exit(1);
}
console.log("trio check PASS");
