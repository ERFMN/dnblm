// DNBLM smart Telegram bot — Cloudflare Workers version (v2.2 logic).
//
// Instant panel replies via Telegram webhook (fetch handler) + scheduled
// posting via Workers Cron Triggers (scheduled handler, every 15 min).
// Mirrors ~/workspace/dnblm-bot-v1/bot.py v2.2 (Python/GitHub Actions).
// See CLOUDFLARE.md for architecture, migration and the webhook step.
//
// Rules (Erfan, 2026-12-02) — carried over unchanged from bot.py:
//  * 4 posts/day: 2 from the archive + 2 NEW similar posts. Never present
//    a "similar" post as an archive repost.
//  * Archive: ONLY posts that originally carried the @DNBLM tag
//    (801 unique posts, 2023-05-28 to 2026-11-30). Daily picks are RANDOM,
//    never sequential/adjacent in archive order.
//  * Format ALWAYS: text, blank line, then the tag on its own line.
//    Archive posts end with "@DNBLM". Similar/manual posts (Murph-written)
//    end with "@DNBLM | +".
//  * Random hours in 09:00-24:00 Tehran, minimum 120 minutes between posts.
//  * Bot posts NOTHING before start_date (2026-12-29) or while paused.
//  * Token comes ONLY from the TELEGRAM_BOT_TOKEN secret. Never in code.
//  * Music is PAUSED. No Spotify/Iranian-site downloading, ever.
//  * No test posts to the live channel without Erfan's approval.
//  * Owner: Telegram ID 100135841 only. Password stored as SHA-256 only.

const VERSION = "2.5.1-cf1";
const CHANNEL_ID = -1001363434981;
const CHANNEL_USERNAME = "DNBLM";
const BOT_ID = 9183823986;
const TAG = "@DNBLM";
const TAG_SIMILAR = "@DNBLM | +";
const GITHUB_RAW = "https://raw.githubusercontent.com/ERFMN/dnblm/main/data";
const KV_BINDING = "DNBLM_KV";
const SEED_KEYS = ["config", "state", "queue", "stats", "archive", "similar", "media", "media-library"];
const DATA_KEYS = ["archive", "similar", "media", "media-library"]; // safe to re-seed

// ---------------------------------------------------------------- time (Tehran)
const TEHRAN_FMT = new Intl.DateTimeFormat("en-GB", {
  timeZone: "Asia/Tehran", year: "numeric", month: "2-digit", day: "2-digit",
  hour: "2-digit", minute: "2-digit", second: "2-digit", weekday: "short", hourCycle: "h23",
});
const WD_MAP = { Mon: 0, Tue: 1, Wed: 2, Thu: 3, Fri: 4, Sat: 5, Sun: 6 }; // Mon=0 like Python

