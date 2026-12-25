// Flashcards pronunciation check (Issue #1) — run: node tests/pronunciation-check.test.mjs
// Extracts vmNorm/vmAnswerCheck/pronCheck from docs/index.html and stubs
// SpeechRecognition / MediaRecorder. No audio leaves the device in the app.
import { readFileSync } from "node:fs";
import assert from "node:assert";

const html = readFileSync(new URL("../docs/index.html", import.meta.url), "utf8");
assert.ok(html.includes("🎤 အသံထွက်နဲ့ စစ်မယ် / Check pronunciation"), "button label");
assert.ok(html.includes('id="cardSay"'), "flashcard button");
assert.ok(html.includes('rec.lang = "de-DE"'), "de-DE");
assert.ok(html.includes("rec.interimResults = false"), "interimResults false");

function fn(name) {
  const i = html.indexOf(`function ${name}(`);
  assert.ok(i >= 0, name);
  const j = html.indexOf("\nfunction ", i + 10);
  return html.slice(i, j);
}
const code = [fn("vmNorm"), fn("vmAnswerCheck"),
  "let pronActiveStop = null;\n" + fn("stopPronCheck"), fn("pronCheck")].join("\n");

const esc = s => String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;");
const listenRow = t => "[listen:" + t + "]";
const stopAudio = () => {};
const documentStub = { body: { contains: () => true } };
const make = new Function("esc", "listenRow", "stopAudio", "document",
  code + "\nreturn { vmNorm, vmAnswerCheck, pronCheck, stopPronCheck };");
const { vmAnswerCheck, pronCheck, stopPronCheck } =
  make(esc, listenRow, stopAudio, documentStub);

const w = { article: "der", de: "Apfel" };
const mkBtn = () => ({ textContent: "🎤 အသံထွက်နဲ့ စစ်မယ် / Check pronunciation",
  dataset: {}, classList: { add() {}, remove() {} },
  setAttribute() {}, removeAttribute() {} });
const tick = (ms = 60) => new Promise(r => setTimeout(r, ms));
const setNav = v => Object.defineProperty(globalThis, "navigator",
  { value: v, configurable: true });

// Normalization / matching
assert.equal(vmAnswerCheck(w, "Der Apfel.").ok, true);
assert.equal(vmAnswerCheck(w, "apfel").ok, true);
assert.equal(vmAnswerCheck(w, "die Apfel").ok, false);
assert.equal(vmAnswerCheck({ de: "pünktlich" }, "Pünktlich!").ok, true);

// Unsupported SR + no recorder: honest fallback, TTS stays available
globalThis.window = {}; setNav({});
let btn = mkBtn(), out = { dataset: {} };
pronCheck(w, btn, out); await tick();
assert.ok(out.innerHTML.includes("der Apfel") && out.innerHTML.includes("[listen:"));

// SR network error -> record-and-compare fallback, stop -> playback
globalThis.window = { SpeechRecognition: class {
  start() { setTimeout(() => this.onerror({ error: "network" }), 5); }
  abort() {} stop() {}
} };
setNav({ mediaDevices: { getUserMedia: async () =>
  ({ getTracks: () => [{ stop() {} }] }) } });
globalThis.MediaRecorder = class {
  constructor() { this.mimeType = "audio/webm"; }
  start() { this.ondataavailable({ data: { size: 3 } }); }
  stop() { this.onstop(); }
};
globalThis.URL.createObjectURL = () => "blob:test";
btn = mkBtn(); out = { dataset: {} };
pronCheck(w, btn, out); await tick(90);
assert.ok(btn.textContent.includes("သွင်းနေတယ်"), "recording state");
assert.equal(out.dataset.state, "listening");
btn._pronStop(); await tick(20); // duplicate-start tap = stop
assert.ok(out.innerHTML.includes("blob:test"), "own-voice playback");

// SR success via alternative transcript
globalThis.window = { SpeechRecognition: class {
  start() { setTimeout(() => this.onresult({ results: [
    Object.assign([{ transcript: "der Affel" }, { transcript: "der Apfel" }],
      { isFinal: true })] }), 5); }
  stop() {}
} };
btn = mkBtn(); out = { dataset: {} };
pronCheck(w, btn, out); await tick(90);
assert.ok(out.innerHTML.includes("မှန်တယ်"), "success result");
assert.equal(out.dataset.state, "result");

// SR mismatch shows recognized words + correct target, no fake score
globalThis.window = { SpeechRecognition: class {
  start() { setTimeout(() => this.onresult({ results: [
    Object.assign([{ transcript: "die Birne" }], { isFinal: true })] }), 5); }
  stop() {}
} };
btn = mkBtn(); out = { dataset: {} };
pronCheck(w, btn, out); await tick(90);
assert.ok(out.innerHTML.includes("die Birne") && out.innerHTML.includes("der Apfel"));

// Permission denied in fallback: actionable message
globalThis.window = {};
setNav({ mediaDevices: { getUserMedia: async () => { throw new Error("denied"); } } });
btn = mkBtn(); out = { dataset: {} };
pronCheck(w, btn, out); await tick();
assert.ok(out.textContent.includes("Microphone"));

// Cleanup on card change: stopPronCheck ends an active session
globalThis.window = { SpeechRecognition: class {
  start() {} stop() { this.stopped = true; } abort() {}
} };
btn = mkBtn(); out = { dataset: {} };
pronCheck(w, btn, out); await tick(20);
stopPronCheck(); await tick(20);
assert.equal(out.dataset.state, "ready");

console.log("pronunciation-check: all tests PASS");
process.exit(0);
