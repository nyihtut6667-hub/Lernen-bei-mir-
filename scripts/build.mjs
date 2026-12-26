#!/usr/bin/env node
/* The app ships as ONE file (docs/index.html) so Website and the
   Android Application auto-sync the same bytes. Source lives in
   src/ parts; this script joins them back into that one file.
   node scripts/build.mjs          rebuild docs/index.html from src/
   node scripts/build.mjs --check  fail if docs/index.html differs */
import { readFileSync, writeFileSync, existsSync } from "node:fs";

export const PARTS = [
  "src/01-head.html",
  "src/02-body.html",
  "src/03-app.html",
  "src/04-tail.html",
];

export function buildHtml() {
  return PARTS.map((p) => readFileSync(p, "utf8")).join("");
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const html = buildHtml();
  if (process.argv.includes("--check")) {
    const current = existsSync("docs/index.html")
      ? readFileSync("docs/index.html", "utf8") : "";
    if (current !== html) {
      console.error("docs/index.html differs from src/ parts. " +
        "Edit src/ then run: node scripts/build.mjs");
      process.exit(1);
    }
    console.log("src/ parts match docs/index.html (" + html.length + " chars)");
  } else {
    writeFileSync("docs/index.html", html);
    console.log("wrote docs/index.html (" + html.length + " chars)");
  }
}
