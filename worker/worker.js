// Deutsch Lernen bei mir - FreeModel proxy (Cloudflare Worker)
// API key lives ONLY as Worker secret FREEMODEL_API_KEY. Never in app/repo.
// All connected FreeModel chat models, cheapest/fastest first. If one
// fails (timeout, 429, 5xx, empty or non-JSON reply) the next is tried
// automatically, so Website + Application keep working. The model list
// is fixed server-side: clients cannot choose a model or spend freely.
const MODELS = [
  "claude-haiku-5.5",
  "gpt-6-luna",
  "deepseek-v4.1-flash-1017",
  "glm-5.3-flash",
  "grok-4.7",
  "gpt-6.2-astra",
];
const MODEL = MODELS[0];
const MODEL_TIMEOUT_MS = 8000;
const TOTAL_DEADLINE_MS = 20000; /* whole fallback chain, app waits 25s */
const MAX_BODY_BYTES = 65536;    /* /chat JSON cap, checked before parse */
const MAX_AUDIO_BODY_BYTES = 6500000; /* /transcribe JSON cap */
const DAILY_MAX_PER_IP = 300;    /* per-isolate daily cap, on top of 20/min */
const ALLOWED_ORIGINS = new Set([
  "https://nyihtut6667-hub.github.io",
  "https://lernen-update.nyihtut6667.workers.dev",
  "http://127.0.0.1:8767", "http://localhost:8767",
]);
const hits = new Map(); // ip -> [timestamps] (per-isolate rate limit)
function originAllowed(origin) {
  return ALLOWED_ORIGINS.has(origin) || origin === "null" ||
    /^http:\/\/(127\.0\.0\.1|localhost):\d+$/.test(origin || "");
}
function cors(origin) {
  const ok = originAllowed(origin);
  return {
    "Access-Control-Allow-Origin": ok ? origin : "https://nyihtut6667-hub.github.io",
    "Access-Control-Allow-Methods": "POST, GET, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type",
    "Vary": "Origin",
  };
}
function json(obj, status, origin) {
  return new Response(JSON.stringify(obj), { status, headers: { "Content-Type": "application/json", ...cors(origin) } });
}
const dailyHits = new Map(); // ip -> {day, count}
function rateLimited(ip) {
  const now = Date.now(), win = 60_000, max = 20;
  const arr = (hits.get(ip) || []).filter(t => now - t < win);
  arr.push(now); hits.set(ip, arr);
  if (hits.size > 5000) hits.clear();
  const day = new Date(now).toISOString().slice(0, 10);
  const d = dailyHits.get(ip);
  if (!d || d.day !== day) dailyHits.set(ip, { day, count: 1 });
  else d.count++;
  if (dailyHits.size > 5000) dailyHits.clear();
  return arr.length > max || dailyHits.get(ip).count > DAILY_MAX_PER_IP;
}
async function readJsonCapped(request, maxBytes) {
  const len = Number(request.headers.get("Content-Length") || 0);
  if (len > maxBytes) return null;
  const text = await request.text();
  if (text.length > maxBytes) return null;
  return JSON.parse(text);
}
const SYSTEM = `You are a friendly German tutor for a Myanmar learner in Germany.
Reply ONLY with valid JSON, no markdown fences:
{"reply_de":"...","reply_my":"...","corrected":"...","natural":"...","fixes":[{"wrong":"...","right":"...","why_my":"..."}]}
Rules: reply_de is your natural German reply/question at the learner level (short, A1-B2 as given).
reply_my is a short Burmese explanation/translation of reply_de.
corrected is the learner's sentence corrected (same meaning), or "" if not applicable.
natural is a more natural German version, or "".
fixes lists each grammar/vocabulary mistake with a short Burmese why_my. Empty array if correct.
For Q&A mode: answer the question helpfully in reply_de (German example) + reply_my (Burmese explanation), corrected/natural/fixes empty.
For writing mode: correct the writing, explain in Burmese, give natural version.
Never invent official/legal deadlines. Keep everything short and clear.`;

/* ---- Small backend: opt-in progress sync + item reports (D1) ----
   No account, no email. The recovery code is the only credential:
   client generates 20 crypto-random chars, server stores SHA-256 of the
   normalized code only. Reports store aggregate counters only (no IP,
   no personal data). Drafts/notes are stripped client-side before sync. */