function nowTehran(date = new Date()) {
  const parts = {};
  for (const p of TEHRAN_FMT.formatToParts(date)) parts[p.type] = p.value;
  const hh = parts.hour === "24" ? 0 : Number(parts.hour);
  return {
    date: `${parts.year}-${parts.month}-${parts.day}`,
    hour: hh, minute: Number(parts.minute), second: Number(parts.second),
    weekday: WD_MAP[parts.weekday],
    epochMs: date.getTime(),
  };
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const faNum = (n) => String(n).replace(/[0-9]/g, (d) => "۰۱۲۳۴۵۶۷۸۹"[Number(d)]);

async function sha256Hex(text) {
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

// ---------------------------------------------------------------- KV store
function kv(env) {
  const ns = env[KV_BINDING];
  if (!ns) throw new Error(`KV binding ${KV_BINDING} is not configured`);
  return ns;
}
async function kvGet(env, key, fallback = null) {
  const raw = await kv(env).get(key);
  if (raw === null || raw === undefined) return fallback;
  try { return JSON.parse(raw); } catch { return fallback; }
}
async function kvPut(env, key, value) {
  await kv(env).put(key, typeof value === "string" ? value : JSON.stringify(value));
}

function defaultConfig() {
  return {
    enabled: false, start_date: "2026-12-29", posts_per_day: 4, archive_per_day: 2,
    similar_per_day: 2, window_start: "09:00", window_end: "24:00", min_gap_minutes: 120,
    timezone: "Asia/Tehran", owner_telegram_id: null, panel_password_sha256: "",
    forwarding_enabled: true, forward_delay_seconds: 60, forward_max_per_day: 2,
    forward_targets: [{ chat_id: -1002115697205, name: "DNBLMGP", enabled: true }],
    media_enabled: true, media_every_n_posts: 5, photo_days_per_week: 5,
    photo_weekdays: [5, 6, 0, 1, 2], caption_lang: "en",
    channel_id: CHANNEL_ID, channel_username: CHANNEL_USERNAME,
  };
}
function defaultState() {
  return { today: "", today_archive: 0, today_similar: 0, today_total: 0,
    today_forwards: 0, last_post_at: null, total_posts: 0, posted_ids: [],
    update_offset: null, panel_pending: null };
}
async function loadConfig(env) { return { ...defaultConfig(), ...(await kvGet(env, "config", {})) }; }
async function loadState(env) { return { ...defaultState(), ...(await kvGet(env, "state", {})) }; }
async function saveConfig(env, cfg) { await kvPut(env, "config", cfg); }
async function saveState(env, state) { await kvPut(env, "state", state); }
async function loadQueue(env) { return await kvGet(env, "queue", { date: "", items: [] }); }
async function saveQueue(env, q) { await kvPut(env, "queue", q); }
async function loadStats(env) { return await kvGet(env, "stats", { posts: [], totals: {} }); }
async function saveStats(env, s) { await kvPut(env, "stats", s); }
async function loadArchive(env) { return (await kvGet(env, "archive", { posts: [] })).posts || []; }
async function loadSimilar(env) { return (await kvGet(env, "similar", { posts: [] })).posts || []; }

// Seed KV from the public GitHub repo (the current source of truth) when a
// key is missing. /seed?force=data refreshes the data files (archive,
// similar, media, media-library) but never config/state/queue/stats.
async function ensureSeeded(env, forceData = false) {
  const seeded = [], skipped = [], failed = [];
  for (const key of SEED_KEYS) {
    const existing = await kv(env).get(key);
    if (existing !== null && !(forceData && DATA_KEYS.includes(key))) { skipped.push(key); continue; }
    try {
      const res = await fetch(`${GITHUB_RAW}/${key}.json`);
      if (!res.ok) { failed.push(`${key}: HTTP ${res.status}`); continue; }
      await kv(env).put(key, await res.text());
      seeded.push(key);
    } catch (e) { failed.push(`${key}: ${e.message}`); }
  }
  return { seeded, skipped, failed };
}

// ---------------------------------------------------------------- formatting
function footerFor(source) {
  return (source === "similar" || source === "manual") ? TAG_SIMILAR : TAG;
}
function formatPost(text, source = "archive") {
  let clean = (text || "").replace(/^\s*@DNBLM\s*(\|\s*\+)?\s*$/gm, "").trim();
  clean = clean.replace(/\s*@DNBLM\s*(\|\s*\+)?\s*$/, "").trim();
  if (!clean) return footerFor(source); // no caption → footer only, no blank lines
  return `${clean}\n\n${footerFor(source)}`;
}

// ---------------------------------------------------------------- Telegram API
async function tgApi(env, method, payload = null, formData = null) {
  const token = (env.TELEGRAM_BOT_TOKEN || "").trim();
  if (!token) return { ok: false, description: "TELEGRAM_BOT_TOKEN is not set" };
  const url = `https://api.telegram.org/bot${token}/${method}`;
  const init = { method: "POST" };
  if (formData) { init.body = formData; }
  else if (payload !== null) { init.headers = { "Content-Type": "application/json" }; init.body = JSON.stringify(payload); }
  try {
    const res = await fetch(url, init);
    return await res.json();
  } catch (e) {
    return { ok: false, description: `fetch failed: ${e.message}` };
  }
}
async function sendText(env, chatId, text, source = "archive") {
  return tgApi(env, "sendMessage", { chat_id: chatId, text: formatPost(text, source), disable_web_page_preview: true });
}
async function sendMedia(env, item, source = "similar") {
  const caption = formatPost(item.caption || "", source);
  const method = item.type === "photo" ? "sendPhoto" : "sendAudio";
  const field = item.type === "photo" ? "photo" : "audio";
  if (item.file_id) return tgApi(env, method, { chat_id: CHANNEL_ID, [field]: item.file_id, caption });
  if (item.source_url) {
    try {
      const res = await fetch(item.source_url, { headers: { "User-Agent": "dnblm-bot/2.2" } });
      if (!res.ok) return { ok: false, description: `media download failed: HTTP ${res.status}` };
      const buf = await res.arrayBuffer();
      if (!buf.byteLength) return { ok: false, description: "media download failed: empty" };
      if (buf.byteLength > 10 * 1024 * 1024) return { ok: false, description: "media file too large" };
      const fd = new FormData();
      fd.append("chat_id", String(CHANNEL_ID));
      fd.append("caption", caption);
      fd.append(field, new Blob([buf], { type: item.type === "photo" ? "image/jpeg" : "audio/mpeg" }), item.type === "photo" ? "photo.jpg" : "music.mp3");
      return tgApi(env, method, null, fd);
    } catch (e) { return { ok: false, description: `media download failed: ${e.message}` }; }
  }
  return { ok: false, description: "media item has no file_id or source_url" };
}

// ---------------------------------------------------------------- forwards
// A posted message is forwarded to DNBLMGP after forward_delay_seconds.
// Primary path: ctx.waitUntil sleeps until due, then claims the entry.
// Backup path: the 15-min cron claims entries >5 min overdue (so a missed
// waitUntil can never double-forward with the live one — the cron only
// touches entries the waitUntil path has had 5 minutes to handle).
async function enqueueForward(env, messageId, cfg) {
  const delay = Number(cfg.forward_delay_seconds ?? 60) * 1000;
  const list = (await kvGet(env, "pending_forwards", [])) || [];
  list.push({ message_id: messageId, due_at: Date.now() + delay, attempts: 0, status: "pending" });
  await kvPut(env, "pending_forwards", list);
}
async function processDueForwards(env, { staleOnly = false } = {}) {
  const cfg = await loadConfig(env);
  const state = await loadState(env);
  const stats = await loadStats(env);
  if (!cfg.forwarding_enabled) return { processed: 0 };
  const now = Date.now();
  const list = (await kvGet(env, "pending_forwards", [])) || [];
  const remaining = [];
  let processed = 0;
  for (const entry of list) {
    const due = staleOnly ? entry.due_at < now - 5 * 60 * 1000 : entry.due_at <= now;
    if (entry.status !== "pending" || !due) { remaining.push(entry); continue; }
    if ((state.today_forwards || 0) >= (cfg.forward_max_per_day ?? 2)) { remaining.push(entry); continue; }
    processed++;
    let res = await tgApi(env, "forwardMessage", { chat_id: cfg.forward_targets[0].chat_id, from_chat_id: CHANNEL_ID, message_id: entry.message_id });
    let ok = !!res.ok;
    let attempts = entry.attempts || 0;
    if (!ok && attempts === 0) {
      // Transient Telegram-side rejection (seen 2026-12-02): retry once.
      await sleep(30 * 1000);
      res = await tgApi(env, "forwardMessage", { chat_id: cfg.forward_targets[0].chat_id, from_chat_id: CHANNEL_ID, message_id: entry.message_id });
      ok = !!res.ok;
      attempts = 1; // the one retry has now been used
    }
    if (ok) {
      state.today_forwards = (state.today_forwards || 0) + 1;
    } else if (attempts === 0) {
      remaining.push({ ...entry, attempts: 1, due_at: now + 30 * 1000 });
    } else {
      (stats.forward_failures = stats.forward_failures || []).push({
        date: nowTehran().date, message_id: entry.message_id,
        target: cfg.forward_targets[0].name, description: res.description || "",
        note: "not re-forwarded; retry once already attempted in-run",
      });
    }
  }
  await kvPut(env, "pending_forwards", remaining);
  await saveState(env, state);
  await saveStats(env, stats);
  return { processed };
}
function scheduleDelayedForward(env, ctx, messageId, cfg) {
  if (!ctx || typeof ctx.waitUntil !== "function") return;
  const delayMs = Number(cfg.forward_delay_seconds ?? 60) * 1000;
  ctx.waitUntil((async () => {
    await sleep(delayMs);
    await processDueForwards(env, { staleOnly: false });
  })());
}

// ---------------------------------------------------------------- picking & posting
function unusedItems(items, postedIds) {
  const posted = new Set(postedIds || []);
  return items.filter((i) => !posted.has(i.id));
}
function randomPicks(items, postedIds, n) {
  // Random picks, never adjacent in the original list order.
  const pool = unusedItems(items, postedIds);
  if (pool.length <= n) return pool;
  const idxById = new Map(items.map((it, i) => [it.id, i]));
  for (let t = 0; t < 100; t++) {
    const picks = [...pool].sort(() => Math.random() - 0.5).slice(0, n);
    const idx = picks.map((p) => idxById.get(p.id) ?? -1).sort((a, b) => a - b);
    if (idx.every((v, i) => i === 0 || v - idx[i - 1] > 1)) return picks;
  }
  return [...pool].sort(() => Math.random() - 0.5).slice(0, n);
}
function prevDateStr(dateStr) {
  const d = new Date(dateStr + "T00:00:00Z");
  d.setUTCDate(d.getUTCDate() - 1);
  return d.toISOString().slice(0, 10);
}
async function generateQueue(env, dateStr) {
  const cfg = await loadConfig(env);
  const state = await loadState(env);
  const archive = await loadArchive(env);
  const similar = await loadSimilar(env);
  const posted = new Set(state.posted_ids || []);
  // Carry over yesterday's unposted queue items so a missed post is never
  // lost when the day rolls over (seen 2026-12-05: the 4th post vanished
  // entirely). Only the immediately previous day's queue carries over;
  // older stale queues are ignored. Carried items go first; fresh random
  // picks fill the rest.
  const oldQueue = await loadQueue(env);
  const isYesterday = oldQueue.date === prevDateStr(dateStr);
  const carried = isYesterday ? (oldQueue.items || []).filter((q) => q.status === "queued" && !posted.has(q.id)) : [];
  const carriedArch = carried.filter((q) => (q.source || "archive") === "archive").slice(0, cfg.archive_per_day);
  const carriedSim = carried.filter((q) => (q.source || "archive") === "similar").slice(0, cfg.similar_per_day);
  const exclude = new Set([...posted, ...carried.map((c) => c.id)]);
  const arch = [...carriedArch, ...randomPicks(archive, exclude, Math.max(0, cfg.archive_per_day - carriedArch.length))];
  const sim = [...carriedSim, ...randomPicks(similar, exclude, Math.max(0, cfg.similar_per_day - carriedSim.length))];
  const queue = { date: dateStr, items: [...arch, ...sim].map((p) => ({
    id: p.id, source: p.source || "archive", text: p.text, status: "queued", scheduled_date: dateStr })) };
  await saveQueue(env, queue);
  return queue;
}
function pickNext(queue, cfg, state, archive, similar) {
  for (const item of queue.items || []) {
    if (item.status === "queued") return { source: item.source || "archive", item };
  }
  const posted = new Set(state.posted_ids || []);
  const archLeft = cfg.archive_per_day - (state.today_archive || 0);
  const simLeft = cfg.similar_per_day - (state.today_similar || 0);
  const candidates = [];
  if (archLeft > 0) candidates.push(...unusedItems(archive, posted).map((i) => ({ source: "archive", item: i })));
  if (simLeft > 0) candidates.push(...unusedItems(similar, posted).map((i) => ({ source: "similar", item: i })));
  if (!candidates.length) return { source: null, item: null };
  const archC = candidates.filter((c) => c.source === "archive");
  const simC = candidates.filter((c) => c.source === "similar");
  let pickFrom = archC.length && simC.length ? (archLeft >= simLeft ? archC : simC) : (archC.length ? archC : simC);
  if (archC.length && simC.length && Math.random() < 0.25) pickFrom = pickFrom === archC ? simC : archC;
  return pickFrom[Math.floor(Math.random() * pickFrom.length)];
}
function shouldPostNow(cfg, state, now) {
  const today = now.date;
  if (today < (cfg.start_date || "2026-12-29")) return [false, `before start_date ${cfg.start_date} (30-day plan still running)`];
  if (!cfg.enabled) return [false, "paused (enabled=false)"];
  if ((state.today_total || 0) >= (cfg.posts_per_day ?? 4)) return [false, "daily quota reached"];
  const [sh, sm] = (cfg.window_start || "09:00").split(":").map(Number);
  const [eh, em] = (cfg.window_end || "24:00").split(":").map(Number);
  const minutes = now.hour * 60 + now.minute;
  if (minutes < sh * 60 + sm) return [false, "before today's window"];
  const endMinutes = (eh === 24 && em === 0) ? 24 * 60 : eh * 60 + em;
  if (minutes >= endMinutes) return [false, "after today's window"];
  const remainingSlots = (cfg.posts_per_day ?? 4) - (state.today_total || 0);
  // End-of-day catch-up (22:00+): post no matter what. The 120-min gap
  // used to sit above this check and could block every run after 22:00
  // when the last post landed late — eating the last slot(s) of the day
  // (seen 2026-12-05: only 3/4 posts went out).
  if (minutes >= 22 * 60 && remainingSlots > 0) return [true, "due"];
  if (state.last_post_at) {
    const gapMs = now.epochMs - Date.parse(state.last_post_at);
    if (gapMs < (cfg.min_gap_minutes ?? 120) * 60 * 1000) return [false, "minimum gap not reached"];
  }
  // Cron runs every 15 min (4x/hour): scale the hourly chance down by 4
  // so 4 posts still spread over the 15-hour window instead of bunching.
  const remainingHours = Math.max(1, (endMinutes - minutes) / 60);
  let chance = Math.min(0.85, (remainingSlots / remainingHours) * 0.9) / 4;
  if (Math.random() > chance) return [false, `random skip this run (chance was ${chance.toFixed(2)})`];
  return [true, "due"];
}
async function recordPost(env, state, stats, source, item, messageId, opts = {}) {
  const today = nowTehran().date;
  // Manual owner posts (Send Now / Send Photo Now) are the owner's own
  // work: they must NOT consume the bot's daily auto quota and must NOT
  // reset the auto gap timer — otherwise every manual tap eats one auto
  // post and can block the rest of the day (seen 2026-12-05/06).
  const manual = !!opts.manual;
  if (!manual) {
    state.today_total = (state.today_total || 0) + 1;
    if (source === "archive" || source === "manual") state.today_archive = (state.today_archive || 0) + 1;
    else state.today_similar = (state.today_similar || 0) + 1;
    state.last_post_at = new Date().toISOString();
  }
  state.total_posts = (state.total_posts || 0) + 1;
  (state.posted_ids = state.posted_ids || []).push(item.id);
  (stats.posts = stats.posts || []).push({
    message_id: messageId, date: today, link: `https://t.me/${CHANNEL_USERNAME}/${messageId}`,
    source, item_id: item.id, text_preview: ((item.text || item.caption || "").slice(0, 60)),
    views: null, reactions: null,
    ...(manual ? { manual: true } : {}),
    note: manual ? "manual owner post — not counted in daily auto quota" : "views/reactions are not available via the Bot API",
  });
  const queue = await loadQueue(env);
  let changed = false;
  for (const q of queue.items || []) {
    if (q.id === item.id && q.status === "queued") { q.status = "posted"; q.message_id = messageId; changed = true; }
  }
  if (changed) await saveQueue(env, queue);
  await saveState(env, state);
  await saveStats(env, stats);
}

// ---------------------------------------------------------------- media schedule
const WEEKDAY_FA = ["دوشنبه", "سه‌شنبه", "چهارشنبه", "پنجشنبه", "جمعه", "شنبه", "یکشنبه"];
function mediaKindForToday(cfg, day = nowTehran()) {
  // Photo days: Sat-Wed (Python weekday 5,6,0,1,2). Thu/Fri text-only.
  // Music is paused: there is no "audio" day.
  return (cfg.photo_weekdays || [5, 6, 0, 1, 2]).includes(day.weekday) ? "photo" : null;
}
async function usableMediaItems(env, kind = null) {
  const entries = [
    ...((await kvGet(env, "media", { items: [] })).items || []),
    ...((await kvGet(env, "media-library", { items: [] })).items || []),
  ];
  const state = await loadState(env);
  const posted = new Set(state.posted_ids || []);
  // Status gate (Erfan 2026-12-02, surreal minimal style): only entries
  // whose status starts with "usable" can ever be picked. Archived /
  // paused / candidate entries are never picked, even if they still
  // carry a source_url or file.
  return entries.filter((m) => (!kind || m.type === kind) && !posted.has(m.id)
    && String(m.status || "").startsWith("usable") && (m.file_id || m.source_url));
}
async function mediaCounts(env) {
  return [(await usableMediaItems(env, "photo")).length, (await usableMediaItems(env, "audio")).length];
}

async function doPost(env) {
  const cfg = await loadConfig(env);
  const state = await loadState(env);
  const stats = await loadStats(env);
  const now = nowTehran();
  const today = now.date;
  if (state.today !== today) {
    state.today = today; state.today_archive = 0; state.today_similar = 0;
    state.today_total = 0; state.today_forwards = 0; state.today_media = null;
    await saveState(env, state);
  }
  const queue = await loadQueue(env);
  // Only build today's queue once posting is actually possible; before
  // start_date (or while paused) leave the existing queue alone instead
  // of churning random picks every 15 minutes.
  if (queue.date !== today && cfg.enabled && today >= (cfg.start_date || "2026-12-29")) await generateQueue(env, today);
  const [ok, reason] = shouldPostNow(cfg, state, now);
  if (!ok) { await saveState(env, state); return { posted: false, reason }; }
  // Media slot: on photo days the FIRST post of the day is the media post,
  // replacing one text post — the daily total stays 4. No usable media
  // (0 right now) → fall back to text and record the fallback once/day.
  const kind = cfg.media_enabled ? mediaKindForToday(cfg, now) : null;
  if (kind && !state.today_media) {
    const usable = await usableMediaItems(env, kind);
    if (usable.length) {
      const item = usable[0];
      // Caption must fit the photo (Erfan 2026-12-11): the item's own
      // caption, or none (footer only). Never borrow a random queue text.
      const caption = (item.caption || "").trim();
      const capSource = "similar";
      const res = await sendMedia(env, { ...item, caption }, capSource);
      if (!res.ok) {
        stats.totals = stats.totals || {};
        stats.totals.media_fallbacks = (stats.totals.media_fallbacks || 0) + 1;
        stats.totals.last_media_fallback = { date: today, kind, note: "no usable media file (no file_id, no file in repo); posted text instead" };
        state.today_media = `fallback:${kind}`;
        await saveStats(env, stats);
      } else {
        const mid = res.result.message_id;
        await recordPost(env, state, stats, "similar", { id: item.id, caption }, mid);
        state.today_media = kind;
        await saveState(env, state);
        await enqueueForward(env, mid, cfg);
        return { posted: true, kind, message_id: mid };
      }
    } else {
      stats.totals = stats.totals || {};
      stats.totals.media_fallbacks = (stats.totals.media_fallbacks || 0) + 1;
      stats.totals.last_media_fallback = { date: today, kind, note: "no usable media file (no file_id, no file in repo); posted text instead" };
      state.today_media = `fallback:${kind}`;
      await saveStats(env, stats);
    }
  }
  const q3 = await loadQueue(env);
  const { source, item } = pickNext(q3, cfg, state, await loadArchive(env), await loadSimilar(env));
  if (!item) { await saveState(env, state); return { posted: false, reason: "no unused archive/similar posts left" }; }
  const src = item.source || source;
  const res = await sendText(env, CHANNEL_ID, item.text || "", src);
  if (!res.ok) { await saveState(env, state); return { posted: false, reason: `send failed: ${res.description || ""}` }; }
  const mid = res.result.message_id;
  await recordPost(env, state, stats, src, item, mid);
  await saveState(env, state);
  await enqueueForward(env, mid, cfg);
  return { posted: true, source: src, message_id: mid, link: `https://t.me/${CHANNEL_USERNAME}/${mid}` };
}

async function doScheduled(env, ctx) {
  await ensureSeeded(env);
  await processDueForwards(env, { staleOnly: true }); // backup for missed waitUntil forwards
  const result = await doPost(env);
  if (ctx && typeof ctx.waitUntil === "function") {
    // Fresh forwards are normally handled by the waitUntil path; nothing
    // extra is needed here.
  }
  return result;
}

// ---------------------------------------------------------------- panel
const PANEL_HELP = (
  "🎛️ پنل DNBLM — راهنما\n"
  + "━━━━━━━━━━━━━━\n"
  + "دکمه‌ها را بزنید یا دستور بفرستید:\n"
  + "/panel — منوی اصلی\n"
  + "/today — پست‌های امروز\n"
  + "/queue — صف پست‌ها\n"
  + "/pause — توقف\n"
  + "/resume — شروع (از ۲۰۲۶-۱۲-۲۹)\n"
  + "/add <متن> — پست دستی\n"
  + "/edit <شماره> <متن جدید> — ویرایش\n"
  + "/skip <شماره> — رد کردن\n"
  + "/delete <شماره> — حذف\n"
  + "/hours <شروع>-<پایان> — مثلا /hours 10:00-23:00\n"
  + "/setpassword <رمز> — رمز پنل وب (فقط هش ذخیره می‌شود)\n"
  + "/stats — آمار\n"
  + "ارسال فوری: در بخش «صف» یا «پست‌های امروز»، دکمه‌ی «🚀 ارسال همین الان» پست را همان لحظه می‌فرستد.\n"
  + "عکس یا موزیک برای همین بات بفرستید تا به لیست اضافه شود؛ بعد با دکمه‌های «ارسال عکس/موزیک همین الان» منتشر می‌شود."
);
const kb = (rows) => ({ inline_keyboard: rows.map((row) => row.map(([text, callback_data]) => ({ text, callback_data }))) });
function mainMenuText(cfg, state) {
  const status = cfg.enabled ? "▶️ فعال" : "⏸️ متوقف";
  return (
    "🎛️ پنل DNBLM\n"
    + "━━━━━━━━━━━━━━\n"
    + `وضعیت: ${status}  |  شروع از ${cfg.start_date}\n`
    + `امروز: ${state.today_total || 0}/${cfg.posts_per_day} پست`
    + `  (آرشیو ${state.today_archive || 0}، مشابه ${state.today_similar || 0})\n`
    + `پنجره‌ی پست: ${cfg.window_start} تا ${cfg.window_end} تهران\n`
    + "یک بخش را انتخاب کنید:"
  );
}
function mainMenuKb(cfg) {
  const toggle = cfg.enabled ? "⏸️ توقف ربات" : "▶️ شروع ربات";
  return kb([
    [["📋 صف پست‌ها", "m:queue"], ["📅 پست‌های امروز", "m:today"]],
    [["✍️ پست دستی", "m:add"], ["🚀 ارسال بعدی همین الان", "send:next"]],
    [[toggle, "m:toggle"], ["🔁 فوروارد", "m:forward"]],
    [["⚙️ تنظیمات", "m:settings"], ["📊 آمار", "m:stats"]],
    [["📷 ارسال عکس همین الان", "send:photo"], ["🎵 ارسال موزیک همین الان", "send:music"]],
  ]);
}
const SOURCE_LABEL = { archive: "🗄️ آرشیو", similar: "✨ مشابه +", manual: "✍️ دستی +" };
const STATUS_LABEL = { queued: "در صف", posted: "ارسال شده", skipped: "رد شده", deleted: "حذف شده" };
function postLines(items) {
  return items.map((q, i) => {
    const kind = SOURCE_LABEL[q.source] || q.source;
    const status = STATUS_LABEL[q.status] || q.status;
    return `${i + 1}. ${kind} — ${status}\n${(q.text || "").slice(0, 100)}`;
  });
}
async function todayItems(env) {
  const queue = await loadQueue(env);
  const today = nowTehran().date;
  const qdate = queue.date || "";
  const items = queue.items || [];
  if (qdate === today) return { isToday: true, dateLabel: today, items };
  return { isToday: false, dateLabel: qdate || "—", items };
}
async function todayText(env) {
  const { isToday, dateLabel, items } = await todayItems(env);
  const lines = isToday
    ? [`📅 پست‌های امروز — ${dateLabel}`, "━━━━━━━━━━━━━━"]
    : ["📅 پست‌های امروز", "━━━━━━━━━━━━━━", "برای امروز صف تازه‌ای ساخته نشده است.", `پست‌های روز بعد — ${dateLabel}:`];
  if (!items.length) lines.push("صف خالی است — پست بعدی خودکار انتخاب می‌شود (۲ آرشیو + ۲ مشابه).");
  else lines.push(...postLines(items));
  return lines.join("\n");
}
async function todayKb(env) {
  const { items } = await todayItems(env);
  const rows = [];
  items.forEach((q, i) => { if (q.status === "queued") rows.push([[`🚀 ارسال ${i + 1} همین الان`, `send:${q.id}`]]); });
  rows.push([["◀️ بازگشت", "m:main"]]);
  return kb(rows);
}
function queueItems(queue) { return (queue.items || []).filter((q) => q.status === "queued"); }
async function queueText(env) {
  const items = queueItems(await loadQueue(env));
  const lines = ["📋 صف پست‌ها", "━━━━━━━━━━━━━━"];
  if (!items.length) { lines.push("صف خالی است — پست بعدی خودکار انتخاب می‌شود"); lines.push("(۲ آرشیو + ۲ مشابه)."); return lines.join("\n"); }
  lines.push(...postLines(items.slice(0, 5)));
  return lines.join("\n");
}
function postActionRows(items) {
  const rows = [];
  items.slice(0, 5).forEach((q, i) => {
    rows.push([[`🚀 ارسال ${i + 1} همین الان`, `send:${q.id}`]]);
    rows.push([[`✏️ ویرایش ${i + 1}`, `q:edit:${i + 1}`], [`⏭ رد ${i + 1}`, `q:skip:${i + 1}`], [`🗑 حذف ${i + 1}`, `q:del:${i + 1}`]]);
  });
  return rows;
}
async function queueKb(env) {
  const rows = postActionRows(queueItems(await loadQueue(env)));
  rows.push([["✍️ پست دستی", "m:add"], ["◀️ بازگشت", "m:main"]]);
  return kb(rows);
}
async function mediaText(env, cfg) {
  const kind = mediaKindForToday(cfg);
  const todayKind = kind === "photo" ? "📷 عکس" : "📝 فقط متن";
  const [photos] = await mediaCounts(env);
  const fwd = cfg.media_enabled ? "✅ روشن" : "❌ خاموش";
  return (
    "📷 عکس\n"
    + "━━━━━━━━━━━━━━\n"
    + `وضعیت: ${fwd}\n`
    + `برنامه: عکس ${cfg.photo_days_per_week || 5} روز در هفته (شنبه تا چهارشنبه) — پنجشنبه و جمعه فقط متن\n`
    + `امروز: ${todayKind}\n`
    + `عکس قابل استفاده: ${photos} (فعلا ۰ — فایل واقعی لازم است)\n`
    + "🎵 موزیک: فعلاً متوقف است — پلی‌لیست Spotify «My Destiny» برای بعداً در README ثبت شده است.\n"
    + "وقتی عکس قابل استفاده نیست، ربات به‌جای آن متن می‌فرستد."
  );
}
function mediaKb(cfg) {
  const toggle = cfg.media_enabled ? "📷 خاموش کردن" : "📷 روشن کردن";
  return kb([[[toggle, "s:media"]], [["◀️ بازگشت", "m:settings"]]]);
}
function settingsText(cfg) {
  const pw = cfg.panel_password_sha256 ? "✅ تنظیم شده" : "❌ تنظیم نشده";
  const fwd = cfg.forwarding_enabled ? "✅ روشن" : "❌ خاموش";
  const media = cfg.media_enabled ? "✅ روشن" : "❌ خاموش";
  const lang = cfg.caption_lang === "fa" ? "فارسی" : "انگلیسی";
  return (
    "⚙️ تنظیمات\n"
    + "━━━━━━━━━━━━━━\n"
    + `🕘 پنجره‌ی پست: ${cfg.window_start} تا ${cfg.window_end} تهران\n`
    + `🔁 فوروارد به گروه‌ها: ${fwd} (تاخیر ${cfg.forward_delay_seconds} ثانیه، سقف ${cfg.forward_max_per_day} در روز)\n`
    + `📷 عکس: ${media} (عکس ${cfg.photo_days_per_week || 5} روز در هفته؛ 🎵 موزیک فعلاً متوقف است)\n`
    + `🌐 زبان کپشن عکس: ${lang}\n`
    + `🔑 رمز پنل: ${pw}\n`
    + "یک مورد را انتخاب کنید:"
  );
}
function settingsKb(cfg) {
  const lang = cfg && cfg.caption_lang === "fa" ? "فارسی" : "انگلیسی";
  return kb([
    [["🕘 ساعت‌ها", "s:hours"], ["🔁 فوروارد", "s:forward"]],
    [["📷 عکس", "m:media"], ["🔑 رمز پنل", "s:password"]],
    [[`🌐 زبان کپشن: ${lang}`, "s:captionlang"]],
    [["◀️ بازگشت", "m:main"]],
  ]);
}
function forwardText(cfg, state) {
  const fwd = cfg.forwarding_enabled ? "✅ روشن" : "❌ خاموش";
  const targets = (cfg.forward_targets || []).filter((t) => t.enabled).map((t) => t.name).join("، ");
  return (
    "🔁 فوروارد هوشمند\n"
    + "━━━━━━━━━━━━━━\n"
    + `وضعیت: ${fwd}\n`
    + `گروه‌ها: ${targets || "—"}\n`
    + `تاخیر بعد از هر پست: ${cfg.forward_delay_seconds} ثانیه\n`
    + `سقف روزانه: ${cfg.forward_max_per_day} فوروارد\n`
    + `فوروارد امروز: ${state.today_forwards || 0}\n`
    + "اگر ربات عضو گروه نباشد، فوروارد ناموفق می‌شود ولی پست کانال سر جایش می‌ماند."
  );
}
async function statsText(env, cfg, state) {
  const stats = await loadStats(env);
  const fails = stats.forward_failures || [];
  let failLine = "";
  if (fails.length) {
    const last = fails[fails.length - 1];
    failLine = `\n⚠️ فوروارد ناموفق: ${fails.length} مورد — آخرین مورد پیام ${last.message_id} به ${last.target} (${last.description || ""})؛ دوباره فوروارد نمی‌شود.`;
  }
  return (
    "📊 آمار\n"
    + "━━━━━━━━━━━━━━\n"
    + `کل پست‌ها: ${state.total_posts || 0}\n`
    + `امروز: ${state.today_total || 0}/${cfg.posts_per_day}`
    + `  (آرشیو ${state.today_archive || 0}، مشابه ${state.today_similar || 0})\n`
    + `فوروارد امروز: ${state.today_forwards || 0}`
    + `${failLine}\n`
    + "بازدید و واکنش از طریق Bot API در دسترس نیست؛ برای آن‌ها پست را در خود کانال ببینید."
  );
}
async function panelReply(env, chatId, text, replyMarkup = null) {
  const payload = { chat_id: chatId, text, disable_web_page_preview: true };
  if (replyMarkup) payload.reply_markup = replyMarkup;
  return tgApi(env, "sendMessage", payload);
}
async function panelEdit(env, chatId, messageId, text, replyMarkup = null) {
  const payload = { chat_id: chatId, message_id: messageId, text, disable_web_page_preview: true };
  if (replyMarkup) payload.reply_markup = replyMarkup;
  const res = await tgApi(env, "editMessageText", payload);
  if (!res.ok) return panelReply(env, chatId, text, replyMarkup);
  return res;
}
async function panelAnswer(env, callbackId, text = null) {
  const payload = { callback_query_id: callbackId };
  if (text) payload.text = text;
  return tgApi(env, "answerCallbackQuery", payload);
}
async function setPending(env, state, userId, action) {
  state.panel_pending = { user: userId, action };
  await saveState(env, state);
}
async function clearPending(env, state) {
  if (state.panel_pending) { state.panel_pending = null; await saveState(env, state); }
}
async function showSection(env, chatId, messageId, section, cfg, state) {
  if (section === "main") return panelEdit(env, chatId, messageId, mainMenuText(cfg, state), mainMenuKb(cfg));
  if (section === "queue") return panelEdit(env, chatId, messageId, await queueText(env), await queueKb(env));
  if (section === "today") return panelEdit(env, chatId, messageId, await todayText(env), await todayKb(env));
  if (section === "media") return panelEdit(env, chatId, messageId, await mediaText(env, cfg), mediaKb(cfg));
  if (section === "settings") return panelEdit(env, chatId, messageId, settingsText(cfg), settingsKb(cfg));
  if (section === "forward") return panelEdit(env, chatId, messageId, forwardText(cfg, state),
    kb([[[cfg.forwarding_enabled ? "🔁 خاموش کردن" : "🔁 روشن کردن", "s:forward"]], [["◀️ بازگشت", "m:main"]]]));
  if (section === "stats") return panelEdit(env, chatId, messageId, await statsText(env, cfg, state), kb([[["◀️ بازگشت", "m:main"]]]));
  return panelEdit(env, chatId, messageId, mainMenuText(cfg, state), mainMenuKb(cfg));
}

// ---------------------------------------------------------------- Send Now
async function sendNow(env, ctx, itemId, cfg, state, chatId, messageId) {
  // ONE TAP = EXACTLY ONE POST. "send:next" sends only the FIRST queued
  // post of the day; "send:<item_id>" sends only that one post. There is
  // NO send-all path. Explicit owner action: bypasses start_date and
  // enabled guards by design. Double-post guard: item id is checked
  // against queue status and posted_ids.
  const queue = await loadQueue(env);
  const item = (queue.items || []).find((q) => q.id === itemId);
  if (!item) {
    await panelEdit(env, chatId, messageId, "❌ آن پست پیدا نشد.", kb([[["◀️ بازگشت", "m:main"]]]));
    return false;
  }
  if (item.status !== "queued" || (state.posted_ids || []).includes(item.id)) {
    await panelEdit(env, chatId, messageId,
      "⚠️ قبلاً ارسال شده است.\n━━━━━━━━━━━━━━\nاین پست قبلا به کانال رفته و دوباره فرستاده نمی‌شود.",
      kb([[["📅 پست‌های امروز", "m:today"], ["◀️ بازگشت", "m:main"]]]));
    return false;
  }
  const today = nowTehran().date;
  if (state.today !== today) {
    state.today = today; state.today_archive = 0; state.today_similar = 0;
    state.today_total = 0; state.today_forwards = 0;
  }
  const queuedBefore = (queue.items || []).filter((q) => q.status === "queued");
  const wasFirst = queuedBefore.length > 0 && queuedBefore[0].id === itemId;
  const source = item.source || "archive";
  const res = await sendText(env, CHANNEL_ID, item.text || "", source);
  if (!res.ok) {
    await panelEdit(env, chatId, messageId,
      `❌ ارسال ناموفق شد: ${res.description || ""}\nدوباره امتحان کنید.`,
      kb([[["◀️ بازگشت", "m:main"]]]));
    await saveState(env, state);
    return false;
  }
  const mid = res.result.message_id;
  const stats = await loadStats(env);
  await recordPost(env, state, stats, source, item, mid, { manual: true });
  // Forward: enqueue + waitUntil delayed attempt (cron is the backup).
  await enqueueForward(env, mid, cfg);
  scheduleDelayedForward(env, ctx, mid, cfg);
  const link = `https://t.me/${CHANNEL_USERNAME}/${mid}`;
  const remaining = (await loadQueue(env)).items.filter((q) => q.status === "queued");
  const n = remaining.length;
  let leftLine;
  if (n === 0) leftLine = "صف خالی شد — پست دیگری در صف نمانده است.";
  else if (n === 1) leftLine = wasFirst ? "فقط پست اول ارسال شد، ۱ پست دیگر در صف ماند." : "فقط همین یک پست ارسال شد، ۱ پست دیگر در صف ماند.";
  else leftLine = wasFirst ? `فقط پست اول ارسال شد، ${faNum(n)} پست دیگر در صف ماندند.` : `فقط همین یک پست ارسال شد، ${faNum(n)} پست دیگر در صف ماندند.`;
  await panelEdit(env, chatId, messageId,
    "✅ ارسال شد\n━━━━━━━━━━━━━━\n" + `${(item.text || "").slice(0, 120)}\n\n${leftLine}\n\n🔗 ${link}`,
    kb([[["📅 پست‌های امروز", "m:today"], ["◀️ بازگشت", "m:main"]]]));
  return false;
}

// ---------------------------------------------------------------- Send Photo Now
async function sendPhotoNow(env, ctx, cfg, state, chatId, messageId) {
  // Post ONE photo to @DNBLM RIGHT NOW, on the owner's tap (Erfan
  // 2026-12-02). Explicit owner action: bypasses start_date and enabled
  // guards by design, like text Send Now. ONE TAP = EXACTLY ONE PHOTO.
  // NO daily limit on manual taps (Erfan 2026-12-06: the old one-photo-
  // per-day guard blocked his own manual sends). A picked photo's id is
  // recorded in posted_ids so it is never picked again, so each tap posts
  // a NEW photo. The AUTO photo stays max 1/day: today_media="photo"
  // still tells doPost the day's photo slot is used. If NO usable photo
  // exists, reply in Persian that none is available and post NOTHING —
  // no text post pretending to be a photo, no invented URL. Forward:
  // enqueue + waitUntil delayed attempt (cron is the backup), like text
  // Send Now.
  const today = nowTehran().date;
  if (state.today !== today) {
    state.today = today; state.today_archive = 0; state.today_similar = 0;
    state.today_total = 0; state.today_forwards = 0; state.today_media = null;
    await saveState(env, state);
  }
  const usable = await usableMediaItems(env, "photo");
  if (!usable.length) {
    await panelEdit(env, chatId, messageId,
      "📷 عکسی برای ارسال نیست\n━━━━━━━━━━━━━━\n"
      + "هنوز هیچ عکس قابل استفاده‌ای نداریم — ۵ عکس کاندید Unsplash هست "
      + "ولی لینک دانلود تاییدشده ندارن.\n"
      + "برای اینکه عکس بفرستم، باید لینک دانلود تاییدشده یا خود فایل عکس "
      + "به کتابخانه اضافه بشه.\n"
      + "متن به‌جای عکس فرستاده نمی‌شود.",
      kb([[["◀️ بازگشت", "m:main"]]]));
    return false;
  }
  const item = usable[Math.floor(Math.random() * usable.length)];
  // Caption must fit the photo (Erfan 2026-12-11): the item's own
  // caption, or none (footer only). Never borrow a random queue text.
  const caption = (item.caption || "").trim();
  const capSource = "similar"; // media captions are new content
  const res = await sendMedia(env, { ...item, caption }, capSource);
  if (!res.ok) {
    await panelEdit(env, chatId, messageId,
      `❌ ارسال عکس ناموفق شد: ${res.description || ""}\nدوباره امتحان کنید.`,
      kb([[["◀️ بازگشت", "m:main"]]]));
    return false;
  }
  const mid = res.result.message_id;
  const stats = await loadStats(env);
  await recordPost(env, state, stats, "similar", { id: item.id, caption }, mid, { manual: true });
  state.today_media = "photo";
  await saveState(env, state);
  await enqueueForward(env, mid, cfg);
  scheduleDelayedForward(env, ctx, mid, cfg);
  const link = `https://t.me/${CHANNEL_USERNAME}/${mid}`;
  const remaining = (await usableMediaItems(env, "photo")).length;
  await panelEdit(env, chatId, messageId,
    "✅ عکس ارسال شد\n━━━━━━━━━━━━━━\n"
    + `${(caption || "").slice(0, 120)}\n\n${remaining} عکس قابل استفاده مانده است.\n\n🔗 ${link}`,
    kb([[["📅 پست‌های امروز", "m:today"], ["◀️ بازگشت", "m:main"]]]));
  return false;
}

// ---------------------------------------------------------------- uploads (owner sends photo/music → library)
// Erfan 2026-12-11: he sends photos/music files to the bot and the bot
// puts them in its media library. Telegram gives every uploaded file a
// file_id, which sendMedia already knows how to post. Albums arrive as
// one update per item, so each item is added (and confirmed) separately.
function uploadFromMessage(msg) {
  if (Array.isArray(msg.photo) && msg.photo.length) {
    const largest = msg.photo[msg.photo.length - 1];
    return { type: "photo", file_id: largest.file_id, caption: (msg.caption || "").trim() };
  }
  if (msg.audio && msg.audio.file_id) {
    const title = (msg.audio.title || "").trim();
    const performer = (msg.audio.performer || "").trim();
    const autoCaption = [title, performer].filter(Boolean).join(" — ");
    return { type: "audio", file_id: msg.audio.file_id,
      caption: (msg.caption || "").trim() || autoCaption,
      title, performer, duration: msg.audio.duration || null };
  }
  const doc = msg.document || {};
  if (doc.file_id && typeof doc.mime_type === "string") {
    if (doc.mime_type.startsWith("image/")) {
      return { type: "photo", file_id: doc.file_id, caption: (msg.caption || "").trim() };
    }
    if (doc.mime_type.startsWith("audio/")) {
      return { type: "audio", file_id: doc.file_id,
        caption: (msg.caption || "").trim() || (doc.file_name || "").replace(/\.[a-z0-9]+$/i, ""),
        title: doc.file_name || "", performer: "", duration: null };
    }
  }
  return null;
}
// Auto-caption (Erfan 2026-12-11: "بات خودش اتوماتیک بنویسه"): a photo
// uploaded without a caption gets one written by Workers AI vision, in
// Erfan's colloquial voice, fitting the photo's mood. Any failure leaves
// the caption empty — the photo then posts footer-only, never with a
// borrowed or invented text.
const CAPTION_PROMPTS = {
  en: "You write captions for a Telegram channel. Look at the photo and write ONE short caption in English only that fits the mood of the photo. Style: short blunt aphorism, a little melancholic, about being alone, different, or quiet. All lowercase, no period at the end. Examples of the style: \"headphones on, world off\" \"alone in the crowd, and fine with it\" \"sometimes the best place is where nobody is\" \"don't be like me\". Output ONLY the caption itself, one line, no quotes, no hashtags, no emoji, maximum 8 words.",
  fa: "You write captions for a Persian Telegram channel. Look at the photo and write ONE short caption in colloquial spoken Persian (محاوره‌ای, the way people actually talk: میذاری not می‌گذاری, مثه not مثل, نمی‌دونم not نمی‌دانم) that fits the mood of the photo. Style: short blunt aphorism, a little melancholic, about being alone, different, or quiet. Examples of the style: «هدفونو که میذاری دنیا صدا نداره» «بین همه تنهایی ولی آرومی» «بعضی وقتا بهترین جا همون جاییه که کسی نیست». Output ONLY the caption itself, one line, no quotes, no hashtags, no emoji, maximum 10 words.",
};
function cleanCaption(raw, lang) {
  let s = String(raw || "").trim().split("\n")[0].trim();
  s = s.replace(/^[«"“'']+|[»"”'']+$/g, "").trim();
  s = s.replace(/[.。]+$/, "").trim();
  if (!s || s.length > 120) return "";
  if (lang === "fa") {
    if (!/[\u0600-\u06FF]/.test(s)) return ""; // must contain Persian
    return s;
  }
  s = s.toLowerCase();
  if (!/[A-Za-z]/.test(s)) return ""; // English only
  if (/[\u0600-\u06FF]/.test(s)) return ""; // no Persian in English captions
  return s;
}
async function generateCaption(env, fileId, lang) {
  if (!env.AI || typeof env.AI.run !== "function") return "";
  try {
    const gf = await tgApi(env, "getFile", { file_id: fileId });
    if (!gf.ok || !gf.result || !gf.result.file_path) return "";
    const token = (env.TELEGRAM_BOT_TOKEN || "").trim();
    const res = await fetch(`https://api.telegram.org/file/bot${token}/${gf.result.file_path}`);
    if (!res.ok) return "";
    const bytes = new Uint8Array(await res.arrayBuffer());
    let bin = "";
    const CHUNK = 0x8000;
    for (let i = 0; i < bytes.length; i += CHUNK) {
      bin += String.fromCharCode.apply(null, bytes.subarray(i, i + CHUNK));
    }
    const out = await env.AI.run("@cf/meta/llama-3.2-11b-vision-instruct", {
      messages: [{ role: "user", content: [
        { type: "text", text: CAPTION_PROMPTS[lang === "fa" ? "fa" : "en"] },
        { type: "image_url", image_url: { url: `data:image/jpeg;base64,${btoa(bin)}` } },
      ] }],
      max_tokens: 120,
    });
    return cleanCaption((out && out.response) || (out && out.choices && out.choices[0] && out.choices[0].message && out.choices[0].message.content) || "", lang);
  } catch { return ""; }
}
async function handleUpload(env, chatId, msg, cfg) {
  const up = uploadFromMessage(msg);
  if (!up) return false;
  const lib = (await kvGet(env, "media-library", { items: [] })) || { items: [] };
  lib.items = lib.items || [];
  const back = kb([[["📷 ارسال عکس همین الان", "send:photo"], ["🎵 ارسال موزیک همین الان", "send:music"]], [["◀️ منو", "m:main"]]]);
  if (lib.items.some((i) => i.file_id && i.file_id === up.file_id)) {
    const [pc, ac] = await mediaCounts(env);
    await panelReply(env, chatId,
      `ℹ️ این قبلاً تو لیسته.\nالان ${faNum(pc)} عکس و ${faNum(ac)} موزیک قابل استفاده تو لیست هستن.`, back);
    return true;
  }
  const entry = {
    id: `upl-${up.type}-${Date.now()}-${Math.floor(Math.random() * 1e6)}`,
    type: up.type, file_id: up.file_id, caption: up.caption || "",
    title: up.title || "", performer: up.performer || "",
    license: "owner upload", status: "usable (owner upload)",
    source: "telegram-upload", added_at: new Date().toISOString(),
  };
  let autoCaption = "";
  if (up.type === "photo" && !up.caption) {
    autoCaption = await generateCaption(env, up.file_id, cfg && cfg.caption_lang === "fa" ? "fa" : "en");
    if (autoCaption) entry.caption = autoCaption;
  }
  lib.items.push(entry);
  await kvPut(env, "media-library", lib);
  const [pc, ac] = await mediaCounts(env);
  const label = up.type === "photo" ? "📷 عکس" : "🎵 موزیک";
  let note = "";
  if (autoCaption) note = `\nکپشنش: «${autoCaption}»`;
  else if (up.type === "photo" && !up.caption) note = "\nکپشنش نوشته نشد؛ فقط با تگ منتشر می‌شه.";
  await panelReply(env, chatId,
    `✅ ${label} به لیست اضافه شد.${note}\nالان ${faNum(pc)} عکس و ${faNum(ac)} موزیک قابل استفاده تو لیست هستن.`, back);
  return true;
}

// ---------------------------------------------------------------- Send Music Now
async function sendMusicNow(env, ctx, cfg, state, chatId, messageId) {
  // Post ONE music track to @DNBLM RIGHT NOW, on the owner's tap
  // (Erfan 2026-12-11). Mirrors Send Photo Now: explicit owner action,
  // bypasses start_date/enabled, NO daily limit on manual taps, a picked
  // track's id is recorded in posted_ids so it is never picked again.
  // The AUTO music schedule stays paused (mediaKindForToday never
  // returns "audio") — manual taps are the only music path. If NO usable
  // track exists, reply in Persian and post NOTHING.
  const usable = await usableMediaItems(env, "audio");
  if (!usable.length) {
    await panelEdit(env, chatId, messageId,
      "🎵 موزیکی برای ارسال نیست\n━━━━━━━━━━━━━━\n"
      + "هنوز هیچ موزیکی تو لیست نیست. چند تا موزیک برای همین بات بفرستید تا به لیست اضافه بشن.\n"
      + "متن به‌جای موزیک فرستاده نمی‌شود.",
      kb([[["◀️ بازگشت", "m:main"]]]));
    return false;
  }
  const item = usable[Math.floor(Math.random() * usable.length)];
  // Caption must fit the track (Erfan 2026-12-11): the item's own
  // caption, or none (footer only). Never borrow a random queue text.
  const caption = (item.caption || "").trim();
  const capSource = "similar";
  const res = await sendMedia(env, { ...item, caption }, capSource);
  if (!res.ok) {
    await panelEdit(env, chatId, messageId,
      `❌ ارسال موزیک ناموفق شد: ${res.description || ""}\nدوباره امتحان کنید.`,
      kb([[["◀️ بازگشت", "m:main"]]]));
    return false;
  }
  const mid = res.result.message_id;
  const stats = await loadStats(env);
  await recordPost(env, state, stats, "similar", { id: item.id, caption }, mid, { manual: true });
  await enqueueForward(env, mid, cfg);
  scheduleDelayedForward(env, ctx, mid, cfg);
  const link = `https://t.me/${CHANNEL_USERNAME}/${mid}`;
  const remaining = (await usableMediaItems(env, "audio")).length;
  await panelEdit(env, chatId, messageId,
    "✅ موزیک ارسال شد\n━━━━━━━━━━━━━━\n"
    + `${(caption || "").slice(0, 120)}\n\n${faNum(remaining)} موزیک قابل استفاده مانده است.\n\n🔗 ${link}`,
    kb([[["📅 پست‌های امروز", "m:today"], ["◀️ بازگشت", "m:main"]]]));
  return false;
}

async function handleCallback(env, ctx, upd, cfg, state) {
  const cb = upd.callback_query || {};
  const data = cb.data || "";
  const chat = (cb.message || {}).chat || {};
  const chatId = chat.id;
  const messageId = (cb.message || {}).message_id;
  const senderId = (cb.from || {}).id;
  if (!chatId || chat.type !== "private") { await panelAnswer(env, cb.id, "فقط در چت خصوصی با ربات."); return false; }
  if (cfg.owner_telegram_id !== null && senderId !== cfg.owner_telegram_id) {
    await panelAnswer(env, cb.id, "این پنل فقط برای مالک کانال است."); return false;
  }
  await panelAnswer(env, cb.id);
  let changed = false;
  if (data === "m:main") await showSection(env, chatId, messageId, "main", cfg, state);
  else if (data === "m:queue") await showSection(env, chatId, messageId, "queue", cfg, state);
  else if (data === "m:today") await showSection(env, chatId, messageId, "today", cfg, state);
  else if (data === "m:media") await showSection(env, chatId, messageId, "media", cfg, state);
  else if (data === "send:next") {
    const items = queueItems(await loadQueue(env));
    if (items.length) await sendNow(env, ctx, items[0].id, cfg, state, chatId, messageId);
    else await panelEdit(env, chatId, messageId, "📋 صف خالی است — پستی برای ارسال فوری نیست.", kb([[["◀️ بازگشت", "m:main"]]]));
  } else if (data === "send:photo") await sendPhotoNow(env, ctx, cfg, state, chatId, messageId);
  else if (data === "send:music") await sendMusicNow(env, ctx, cfg, state, chatId, messageId);
  else if (data.startsWith("send:")) await sendNow(env, ctx, data.slice(5), cfg, state, chatId, messageId);
  else if (data === "m:settings") await showSection(env, chatId, messageId, "settings", cfg, state);
  else if (data === "m:stats") await showSection(env, chatId, messageId, "stats", cfg, state);
  else if (data === "m:forward") await showSection(env, chatId, messageId, "forward", cfg, state);
  else if (data === "m:toggle") {
    cfg.enabled = !cfg.enabled; await saveConfig(env, cfg); changed = true;
    await showSection(env, chatId, messageId, "main", cfg, state);
  } else if (data === "m:add") {
    await setPending(env, state, senderId, "add");
    await panelEdit(env, chatId, messageId,
      "✍️ پست دستی\n━━━━━━━━━━━━━━\nمتن پست را در یک پیام بفرستید.\nپست به ابتدای صف می‌رود و با تگ @DNBLM | + منتشر می‌شود.",
      kb([[["❌ لغو", "m:main"]]]));
  } else if (data === "s:hours") {
    await setPending(env, state, senderId, "hours");
    await panelEdit(env, chatId, messageId,
      "🕘 ساعت‌ها\n━━━━━━━━━━━━━━\nساعت شروع و پایان را به این شکل بفرستید:\n10:00-23:00",
      kb([[["❌ لغو", "m:settings"]]]));
  } else if (data === "s:password") {
    await setPending(env, state, senderId, "password");
    await panelEdit(env, chatId, messageId,
      "🔑 رمز پنل\n━━━━━━━━━━━━━━\nرمز جدید را در یک پیام بفرستید.\nرمز فقط به‌صورت هش ذخیره می‌شود و در هیچ پیامی نمایش داده نمی‌شود.",
      kb([[["❌ لغو", "m:settings"]]]));
  } else if (data === "s:forward") {
    cfg.forwarding_enabled = !cfg.forwarding_enabled; await saveConfig(env, cfg); changed = true;
    await showSection(env, chatId, messageId, "forward", cfg, state);
  } else if (data === "s:media") {
    cfg.media_enabled = !cfg.media_enabled; await saveConfig(env, cfg); changed = true;
    await showSection(env, chatId, messageId, "media", cfg, state);
  } else if (data === "s:captionlang") {
    cfg.caption_lang = cfg.caption_lang === "fa" ? "en" : "fa";
    await saveConfig(env, cfg); changed = true;
    await showSection(env, chatId, messageId, "settings", cfg, state);
  } else if (data.startsWith("q:skip:") || data.startsWith("q:del:")) {
    const n = Number(data.split(":").pop());
    const items = queueItems(await loadQueue(env));
    if (n >= 1 && n <= items.length) {
      const target = items[n - 1];
      const queue = await loadQueue(env);
      for (const q of queue.items || []) if (q.id === target.id) q.status = data.startsWith("q:skip:") ? "skipped" : "deleted";
      await saveQueue(env, queue);
    }
    await showSection(env, chatId, messageId, "queue", cfg, state);
  } else if (data.startsWith("q:edit:")) {
    const n = Number(data.split(":").pop());
    await setPending(env, state, senderId, `edit:${n}`);
    await panelEdit(env, chatId, messageId,
      `✏️ ویرایش پست ${n}\n━━━━━━━━━━━━━━\nمتن جدید را در یک پیام بفرستید.`,
      kb([[["❌ لغو", "m:queue"]]]));
  } else {
    await showSection(env, chatId, messageId, "main", cfg, state);
  }
  return changed;
}

async function handlePendingText(env, chatId, senderId, text, cfg, state) {
  const pending = state.panel_pending || {};
  if (pending.user !== senderId) return false;
  const action = pending.action || "";
  await clearPending(env, state);
  if (action === "add") {
    const queue = await loadQueue(env);
    (queue.items = queue.items || []).push({ id: `manual-${Date.now()}`, source: "manual", text, status: "queued" });
    await saveQueue(env, queue);
    await panelReply(env, chatId, "✅ پست دستی به صف اضافه شد و اول منتشر می‌شود.",
      kb([[["📋 دیدن صف", "m:queue"], ["◀️ منو", "m:main"]]]));
    return true;
  }
  if (action === "hours") {
    if (/^\d{1,2}:\d{2}-\d{1,2}:\d{2}$/.test(text)) {
      const [start, end] = text.split("-");
      cfg.window_start = start; cfg.window_end = end; await saveConfig(env, cfg);
      await panelReply(env, chatId, `✅ پنجره‌ی پست ${start} تا ${end} تهران تنظیم شد.`, kb([[["◀️ منو", "m:main"]]]));
    } else {
      await panelReply(env, chatId, "❌ شکل ساعت درست نیست. مثال: 10:00-23:00", kb([[["◀️ منو", "m:main"]]]));
    }
    return true;
  }
  if (action === "password") {
    cfg.panel_password_sha256 = await sha256Hex(text);
    await saveConfig(env, cfg);
    await panelReply(env, chatId, "✅ رمز پنل تنظیم شد. (فقط هش آن ذخیره شد، نه خود رمز.)", kb([[["◀️ منو", "m:main"]]]));
    return true;
  }
  if (action.startsWith("edit:")) {
    const n = Number(action.split(":")[1]);
    const items = queueItems(await loadQueue(env));
    if (n >= 1 && n <= items.length) {
      const target = items[n - 1];
      const queue = await loadQueue(env);
      for (const q of queue.items || []) if (q.id === target.id) q.text = text;
      await saveQueue(env, queue);
      await panelReply(env, chatId, `✅ پست ${n} ویرایش شد.`, kb([[["📋 دیدن صف", "m:queue"], ["◀️ منو", "m:main"]]]));
    } else {
      await panelReply(env, chatId, "❌ آن پست در صف نیست.", kb([[["◀️ منو", "m:main"]]]));
    }
    return true;
  }
  return false;
}

async function handleCommand(env, chatId, senderId, text, cfg, state) {
  const parts = text.split(/\s+/, 2);
  const cmd = parts[0].split("@")[0].toLowerCase();
  const arg = (text.slice(parts[0].length) || "").trim();
  const queue = await loadQueue(env);
  const back = kb([[["◀️ بازگشت به منو", "m:main"]]]);
  if (cmd === "/start" || cmd === "/panel") {
    await panelReply(env, chatId, mainMenuText(cfg, state), mainMenuKb(cfg));
  } else if (cmd === "/help") {
    await panelReply(env, chatId, PANEL_HELP, kb([[["◀️ منو", "m:main"]]]));
  } else if (cmd === "/queue") {
    await panelReply(env, chatId, await queueText(env), await queueKb(env));
  } else if (cmd === "/today") {
    await panelReply(env, chatId, await todayText(env), await todayKb(env));
  } else if (cmd === "/pause") {
    cfg.enabled = false; await saveConfig(env, cfg);
    await panelReply(env, chatId, "⏸️ ربات متوقف شد. تا /resume هیچ پستی نمی‌رود.", back);
    return true;
  } else if (cmd === "/resume") {
    cfg.enabled = true; await saveConfig(env, cfg);
    await panelReply(env, chatId, `▶️ ربات شروع شد. پست‌ها از ${cfg.start_date} در پنجره‌ی ${cfg.window_start} تا ${cfg.window_end} می‌روند.`, back);
    return true;
  } else if (cmd === "/add" && arg) {
    (queue.items = queue.items || []).push({ id: `manual-${Date.now()}`, source: "manual", text: arg, status: "queued" });
    await saveQueue(env, queue);
    await panelReply(env, chatId, "✅ پست دستی به صف اضافه شد.", back);
  } else if ((cmd === "/skip" || cmd === "/delete") && /^\d+$/.test(arg)) {
    const items = queueItems(queue);
    const n = Number(arg);
    if (n >= 1 && n <= items.length) {
      const target = items[n - 1];
      for (const q of queue.items || []) if (q.id === target.id) q.status = cmd === "/skip" ? "skipped" : "deleted";
      await saveQueue(env, queue);
      await panelReply(env, chatId, `✅ پست ${n} ${cmd === "/skip" ? "رد شد" : "حذف شد"}.`, back);
    } else await panelReply(env, chatId, "❌ پستی با آن شماره در صف نیست. /queue را ببینید.", back);
  } else if (cmd === "/edit" && arg) {
    const m = arg.match(/^(\d+)\s+([\s\S]+)$/);
    const items = queueItems(queue);
    if (m && Number(m[1]) >= 1 && Number(m[1]) <= items.length) {
      const target = items[Number(m[1]) - 1];
      for (const q of queue.items || []) if (q.id === target.id) q.text = m[2].trim();
      await saveQueue(env, queue);
      await panelReply(env, chatId, `✅ پست ${m[1]} ویرایش شد.`, back);
    } else await panelReply(env, chatId, "❌ شکل دستور: /edit <شماره> <متن جدید>", back);
  } else if (cmd === "/hours" && /^\d{1,2}:\d{2}-\d{1,2}:\d{2}$/.test(arg)) {
    const [start, end] = arg.split("-");
    cfg.window_start = start; cfg.window_end = end; await saveConfig(env, cfg);
    await panelReply(env, chatId, `✅ پنجره‌ی پست ${start} تا ${end} تهران تنظیم شد.`, back);
    return true;
  } else if (cmd === "/setpassword" && arg) {
    cfg.panel_password_sha256 = await sha256Hex(arg);
    await saveConfig(env, cfg);
    await panelReply(env, chatId, "✅ رمز پنل تنظیم شد. (فقط هش آن ذخیره شد، نه خود رمز.)", back);
    return true;
  } else if (cmd === "/stats") {
    await panelReply(env, chatId, await statsText(env, cfg, state), back);
  } else {
    await panelReply(env, chatId, "❓ دستور ناشناخته یا ناقص است.\n" + PANEL_HELP, kb([[["◀️ منو", "m:main"]]]));
  }
  return false;
}

async function handleUpdate(env, ctx, upd) {
  await ensureSeeded(env);
  const cfg = await loadConfig(env);
  const state = await loadState(env);
  if (upd.callback_query) {
    await handleCallback(env, ctx, upd, cfg, state);
    return;
  }
  const msg = upd.message || {};
  const chat = msg.chat || {};
  if (chat.type !== "private") return; // panel only in private chat
  const senderId = (msg.from || {}).id;
  const text = (msg.text || "").trim();
  if (cfg.owner_telegram_id === null || cfg.owner_telegram_id === undefined) {
    if (text.split(/\s+/)[0].split("@")[0].toLowerCase() === "/start") {
      cfg.owner_telegram_id = senderId;
      await saveConfig(env, cfg);
      await panelReply(env, chat.id, "🎉 شما مالک پنل DNBLM شدید.\n\n" + mainMenuText(cfg, state), mainMenuKb(cfg));
      return;
    }
    await panelReply(env, chat.id, "اول /start را بفرستید تا پنل برای شما ثبت شود.");
    return;
  }
  if (senderId !== cfg.owner_telegram_id) {
    await panelReply(env, chat.id, "🔒 این پنل فقط برای مالک کانال است.");
    return;
  }
  // Owner uploads: a photo/audio message goes into the media library
  // (Erfan 2026-12-11). Checked before the text guard — uploads have no
  // text, only an optional caption.
  if (uploadFromMessage(msg)) { await handleUpload(env, chat.id, msg, cfg); return; }
  if (!text) return;
  if (!text.startsWith("/")) { await handlePendingText(env, chat.id, senderId, text, cfg, state); return; }
  await handleCommand(env, chat.id, senderId, text, cfg, state);
}

// ---------------------------------------------------------------- HTTP + cron entry points
export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (request.method === "GET" && url.pathname === "/status") {
      const cfg = await loadConfig(env).catch(() => defaultConfig());
      const state = await loadState(env).catch(() => defaultState());
      const queue = await loadQueue(env).catch(() => ({ date: "", items: [] }));
      const seeded = (await kv(env).get("archive")) !== null;
      return new Response(JSON.stringify({
        worker: "dnblm-bot", version: VERSION, kv_seeded: seeded,
        enabled: cfg.enabled, start_date: cfg.start_date,
        today: state.today, today_total: state.today_total || 0,
        total_posts: state.total_posts || 0, owner_telegram_id: cfg.owner_telegram_id,
        queue_date: queue.date, queue_queued: (queue.items || []).filter((q) => q.status === "queued").length,
        token_set: !!(env.TELEGRAM_BOT_TOKEN || "").trim(),
      }), { headers: { "Content-Type": "application/json" } });
    }
    if (request.method === "GET" && url.pathname === "/seed") {
      const forceData = url.searchParams.get("force") === "data";
      const result = await ensureSeeded(env, forceData);
      return new Response(JSON.stringify({ ok: true, ...result }), { headers: { "Content-Type": "application/json" } });
    }
    if (request.method === "GET" && url.pathname === "/") {
      return new Response(`dnblm-bot worker ${VERSION} — ok. GET /status for status, GET /seed to seed KV from GitHub.`, { headers: { "Content-Type": "text/plain" } });
    }
    if (request.method !== "POST") return new Response("Method not allowed", { status: 405 });
    // Telegram webhook (and the secret check, once a secret_token is set
    // on setWebhook — see CLOUDFLARE.md).
    if (env.TELEGRAM_WEBHOOK_SECRET) {
      const got = request.headers.get("x-telegram-bot-api-secret-token") || "";
      if (got !== env.TELEGRAM_WEBHOOK_SECRET) return new Response("Forbidden", { status: 403 });
    }
    let upd;
    try { upd = await request.json(); } catch { return new Response("Bad JSON", { status: 400 }); }
    if (!upd || (upd.update_id === undefined && !upd.message && !upd.callback_query)) {
      return new Response("Not a Telegram update", { status: 400 });
    }
    await handleUpdate(env, ctx, upd);
    return new Response("OK");
  },

  async scheduled(event, env, ctx) {
    const result = await doScheduled(env, ctx);
    return result;
  },
};

// Named exports for the local test harness (not used by Cloudflare).
export const __internals = {
  nowTehran, formatPost, footerFor, randomPicks, shouldPostNow,
  mediaKindForToday, sha256Hex, ensureSeeded, generateQueue, doPost, doScheduled,
};
