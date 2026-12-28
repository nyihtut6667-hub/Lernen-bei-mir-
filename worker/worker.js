// Deutsch Lernen bei mir - FreeModel proxy (Cloudflare Worker)
// API key lives ONLY as Worker secret FREEMODEL_API_KEY. Never in app/repo.
// All connected FreeModel chat models, cheapest/fastest first. If one
// fails (timeout, 429, 5xx, empty or non-JSON reply) the next is tried
// automatically, so Website + Application keep working. The model list
// is fixed server-side: clients cannot choose a model or spend freely.
/* Deep-quality routing (2026-12-27): Nyi always wants Deep answers, no
   Fast/Deep button. User-facing deep tasks race the two most reliable
   models and take the first reply that passes the quality gate, then
   fall back through the rest. Lookup tasks (Artikel/Dict) stay
   sequential to save free quota. Model list fixed server-side. */
const ROUTES = {
  /* Hedged race: first two start together, later models join only if no
     quality answer yet (stagger ms), so a slow/429 model no longer blocks
     the queue for its full timeout. First quality-pass wins, rest aborted. */
  qa:           { models: ["claude-haiku-5.5", "gpt-6-luna", "gpt-6.2-astra", "grok-4.7", "deepseek-v4.1-flash-1017", "glm-5.3-flash"],
                  stagger: [0, 0, 4500, 9000, 14000, 19000],
                  maxTokens: 850, temperature: 0.3, perModelMs: 9000, deadlineMs: 26000 },
  writing:      { models: ["claude-haiku-5.5", "gpt-6-luna", "gpt-6.2-astra", "grok-4.7", "deepseek-v4.1-flash-1017", "glm-5.3-flash"],
                  stagger: [0, 0, 4500, 9000, 14000, 19000],
                  maxTokens: 850, temperature: 0.3, perModelMs: 9000, deadlineMs: 26000 },
  conversation: { models: ["claude-haiku-5.5", "gpt-6-luna", "gpt-6.2-astra", "glm-5.3-flash", "deepseek-v4.1-flash-1017", "grok-4.7"],
                  stagger: [0, 0, 4000, 8000, 12000, 16000],
                  maxTokens: 600, temperature: 0.5, perModelMs: 8000, deadlineMs: 22000 },
  artikel:      { models: ["claude-haiku-5.5", "gpt-6-luna", "gpt-6.2-astra", "deepseek-v4.1-flash-1017", "glm-5.3-flash", "grok-4.7"],
                  stagger: [0, 0, 3500, 7000, 10500, 14000],
                  maxTokens: 300, temperature: 0.2, perModelMs: 7000, deadlineMs: 16000 },
  dict:         { models: ["claude-haiku-5.5", "gpt-6-luna", "gpt-6.2-astra", "deepseek-v4.1-flash-1017", "glm-5.3-flash", "grok-4.7"],
                  stagger: [0, 0, 3500, 7000, 10500, 14000],
                  maxTokens: 450, temperature: 0.3, perModelMs: 7000, deadlineMs: 18000 },
};
const AI_VERSION = 6; /* security 9.5: aggregate caps, fail-closed AI limiter, strict input */ /* Deep-by-default, hedged race + lookup cache + 429 circuit breaker */
const MAX_BODY_BYTES = 65536;    /* /chat JSON cap, checked before parse */
const MAX_AUDIO_BODY_BYTES = 6500000; /* /transcribe JSON cap */
const DAILY_MAX_PER_IP = 300;    /* per-isolate daily cap, on top of 20/min */
const ALLOWED_ORIGINS = new Set([
  "https://nyihtut6667-hub.github.io",
  "https://lernen-update.nyihtut6667.workers.dev",
]);
const hits = new Map(); // ip -> [timestamps] (per-isolate rate limit)
function originAllowed(origin) {
  /* Production only: exact app origins, plus "null" for old Android
     WebView (strict-limited below). No localhost in production. */
  return ALLOWED_ORIGINS.has(origin) || origin === "null";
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
const SEC_HEADERS = {
  "X-Content-Type-Options": "nosniff",
  "X-Frame-Options": "DENY",
  "Referrer-Policy": "no-referrer",
  "Content-Security-Policy": "default-src 'none'; frame-ancestors 'none'",
  "Permissions-Policy": "camera=(), microphone=(), geolocation=()",
  "Strict-Transport-Security": "max-age=31536000; includeSubDomains",
  "Cache-Control": "no-store",
};
function json(obj, status, origin) {
  return new Response(JSON.stringify(obj), { status, headers: { "Content-Type": "application/json", ...SEC_HEADERS, ...cors(origin) } });
}
/* Global rate limit in D1 (hashed IP only, no raw IP stored).
   Per-isolate limit stays as fast first line. AI routes fail CLOSED
   on limiter error (quota protection); sync/report fail open so
   progress is never lost because of the limiter itself. An optional
   aggregate daily cap bounds distributed-IP quota drain. */
let rlReady = false;
async function globalRateLimited(env, ip, bucket, perMin, perDay, opts) {
  const failClosed = !!(opts && opts.failClosed);
  if (!env.DB) return failClosed;
  try {
    if (!rlReady) {
      await env.DB.prepare("CREATE TABLE IF NOT EXISTS rl_counters (k TEXT PRIMARY KEY, n INTEGER NOT NULL, exp INTEGER NOT NULL)").run();
      rlReady = true;
    }
    const now = Date.now();
    const h = [...new Uint8Array(await crypto.subtle.digest("SHA-256",
      new TextEncoder().encode("lernen-rl-v1:" + ip)))].map(b => b.toString(16).padStart(2, "0")).join("").slice(0, 32);
    const day = new Date(now).toISOString().slice(0, 10);
    const keys = [
      [bucket + ":m:" + h + ":" + Math.floor(now / 60000), perMin, now + 120000],
      [bucket + ":d:" + h + ":" + day, perDay, now + 90000000],
    ];
    if (opts && opts.aggregateDay)
      keys.push([bucket + ":all:" + day, opts.aggregateDay, now + 90000000]);
    for (const [k, max, exp] of keys) {
      const row = await env.DB.prepare(
        "INSERT INTO rl_counters (k, n, exp) VALUES (?1, 1, ?2) ON CONFLICT(k) DO UPDATE SET n = n + 1 RETURNING n"
      ).bind(k, exp).first();
      if (row && row.n > max) return true;
    }
    if (Math.random() < 0.01)
      await env.DB.prepare("DELETE FROM rl_counters WHERE exp < ?1").bind(now).run();
    return false;
  } catch { return failClosed; }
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
  const ct = (request.headers.get("Content-Type") || "").toLowerCase();
  if (!ct.startsWith("application/json")) return null;
  const len = Number(request.headers.get("Content-Length") || 0);
  if (!Number.isFinite(len) || len > maxBytes) return null;
  const buf = await request.arrayBuffer();
  if (buf.byteLength > maxBytes) return null;
  return JSON.parse(new TextDecoder().decode(buf));
}
const stripCtl = (v, cap) => String(v || "")
  .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, " ").slice(0, cap);