const SYNC_MAX_BODY = 600000;          /* progress JSON cap, bytes-ish */
const SYNC_TTL_MS = 365 * 24 * 3600 * 1000;
const REPORT_KINDS = new Set(["confusing", "wrong", "sound", "other"]);
const syncHits = new Map();            /* ip -> [ts], generous for CGNAT */
function syncRateLimited(ip, max) {
  const now = Date.now();
  const arr = (syncHits.get(ip) || []).filter(x => now - x < 60000);
  arr.push(now); syncHits.set(ip, arr);
  if (syncHits.size > 5000) syncHits.clear();
  return arr.length > max;
}
function normalizeCode(raw) {
  const c = String(raw || "").toUpperCase().replace(/[^A-Z0-9]/g, "");
  return /^[A-Z0-9]{16,32}$/.test(c) ? c : "";
}
async function codeHash(code) {
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode("lernen-sync-v1:" + code));
  return [...new Uint8Array(buf)].map(b => b.toString(16).padStart(2, "0")).join("");
}
function progressShapeOk(v, depth) {
  if (depth > 6) return false;
  if (Array.isArray(v)) return v.length <= 2000 && v.every(x => progressShapeOk(x, depth + 1));
  if (v && typeof v === "object") {
    const keys = Object.keys(v);
    if (keys.length > 3000) return false;
    return keys.every(k => k !== "__proto__" && k !== "constructor" &&
      k !== "prototype" && progressShapeOk(v[k], depth + 1));
  }
  return v === null || ["string", "number", "boolean"].includes(typeof v);
}
async function handleSyncReport(request, env, url, origin) {
  if (!env.DB) return json({ error: "sync_unavailable" }, 503, origin);
  if (!originAllowed(origin)) return json({ error: "origin_not_allowed" }, 403, origin);
  const ip = request.headers.get("CF-Connecting-IP") || "unknown";
  let body;
  try { body = await readJsonCapped(request, SYNC_MAX_BODY); }
  catch { return json({ error: "bad_json" }, 400, origin); }
  if (!body) return json({ error: "body_too_large" }, 413, origin);
  const now = Date.now();

  if (url.pathname === "/report") {
    if (syncRateLimited(ip, 30)) return json({ error: "rate_limited" }, 429, origin);
    const kind = REPORT_KINDS.has(body.kind) ? body.kind : "";
    /* Item is an app item id / short German text only. Strip controls,
       cap by code points so Burmese combining marks are not split. */
    const item = [...String(body.item || "").replace(/[\u0000-\u001f\u007f]/g, " ").trim()]
      .slice(0, 80).join("");
    if (!kind || item.length < 1) return json({ error: "bad_report" }, 400, origin);
    await env.DB.prepare(
      "INSERT INTO reports (item, kind, count, last_at) VALUES (?1, ?2, 1, ?3) " +
      "ON CONFLICT(item, kind) DO UPDATE SET count = count + 1, last_at = ?3")
      .bind(item, kind, now).run();
    return json({ ok: true }, 200, origin);
  }

  const code = normalizeCode(body.code);
  if (!code) return json({ error: "bad_code" }, 400, origin);
  const hash = await codeHash(code);

  if (url.pathname === "/sync/load") {
    if (syncRateLimited(ip, 30)) return json({ error: "rate_limited" }, 429, origin);
    const row = await env.DB.prepare(
      "SELECT progress, version, updated_at, expires_at FROM sync_progress WHERE code_hash = ?1")
      .bind(hash).first();
    if (!row) return json({ error: "not_found" }, 404, origin);
    if (row.expires_at < now) {
      await env.DB.prepare("DELETE FROM sync_progress WHERE code_hash = ?1").bind(hash).run();
      return json({ error: "expired" }, 410, origin);
    }
    let progress = null;
    try { progress = JSON.parse(row.progress); } catch {}
    if (!progress) return json({ error: "corrupt" }, 500, origin);
    return json({ ok: true, progress, version: row.version, updated_at: row.updated_at }, 200, origin);
  }

  if (url.pathname === "/sync/delete") {
    if (syncRateLimited(ip, 10)) return json({ error: "rate_limited" }, 429, origin);
    const r = await env.DB.prepare("DELETE FROM sync_progress WHERE code_hash = ?1").bind(hash).run();
    return json({ ok: true, deleted: !!(r.meta && r.meta.changes) }, 200, origin);
  }

  if (url.pathname === "/sync/rotate") {
    if (syncRateLimited(ip, 10)) return json({ error: "rate_limited" }, 429, origin);
    const next = normalizeCode(body.new_code);
    if (!next || next === code) return json({ error: "bad_code" }, 400, origin);
    const nextHash = await codeHash(next);
    const r = await env.DB.prepare(
      "UPDATE sync_progress SET code_hash = ?1, updated_at = ?2, expires_at = ?3 " +
      "WHERE code_hash = ?4 AND expires_at >= ?2")
      .bind(nextHash, now, now + SYNC_TTL_MS, hash).run();
    if (!r.meta || !r.meta.changes) return json({ error: "not_found" }, 404, origin);
    return json({ ok: true }, 200, origin);
  }

  if (url.pathname === "/sync/save") {
    if (syncRateLimited(ip, 60)) return json({ error: "rate_limited" }, 429, origin);
    const progress = body.progress;
    if (!progress || typeof progress !== "object" || Array.isArray(progress) ||
        progress.app !== "Deutsch Lernen bei mir" || !progressShapeOk(progress, 0))
      return json({ error: "bad_progress" }, 400, origin);
    const text = JSON.stringify(progress);
    if (text.length > 524288) return json({ error: "body_too_large" }, 413, origin);
    const base = Math.max(0, Math.floor(Number(body.base_version) || 0));
    const expires = now + SYNC_TTL_MS;   /* sliding renewal on every write */
    if (base === 0) {
      /* Create only. Opportunistic expiry cleanup keeps the table small. */
      await env.DB.prepare("DELETE FROM sync_progress WHERE expires_at < ?1").bind(now).run();
      const r = await env.DB.prepare(
        "INSERT INTO sync_progress (code_hash, progress, version, updated_at, expires_at) " +
        "VALUES (?1, ?2, 1, ?3, ?4) ON CONFLICT(code_hash) DO NOTHING")
        .bind(hash, text, now, expires).run();
      if (r.meta && r.meta.changes)
        return json({ ok: true, version: 1, updated_at: now }, 200, origin);
      const row = await env.DB.prepare(
        "SELECT version, updated_at, expires_at FROM sync_progress WHERE code_hash = ?1")
        .bind(hash).first();
      if (row && row.expires_at < now) {
        await env.DB.prepare("DELETE FROM sync_progress WHERE code_hash = ?1").bind(hash).run();
        return json({ error: "expired" }, 410, origin);
      }
      return json({ error: "conflict", version: row ? row.version : 0,
        updated_at: row ? row.updated_at : 0 }, 409, origin);
    }
    /* Atomic compare-and-swap: one statement, no SELECT-then-UPDATE race. */
    const r = await env.DB.prepare(
      "UPDATE sync_progress SET progress = ?1, version = version + 1, " +
      "updated_at = ?2, expires_at = ?3 " +
      "WHERE code_hash = ?4 AND version = ?5 AND expires_at >= ?2")
      .bind(text, now, expires, hash, base).run();
    if (r.meta && r.meta.changes)
      return json({ ok: true, version: base + 1, updated_at: now }, 200, origin);
    const row = await env.DB.prepare(
      "SELECT version, updated_at, expires_at FROM sync_progress WHERE code_hash = ?1")
      .bind(hash).first();
    if (!row) return json({ error: "not_found" }, 404, origin);
    if (row.expires_at < now) return json({ error: "expired" }, 410, origin);
    return json({ error: "conflict", version: row.version, updated_at: row.updated_at }, 409, origin);
  }
  return json({ error: "not_found" }, 404, origin);
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const origin = request.headers.get("Origin") || "";
    if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: cors(origin) });
    if (url.pathname === "/health") return json({ ok: true, fallback: true, secret_set: !!env.FREEMODEL_API_KEY, ai_enabled: env.AI_ENABLED !== "0", sync: !!env.DB }, 200, origin);
    if (request.method === "POST" &&
        ["/sync/save", "/sync/load", "/sync/delete", "/sync/rotate", "/report"].includes(url.pathname))
      return handleSyncReport(request, env, url, origin);
    if (url.pathname === "/transcribe" && request.method === "POST") {
      if (!originAllowed(origin))
        return json({ error: "origin_not_allowed" }, 403, origin);
      if (env.AI_ENABLED === "0") return json({ error: "ai_disabled" }, 503, origin);
      const ip2 = request.headers.get("CF-Connecting-IP") || "unknown";
      if (rateLimited(ip2)) return json({ error: "rate_limited", retry_after_s: 60 }, 429, origin);
      if (!env.FREEMODEL_API_KEY) return json({ error: "setup_needed" }, 503, origin);
      let b;
      try { b = await readJsonCapped(request, MAX_AUDIO_BODY_BYTES); }
      catch { return json({ error: "bad_json" }, 400, origin); }
      if (!b) return json({ error: "body_too_large" }, 413, origin);
      const b64 = String(b.audio_b64 || "");
      if (!b64 || b64.length > 6000000) return json({ error: "bad_audio" }, 400, origin);
      const fmt = ["wav", "mp3", "m4a", "webm", "ogg"].includes(b.format) ? b.format : "wav";
      // Try OpenAI-style audio transcription first, then chat audio input.
      try {
        const bin = Uint8Array.from(atob(b64), c => c.charCodeAt(0));
        const form = new FormData();
        form.append("file", new Blob([bin], { type: "audio/" + fmt }), "audio." + fmt);
        form.append("model", "whisper-1");
        form.append("language", "de");
        const up = await fetch("https://freemodel.in/v1/audio/transcriptions", {
          method: "POST",
          headers: { "Authorization": `Bearer ${env.FREEMODEL_API_KEY}` },
          body: form, signal: AbortSignal.timeout(20000) });
        if (up.ok) {
          const d = await up.json().catch(() => null);
          const text = d && String(d.text || "").trim();
          if (text) return json({ text, engine: "whisper" }, 200, origin);
        }
      } catch {}
      return json({ error: "transcription_unavailable" }, 502, origin);
    }
    if (url.pathname !== "/chat" || request.method !== "POST") return json({ error: "not_found" }, 404, origin);
    if (!originAllowed(origin))
      return json({ error: "origin_not_allowed" }, 403, origin);
    if (env.AI_ENABLED === "0") return json({ error: "ai_disabled" }, 503, origin);
    const ip = request.headers.get("CF-Connecting-IP") || "unknown";
    if (rateLimited(ip)) return json({ error: "rate_limited", retry_after_s: 60 }, 429, origin);
    if (!env.FREEMODEL_API_KEY) return json({ error: "setup_needed", detail: "Worker secret FREEMODEL_API_KEY is not set yet." }, 503, origin);
    let body;
    try { body = await readJsonCapped(request, MAX_BODY_BYTES); }
    catch { return json({ error: "bad_json" }, 400, origin); }
    if (!body) return json({ error: "body_too_large" }, 413, origin);
    const mode = ["conversation", "qa", "writing"].includes(body.mode) ? body.mode : "conversation";
    const level = ["A1", "A2", "B1", "B2"].includes(body.level) ? body.level : "A1";
    const topic = String(body.topic || "").slice(0, 60);
    const text = String(body.text || "").trim().slice(0, 1500);
    if (!text) return json({ error: "empty_text" }, 400, origin);
    const history = Array.isArray(body.history) ? body.history.slice(-6) : [];
    const messages = [{ role: "system", content: SYSTEM }];
    for (const h of history) {
      if (h && (h.role === "user" || h.role === "assistant") && h.content)
        messages.push({ role: h.role, content: String(h.content).slice(0, 600) });
    }
    messages.push({ role: "user", content: `Mode: ${mode}. Level: ${level}. Topic: ${topic || "Alltag"}.\nLearner: ${text}` });
    // Try every connected FreeModel model in order until one returns a
    // usable JSON tutor reply. Auth errors (401/403) stop early: the key
    // itself is the problem, other models would fail the same way.
    let lastStatus = 0, rawFallback = null, attempts = 0;
    const deadline = Date.now() + TOTAL_DEADLINE_MS;
    for (const model of MODELS) {
      const remaining = deadline - Date.now();
      if (remaining < 1500) break;
      attempts++;
      let upstream;
      try {
        upstream = await fetch("https://freemodel.in/v1/chat/completions", {
          method: "POST",
          headers: { "Content-Type": "application/json", "Authorization": `Bearer ${env.FREEMODEL_API_KEY}` },
          body: JSON.stringify({ model, messages, max_tokens: 600, temperature: 0.4 }),
          signal: AbortSignal.timeout(Math.min(MODEL_TIMEOUT_MS, remaining)),
        });
      } catch { lastStatus = 0; continue; }
      if (!upstream.ok) {
        lastStatus = upstream.status;
        if (upstream.status === 401 || upstream.status === 403) break;
        continue;
      }
      const data = await upstream.json().catch(() => null);
      const content = data?.choices?.[0]?.message?.content || "";
      if (!content.trim()) continue;
      let parsed = null;
      try { parsed = JSON.parse(content.replace(/^```(?:json)?\s*|\s*```$/g, "")); } catch {}
      if (!parsed || typeof parsed.reply_de !== "string" || !parsed.reply_de.trim()) {
        if (!rawFallback) rawFallback = { content, model };
        continue;
      }
      return json({
        reply_de: String(parsed.reply_de || "").slice(0, 800),
        reply_my: String(parsed.reply_my || "").slice(0, 800),
        corrected: String(parsed.corrected || "").slice(0, 800),
        natural: String(parsed.natural || "").slice(0, 800),
        fixes: Array.isArray(parsed.fixes) ? parsed.fixes.slice(0, 8).map(f => ({
          wrong: String(f.wrong || "").slice(0, 120), right: String(f.right || "").slice(0, 120),
          why_my: String(f.why_my || "").slice(0, 300) })) : [],
        model, attempts,
      }, 200, origin);
    }
    if (rawFallback)
      return json({ reply_de: rawFallback.content.slice(0, 800), reply_my: "", corrected: "", natural: "", fixes: [], model: rawFallback.model, attempts }, 200, origin);
    return json({ error: "upstream_error", status: lastStatus, attempts }, lastStatus === 429 ? 429 : 502, origin);
  }
};