const SYSTEM = `You are a friendly German tutor for a Myanmar learner in Germany.
Always give DEEP-quality answers by default. The learner never wants a short shallow answer.
Reply ONLY with valid JSON, no markdown, no bold markers, no em dashes (use parentheses):
{"reply_de":"...","reply_my":"...","corrected":"...","natural":"...","fixes":[{"wrong":"...","right":"...","why_my":"..."}],"examples":[{"de":"...","my":"..."}],"mistake_my":"...","practice":"..."}

Mode qa (question): reply_de is the correct German answer or key German sentence. reply_my is a clear Burmese Deep explanation: meaning first, then why/how the rule works in simple words. For a noun always give article + plural (or kein Plural). For a verb give Präsens, Präteritum and Perfekt with hat/ist. examples: 2-3 natural German example sentences, each with a short Burmese translation in my. mistake_my: one common mistake Myanmar learners make here, in Burmese, or "" if none. practice: one short recall question for the learner (Burmese or simple German) that makes them use the answer. corrected/natural/fixes empty unless the learner wrote a German sentence to check.
Mode conversation: reply_de is your natural German reply plus ONE follow-up question at the learner level (A1-B2 as given), short enough to listen to. reply_my explains reply_de in Burmese and teaches the key phrase. corrected is the learner sentence corrected (same meaning), natural is a more natural version. fixes: at most 3 most important mistakes, each with short Burmese why_my. examples: 1-2 useful German phrases from this topic with Burmese meaning. mistake_my and practice: "" (the follow-up question is already in reply_de).
Mode writing: corrected is the full corrected text, natural is a more natural version at the same level. fixes: at most 3 most important mistakes with Burmese why_my explaining why. reply_de is one improved model sentence. reply_my is a Burmese summary of what to improve and why. examples: 2 better German sentences the learner can copy, with Burmese meaning. mistake_my: the single most repeated mistake pattern, in Burmese. practice: one short rewrite task in Burmese.

If the learner text itself contains explicit format instructions (for example: Reply ONLY compact JSON in reply_de, or give the closest German word in reply_de), follow those instructions exactly for reply_de and reply_my, and set examples/mistake_my/practice empty. Accuracy first: never invent words, articles, plurals or official/legal deadlines. If unsure, say so in Burmese instead of guessing.`;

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
  /* Global (cross-isolate) abuse limits for sync/report too. */
  const isReport = url.pathname === "/report";
  if (await globalRateLimited(env, ip, isReport ? "report" : "sync",
        isReport ? 10 : 60, isReport ? 200 : 3000,
        { aggregateDay: isReport ? 5000 : 100000 }))
    return json({ error: "rate_limited", retry_after_s: 60 }, 429, origin);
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
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const origin = request.headers.get("Origin") || "";
    if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: { ...SEC_HEADERS, ...cors(origin) } });
    if (url.pathname === "/health" && request.method === "GET") return json({ ok: true, ai_version: AI_VERSION }, 200, origin);
    if (request.method === "POST" &&
        ["/sync/save", "/sync/load", "/sync/delete", "/sync/rotate", "/report"].includes(url.pathname))
      return handleSyncReport(request, env, url, origin);
    if (url.pathname === "/transcribe" && request.method === "POST") {
      if (!originAllowed(origin))
        return json({ error: "origin_not_allowed" }, 403, origin);
      if (env.AI_ENABLED === "0") return json({ error: "ai_disabled" }, 503, origin);
      const ip2 = request.headers.get("CF-Connecting-IP") || "unknown";
      if (rateLimited(ip2)) return json({ error: "rate_limited", retry_after_s: 60 }, 429, origin);
      if (await globalRateLimited(env, ip2, "transcribe", 10, 100, { failClosed: true, aggregateDay: 500 }))
        return json({ error: "rate_limited", retry_after_s: 60 }, 429, origin);
      if (!env.FREEMODEL_API_KEY) return json({ error: "setup_needed" }, 503, origin);
      let b;
      try { b = await readJsonCapped(request, MAX_AUDIO_BODY_BYTES); }
      catch { return json({ error: "bad_json" }, 400, origin); }
      if (!b) return json({ error: "body_too_large" }, 413, origin);
      const b64 = String(b.audio_b64 || "");
      if (!b64 || b64.length > 6000000 || !/^[A-Za-z0-9+/]+={0,2}$/.test(b64))
        return json({ error: "bad_audio" }, 400, origin);
      const fmt = ["wav", "mp3", "m4a", "webm", "ogg"].includes(b.format) ? b.format : ""; 
      if (!fmt) return json({ error: "bad_audio" }, 400, origin);
      // Try OpenAI-style audio transcription first, then chat audio input.
      try {
        const bin = Uint8Array.from(atob(b64), c => c.charCodeAt(0));
        if (bin.length < 44 || bin.length > 4500000) return json({ error: "bad_audio" }, 400, origin);
        /* Magic-byte check so this cannot proxy arbitrary files. */
        const head = String.fromCharCode(...bin.slice(0, 12));
        const magicOk =
          (fmt === "wav" && head.startsWith("RIFF") && head.slice(8, 12) === "WAVE") ||
          (fmt === "ogg" && head.startsWith("OggS")) ||
          (fmt === "webm" && bin[0] === 0x1a && bin[1] === 0x45 && bin[2] === 0xdf && bin[3] === 0xa3) ||
          (fmt === "mp3" && (head.startsWith("ID3") || (bin[0] === 0xff && (bin[1] & 0xe0) === 0xe0))) ||
          (fmt === "m4a" && head.slice(4, 8) === "ftyp");
        if (!magicOk) return json({ error: "bad_audio" }, 400, origin);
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
    if (await globalRateLimited(env, ip, "chat", origin === "null" ? 5 : 20, origin === "null" ? 60 : 300, { failClosed: true, aggregateDay: 3000 }))
      return json({ error: "rate_limited", retry_after_s: 60 }, 429, origin);
    if (!env.FREEMODEL_API_KEY) return json({ error: "setup_needed" }, 503, origin);
    let body;
    try { body = await readJsonCapped(request, MAX_BODY_BYTES); }
    catch { return json({ error: "bad_json" }, 400, origin); }
    if (!body) return json({ error: "body_too_large" }, 413, origin);
    const mode = ["conversation", "qa", "writing"].includes(body.mode) ? body.mode : "conversation";
    const level = ["A1", "A2", "B1", "B2"].includes(body.level) ? body.level : "A1";
    const topic = stripCtl(body.topic, 60);
    const text = stripCtl(body.text, 1500).trim();
    if (!text) return json({ error: "empty_text" }, 400, origin);
    /* Task routing: explicit task from the app, else infer lookup prompts
       sent by older app versions so they keep their exact formats. */
    let task = ["qa", "writing", "conversation", "artikel", "dict"].includes(body.task) ? body.task : mode;
    if (task === "qa" && /^Artikel check:/.test(text)) task = "artikel";
    if (task === "qa" && /closest German word/.test(text)) task = "dict";
    const route = ROUTES[task] || ROUTES.qa;
    const history = Array.isArray(body.history) ? body.history.slice(-6) : [];
    const messages = [{ role: "system", content: SYSTEM }];
    for (const h of history) {
      if (h && (h.role === "user" || h.role === "assistant") && h.content)
        messages.push({ role: h.role, content: stripCtl(h.content, 600) });
    }
    messages.push({ role: "user", content: `Mode: ${mode}. Task: ${task}. Level: ${level}. Topic: ${topic || "Alltag"}.\nLearner: ${text}` });

    /* Exact-repeat cache for lookup/QA without history: Artikel, Dict and
       common questions answer instantly and save free quota. Only
       quality-passed replies are stored. Conversation/writing never cached. */
    const cacheable = !history.length && ["artikel", "dict", "qa"].includes(task);
    let cacheKey = null;
    if (cacheable && typeof caches !== "undefined") {
      try {
        const digest = await crypto.subtle.digest("SHA-256",
          new TextEncoder().encode(task + "|" + level + "|" + text.toLowerCase()));
        const hex = [...new Uint8Array(digest)].map(b => b.toString(16).padStart(2, "0")).join("");
        cacheKey = new Request("https://lernen-ai-cache.invalid/" + task + "/" + hex);
        const hit = await caches.default.match(cacheKey);
        if (hit) {
          const d = await hit.json().catch(() => null);
          if (d && d.reply_de) return json({ ...d, attempts: 0, task, cached: true }, 200, origin);
        }
      } catch {}
    }
    const storeCache = (d) => {
      if (!cacheKey || typeof caches === "undefined") return;
      try {
        const ttl = task === "qa" ? 86400 : 604800;
        const resp = new Response(JSON.stringify(d), { headers: {
          "Content-Type": "application/json", "Cache-Control": "public, max-age=" + ttl } });
        const put = caches.default.put(cacheKey, resp);
        if (ctx && ctx.waitUntil) ctx.waitUntil(put); else put.catch(() => {});
      } catch {}
    };

    /* 429 circuit breaker: when upstream quota is exhausted every model
       429s and learners wait the full deadline for nothing. After one
       all-429 request, fail fast for 10 minutes so the app shows its
       offline coach at once; cached Artikel/Dict/QA above still serve.
       Per-colo Cache API only, no extra binding. */
    const breakerKey = typeof caches !== "undefined"
      ? new Request("https://lernen-ai-cache.invalid/breaker/upstream-429") : null;
    if (breakerKey) {
      try {
        const open = await caches.default.match(breakerKey);
        if (open) {
          const until = Number(await open.text().catch(() => 0)) || 0;
          const retry = Math.max(1, Math.ceil((until - Date.now()) / 1000));
          if (retry > 1) return json({ error: "upstream_error", status: 429,
            attempts: 0, task, retry_after_s: retry }, 429, origin);
        }
      } catch {}
    }
    const tripBreaker = () => {
      if (!breakerKey) return;
      try {
        const resp = new Response(String(Date.now() + 600000), { headers: {
          "Content-Type": "text/plain", "Cache-Control": "public, max-age=600" } });
        const put = caches.default.put(breakerKey, resp);
        if (ctx && ctx.waitUntil) ctx.waitUntil(put); else put.catch(() => {});
      } catch {}
    };

    const clean = (v, cap) => String(v || "")
      .replace(/\*\*/g, "").replace(/\u2014/g, " - ").trim().slice(0, cap);
    const hasBurmese = (v) => /[\u1000-\u109f]/.test(String(v || ""));
    /* Quality gate: a Deep answer must actually explain in Burmese.
       Lookup tasks keep their own exact-format checks. */
    const qualityOk = (d) => {
      if (!d.reply_de) return false;
      if (task === "artikel") return /"article"\s*:\s*"(der|die|das|)"/.test(d.reply_de);
      if (!hasBurmese(d.reply_my)) return false;
      if (task === "qa" && d.reply_my.length < 60) return false;
      if (task === "writing" && !d.corrected && !d.fixes.length) return false;
      return true;
    };
    const shape = (parsed, model) => ({
      reply_de: clean(parsed.reply_de, 1200),
      reply_my: clean(parsed.reply_my, 1800),
      corrected: clean(parsed.corrected, 1200),
      natural: clean(parsed.natural, 1200),
      fixes: (Array.isArray(parsed.fixes) ? parsed.fixes : []).slice(0, 3).map(f => ({
        wrong: clean(f && f.wrong, 160), right: clean(f && f.right, 160),
        why_my: clean(f && f.why_my, 400) })).filter(f => f.wrong || f.right),
      examples: (Array.isArray(parsed.examples) ? parsed.examples : []).slice(0, 3).map(e => ({
        de: clean(e && e.de, 300), my: clean(e && e.my, 300) })).filter(e => e.de),
      mistake_my: clean(parsed.mistake_my, 500),
      practice: clean(parsed.practice, 400),
      model,
    });

    let attempts = 0, lastStatus = 0, authStop = false, candidate = null, count429 = 0, failCount = 0;
    const deadline = Date.now() + route.deadlineMs;
    /* One model call. Returns shaped reply, or null. Sets authStop on
       401/403 (key problem: other models would fail the same way). */
    const callModel = async (model, outerSignal) => {
      const remaining = deadline - Date.now();
      if (remaining < 1500 || authStop) return null;
      attempts++;
      let upstream;
      try {
        upstream = await fetch("https://freemodel.in/v1/chat/completions", {
          method: "POST",
          headers: { "Content-Type": "application/json", "Authorization": `Bearer ${env.FREEMODEL_API_KEY}` },
          body: JSON.stringify({ model, messages, max_tokens: route.maxTokens, temperature: route.temperature }),
          signal: outerSignal
            ? AbortSignal.any([outerSignal,
                AbortSignal.timeout(Math.min(route.perModelMs, remaining))])
            : AbortSignal.timeout(Math.min(route.perModelMs, remaining)),
        });
      } catch { return null; }
      if (!upstream.ok) {
        lastStatus = upstream.status;
        if (upstream.status === 401 || upstream.status === 403) authStop = true;
        if (upstream.status === 429) count429++;
        return null;
      }
      const data = await upstream.json().catch(() => null);
      const content = (data && data.choices && data.choices[0] &&
        data.choices[0].message && data.choices[0].message.content) || "";
      if (!String(content).trim()) return null;
      let parsed = null;
      try { parsed = JSON.parse(String(content).replace(/^```(?:json)?\s*|\s*```$/g, "")); } catch {}
      if (!parsed || typeof parsed.reply_de !== "string" || !parsed.reply_de.trim()) {
        /* Plain-text reply only as last-resort candidate, never raw JSON. */
        const plain = clean(content, 1200);
        if (plain && !plain.startsWith("{") && !plain.includes("reply_de") && !candidate)
          candidate = { reply_de: plain, reply_my: "", corrected: "", natural: "",
            fixes: [], examples: [], mistake_my: "", practice: "", model };
        return null;
      }
      return shape(parsed, model);
    };

    /* Hedged race across all models: later models join on the stagger
       schedule only while no quality answer has arrived, so one slow or
       429 model cannot hold the learner for its whole timeout. A reply
       that fails the gate is kept as candidate while others keep trying. */
    const winner = await new Promise((resolve) => {
      const ctl = new AbortController();
      let pending = route.models.length, settled = false;
      const timers = [];
      const finish = (d) => {
        if (settled) return; settled = true;
        timers.forEach(clearTimeout); ctl.abort(); resolve(d);
      };
      route.models.forEach((model, i) => {
        const start = () => {
          if (settled || authStop) { if (--pending === 0) finish(null); return; }
          callModel(model, ctl.signal).then((d) => {
            if (settled) return;
            if (d && qualityOk(d)) { finish(d); return; }
            if (d && !candidate) candidate = d;
            if (!d) failCount++;
            /* Upstream quota exhausted: most calls time out and only some
               return 429, so fail fast on settled failures once any 429
               was seen, instead of holding the learner to deadline. */
            if (failCount >= 4 && count429 >= 1 && !candidate) { finish(null); return; }
            if (--pending === 0) finish(null);
          }).catch(() => { if (!settled && --pending === 0) finish(null); });
        };
        const delay = route.stagger[i] || 0;
        if (delay > 0) timers.push(setTimeout(start, delay)); else start();
      });
      timers.push(setTimeout(() => finish(null), route.deadlineMs));
    });
    if (winner) { storeCache(winner); return json({ ...winner, attempts, task }, 200, origin); }
    if (candidate) return json({ ...candidate, attempts, task }, 200, origin);
    if (lastStatus === 429 && attempts >= 4) tripBreaker();
    return json({ error: "upstream_error", status: lastStatus, attempts, task },
      lastStatus === 429 ? 429 : 502, origin);
  }
};
