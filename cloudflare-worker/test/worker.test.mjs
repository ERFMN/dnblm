// Local tests for the Cloudflare Worker port of the DNBLM bot.
// Zero live network calls: Telegram + GitHub raw are mocked, KV is in-memory.
// Run: node test/worker.test.mjs
import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";
import path from "node:path";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const DATA = path.resolve(ROOT, "..", "data");

const worker = await import("../worker.js");
const handler = worker.default;
const T = worker.__internals;

let passed = 0, failed = 0;
function check(name, cond, extra = "") {
  if (cond) { passed++; console.log(`  ok  ${name}`); }
  else { failed++; console.log(`  FAIL ${name} ${extra}`); }
}

// ---- mocks ---------------------------------------------------------------
class MockKV {
  constructor() { this.map = new Map(); }
  async get(k) { const v = this.map.get(k); return v === undefined ? null : v; }
  async put(k, v) { this.map.set(k, typeof v === "string" ? v : JSON.stringify(v)); }
  async delete(k) { this.map.delete(k); }
  async list() { return { keys: [...this.map.keys()].map((name) => ({ name })) }; }
}
function seedKV(kv) {
  for (const key of ["config", "state", "queue", "stats", "archive", "similar", "media", "media-library"]) {
    kv.map.set(key, readFileSync(path.join(DATA, `${key}.json`), "utf-8"));
  }
}
function freshEnv(kv) {
  return { DNBLM_KV: kv, TELEGRAM_BOT_TOKEN: "TEST_TOKEN",
    AI: { run: async () => ({ response: "Headphones on, world off." }) } };
}
const NOOP_CTX = { waitUntil: () => {} };

let msgId = 5000;
let tgCalls = [];
let forwardBehavior = "ok"; // "ok" | "fail-once" | "fail-always"
let forwardAttempts = 0;
function resetMock() { tgCalls = []; forwardBehavior = "ok"; forwardAttempts = 0; msgId = 5000; }

globalThis.fetch = async (url, init = {}) => {
  const u = String(url);
  if (u.startsWith("https://raw.githubusercontent.com/")) {
    const key = u.split("/").pop().replace(".json", "");
    try {
      const body = readFileSync(path.join(DATA, `${key}.json`), "utf-8");
      return { ok: true, status: 200, text: async () => body, json: async () => JSON.parse(body) };
    } catch { return { ok: false, status: 404, text: async () => "not found", json: async () => ({}) }; }
  }
  if (u.startsWith("https://images.unsplash.com/")) {
    // Mocked photo download (sendMedia source_url path).
    return { ok: true, status: 200, arrayBuffer: async () => new ArrayBuffer(10), text: async () => "", json: async () => ({}) };
  }
  if (u.includes("api.telegram.org")) {
    const method = u.split("/").pop();
    const body = init.body ? (typeof init.body === "string" ? JSON.parse(init.body) : {}) : {};
    if (u.includes("/file/bot")) {
      // Mocked Telegram file download (auto-caption path).
      return { ok: true, status: 200, arrayBuffer: async () => new Uint8Array([0xff, 0xd8, 0xff]).buffer, text: async () => "", json: async () => ({}) };
    }
    if (method === "getFile") {
      tgCalls.push({ method, body });
      return { ok: true, json: async () => ({ ok: true, result: { file_path: "photos/file_0.jpg" } }) };
    }
    if (init.body && typeof init.body.get === "function") {
      // Multipart (sendPhoto/sendAudio via file upload): pull the caption out.
      body._multipart = true;
      const cap = init.body.get("caption");
      if (cap !== null && cap !== undefined) body.caption = cap;
    }
    tgCalls.push({ method, body });
    if (method === "forwardMessage") {
      forwardAttempts++;
      if (forwardBehavior === "fail-always") return { ok: true, json: async () => ({ ok: false, error_code: 400, description: "Bad Request: MESSAGE_ID_INVALID" }) };
      if (forwardBehavior === "fail-once" && forwardAttempts === 1) return { ok: true, json: async () => ({ ok: false, error_code: 400, description: "Bad Request: MESSAGE_ID_INVALID" }) };
      return { ok: true, json: async () => ({ ok: true, result: { message_id: 9000 } }) };
    }
    if (method === "sendMessage" || method === "sendPhoto" || method === "sendAudio") {
      return { ok: true, json: async () => ({ ok: true, result: { message_id: msgId++ } }) };
    }
    return { ok: true, json: async () => ({ ok: true, result: true }) };
  }
  throw new Error(`unexpected fetch in test: ${u}`);
};

const OWNER = 100135841;
const upd = (id, extra) => ({ update_id: id, ...extra });
const msgUpd = (id, userId, text, msgIdN = 10) => upd(id, { message: { message_id: msgIdN, chat: { id: userId, type: "private" }, from: { id: userId }, text } });
const cbUpd = (id, userId, data, msgIdN = 17) => upd(id, { callback_query: { id: `cb${id}`, data, from: { id: userId }, message: { message_id: msgIdN, chat: { id: userId, type: "private" } } } });
async function postUpdate(env, update, ctx = NOOP_CTX) {
  const req = new Request("https://dnblm-bot.officialerf.workers.dev/", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(update) });
  return handler.fetch(req, env, ctx);
}
async function getPath(env, p) {
  const req = new Request(`https://dnblm-bot.officialerf.workers.dev${p}`);
  const res = await handler.fetch(req, env, NOOP_CTX);
  return { status: res.status, text: await res.text() };
}
const sentToChannel = () => tgCalls.filter((c) => c.method === "sendMessage" && c.body.chat_id === -1001363434981);
const sentToOwner = () => tgCalls.filter((c) => c.method === "sendMessage" && c.body.chat_id === OWNER);

// ---- 1. /seed + /status ---------------------------------------------------
console.log("1. seed + status");
{
  const kv = new MockKV();
  const env = freshEnv(kv);
  const st0 = JSON.parse((await getPath(env, "/status")).text);
  check("status before seed: kv_seeded=false", st0.kv_seeded === false);
  check("status before seed: token_set=true (test token)", st0.token_set === true);
  const seed = JSON.parse((await getPath(env, "/seed")).text);
  check("seed seeds all 8 keys", seed.seeded.length === 8, JSON.stringify(seed));
  const arch = JSON.parse(kv.map.get("archive"));
  check("archive seeded: 801 posts", arch.posts.length === 801, `got ${arch.posts.length}`);
  check("archive seeded: every post originally tagged (spot-check)",
    arch.posts.slice(0, 5).every((p) => typeof p.text === "string" && p.text.length > 0));
  const st1 = JSON.parse((await getPath(env, "/status")).text);
  check("status after seed: kv_seeded=true", st1.kv_seeded === true);
  check("status after seed: queue 2026-12-29, 4 queued", st1.queue_date === "2026-12-29" && st1.queue_queued === 4);
  const seed2 = JSON.parse((await getPath(env, "/seed")).text);
  check("second /seed is a no-op", seed2.seeded.length === 0 && seed2.skipped.length === 8);
}

// ---- 2. menu + owner gating ----------------------------------------------
console.log("2. menu + owner gating");
{
  const kv = new MockKV(); seedKV(kv);
  const env = freshEnv(kv); resetMock();
  await postUpdate(env, msgUpd(1, OWNER, "/start"));
  const menu = sentToOwner()[0];
  check("owner /start gets menu", !!menu && menu.body.text.includes("🎛️ پنل DNBLM"));
  check("menu has m:today button", JSON.stringify(menu.body.reply_markup).includes("m:today"));
  check("menu has send:next button", JSON.stringify(menu.body.reply_markup).includes("send:next"));
  check("menu has send:photo button", JSON.stringify(menu.body.reply_markup).includes("send:photo"));
  check("menu has send:music button", JSON.stringify(menu.body.reply_markup).includes("send:music"));
  check("menu is 5 rows x 2 buttons (photo + music in last row)",
    menu.body.reply_markup.inline_keyboard.length === 5
    && menu.body.reply_markup.inline_keyboard.every((r) => r.length === 2));
  resetMock();
  await postUpdate(env, msgUpd(2, 999999, "/start"));
  check("non-owner gets lock message", sentToOwner().length === 0
    && tgCalls.some((c) => c.body.text && c.body.text.includes("فقط برای مالک کانال")));
  resetMock();
  await postUpdate(env, cbUpd(3, 999999, "m:today"));
  check("non-owner callback rejected", tgCalls.some((c) => c.method === "answerCallbackQuery")
    && !tgCalls.some((c) => c.method === "editMessageText"));
}

// ---- 3. today view ---------------------------------------------------------
console.log("3. today view");
{
  const kv = new MockKV(); seedKV(kv);
  const env = freshEnv(kv); resetMock();
  await postUpdate(env, cbUpd(10, OWNER, "m:today"));
  const edit = tgCalls.find((c) => c.method === "editMessageText");
  check("today view shows next queue date (2026-12-29)", edit.body.text.includes("2026-12-29"));
  check("today view labels archive + similar", edit.body.text.includes("🗄️ آرشیو") && edit.body.text.includes("✨ مشابه +"));
  check("today view has per-post send-now buttons", JSON.stringify(edit.body.reply_markup).includes("send:arch-2024-06-01-3578"));
}

// ---- 4. Send Now: one post, footer per source, double-post guard ----------
console.log("4. Send Now");
{
  const kv = new MockKV(); seedKV(kv);
  const env = freshEnv(kv); resetMock();
  await postUpdate(env, cbUpd(20, OWNER, "send:next"));
  check("send:next posts exactly one channel message", sentToChannel().length === 1, `got ${sentToChannel().length}`);
  check("first send is the first queued post (arch-2024-06-01-3578)",
    sentToChannel()[0].body.text.startsWith("F U T U R E"));
  check("archive footer is @DNBLM only", sentToChannel()[0].body.text.endsWith("\n\n@DNBLM"));
  const q1 = JSON.parse(kv.map.get("queue"));
  check("first queue item marked posted", q1.items[0].status === "posted");
  const st1 = JSON.parse(kv.map.get("state"));
  check("posted_ids includes first item", st1.posted_ids.includes("arch-2024-06-01-3578"));
  check("manual Send Now does NOT consume the daily auto quota (today_total stays 0 after rollover reset)",
    st1.today_total === 0, `got ${st1.today_total}`);
  check("manual Send Now does NOT reset the auto gap timer",
    st1.last_post_at === "2026-12-02T21:03:26.254275+03:30", st1.last_post_at || "");
  check("manual post is marked manual in stats",
    (JSON.parse(kv.map.get("stats")).posts || []).some((p) => p.message_id === 5000 && p.manual === true));
  check("forward enqueued with due_at ~+60s", (() => {
    const pf = JSON.parse(kv.map.get("pending_forwards") || "[]");
    return pf.length === 1 && pf[0].message_id === 5000 && pf[0].due_at > Date.now() && pf[0].due_at <= Date.now() + 65000;
  })());
  resetMock();
  await postUpdate(env, cbUpd(21, OWNER, "send:next"));
  check("second send:next posts the NEW first post (arch-2025-10-16-4415)",
    sentToChannel().length === 1 && sentToChannel()[0].body.text.includes("هر تصمیمی که میگیری"));
  resetMock();
  await postUpdate(env, cbUpd(22, OWNER, "send:sim-016"));
  check("similar post footer is @DNBLM | +", sentToChannel().length === 1
    && sentToChannel()[0].body.text.endsWith("\n\n@DNBLM | +"), sentToChannel()[0]?.body.text.slice(-30));
  resetMock();
  await postUpdate(env, cbUpd(23, OWNER, "send:sim-016"));
  check("re-tapping a posted item sends nothing (double-post guard)",
    sentToChannel().length === 0 && tgCalls.some((c) => c.body.text && c.body.text.includes("قبلاً ارسال شده")));
  const q2 = JSON.parse(kv.map.get("queue"));
  check("queue now: 3 posted, 1 queued (sim-004)", q2.items.filter((i) => i.status === "posted").length === 3
    && q2.items.filter((i) => i.status === "queued").length === 1);
}

// ---- 5. footers + password -------------------------------------------------
console.log("5. footers + password");
{
  check("formatPost archive", T.formatPost("سلام", "archive") === "سلام\n\n@DNBLM");
  check("formatPost similar", T.formatPost("سلام", "similar") === "سلام\n\n@DNBLM | +");
  check("formatPost manual", T.formatPost("سلام", "manual") === "سلام\n\n@DNBLM | +");
  check("formatPost strips existing footer (no doubling)",
    T.formatPost("سلام\n\n@DNBLM", "similar") === "سلام\n\n@DNBLM | +");
  check("formatPost strips existing + footer",
    T.formatPost("سلام\n\n@DNBLM | +", "archive") === "سلام\n\n@DNBLM");
  const kv = new MockKV(); seedKV(kv);
  const env = freshEnv(kv); resetMock();
  await postUpdate(env, msgUpd(30, OWNER, "/setpassword hunter2-test"));
  const cfg = JSON.parse(kv.map.get("config"));
  check("password stored as sha256 only",
    cfg.panel_password_sha256 === createHash("sha256").update("hunter2-test").digest("hex"));
  check("password plaintext nowhere in KV",
    ![...kv.map.values()].some((v) => v.includes("hunter2-test")));
  check("password hash unchanged from seed? (it changed: set works)",
    cfg.panel_password_sha256 !== "3d79eb0ed04ccd8d56d3b6b8553c0f833fd978fe91d80ba071592e5e24cb7d9a");
}

// ---- 6. random queue --------------------------------------------------------
console.log("6. random queue");
{
  const kv = new MockKV(); seedKV(kv);
  const env = freshEnv(kv);
  const arch = JSON.parse(kv.map.get("archive")).posts;
  const idx = new Map(arch.map((p, i) => [p.id, i]));
  const q1 = await T.generateQueue(env, "2027-01-01");
  // Simulate the day actually posting: mark q1's items posted so the
  // next day's queue picks fresh items instead of carrying them over.
  const st6 = JSON.parse(kv.map.get("state"));
  st6.posted_ids = [...(st6.posted_ids || []), ...q1.items.map((i) => i.id)];
  kv.map.set("state", JSON.stringify(st6));
  const q2 = await T.generateQueue(env, "2027-01-02");
  check("queue is 2 archive + 2 similar", q1.items.filter((i) => i.source === "archive").length === 2
    && q1.items.filter((i) => i.source === "similar").length === 2);
  const a1 = q1.items.filter((i) => i.source === "archive").map((i) => idx.get(i.id)).sort((a, b) => a - b);
  check("archive picks not adjacent", a1[1] - a1[0] > 1, JSON.stringify(a1));
  check("two queue generations differ (random)", JSON.stringify(q1.items.map((i) => i.id)) !== JSON.stringify(q2.items.map((i) => i.id)));
  check("queue excludes already-posted ids", !q1.items.some((i) => ["arch-2017-11-11-2", "arch-2017-11-11-3"].includes(i.id)));
}

// ---- 7. cron: before start_date = no post ----------------------------------
console.log("7. cron gating");
{
  const kv = new MockKV(); seedKV(kv);
  const env = freshEnv(kv); resetMock();
  // Pin start_date to the far future: the seeded repo config now starts
  // 2026-12-03 (already past), so the test must set its own future date.
  const cfg7 = JSON.parse(kv.map.get("config"));
  cfg7.start_date = "2999-01-01";
  kv.map.set("config", JSON.stringify(cfg7));
  const before = await T.doScheduled(env, NOOP_CTX);
  check("cron before start_date posts nothing", before.posted === false && sentToChannel().length === 0, before.reason || "");
  check("cron before start_date: queue still 2026-12-29 (no regen needed)",
    JSON.parse(kv.map.get("queue")).date === "2026-12-29");
}

// ---- 8. cron: after start, one post + forward enqueue ----------------------
console.log("8. cron posting");
{
  const kv = new MockKV(); seedKV(kv);
  const env = freshEnv(kv);
  const cfg = JSON.parse(kv.map.get("config"));
  const today = new Date().toISOString().slice(0, 10);
  cfg.start_date = today; cfg.enabled = true; cfg.window_start = "00:00"; cfg.window_end = "24:00"; cfg.min_gap_minutes = 0;
  cfg.photo_weekdays = [0, 1, 2, 3, 4, 5, 6]; // every day is a photo day (date-independent test)
  kv.map.set("config", JSON.stringify(cfg));
  const st = JSON.parse(kv.map.get("state"));
  st.today = today; st.today_total = 3; st.today_archive = 2; st.today_similar = 1; st.last_post_at = null; st.today_forwards = 0;
  kv.map.set("state", JSON.stringify(st));
  const origRandom = Math.random;
  Math.random = () => 0; // force the chance check to pass
  resetMock();
  const res = await T.doScheduled(env, NOOP_CTX);
  Math.random = origRandom;
  // First post of a photo day is a photo now that 6 surreal photos are usable.
  check("cron posts one message when due (photo post on a photo day)",
    res.posted === true && res.kind === "photo"
    && (sentToChannel().length + tgCalls.filter((c) => c.method === "sendPhoto").length) === 1, JSON.stringify(res));
  const st2 = JSON.parse(kv.map.get("state"));
  check("daily total reaches 4/4", st2.today_total === 4);
  check("forward enqueued for the cron post", (JSON.parse(kv.map.get("pending_forwards") || "[]")).length === 1);
  resetMock();
  const res2 = await T.doScheduled(env, NOOP_CTX);
  check("cron at quota posts nothing more", res2.posted === false && sentToChannel().length === 0);
}

// ---- 9. forward processing: retry + stale pickup ---------------------------
console.log("9. forwards");
{
  const kv = new MockKV(); seedKV(kv);
  const env = freshEnv(kv);
  const st = JSON.parse(kv.map.get("state"));
  st.today = new Date().toISOString().slice(0, 10); st.today_forwards = 0;
  kv.map.set("state", JSON.stringify(st));
  // stale entry, fail-once behaviour -> 2 forward calls, entry cleared
  kv.map.set("pending_forwards", JSON.stringify([{ message_id: 4597, due_at: Date.now() - 10 * 60 * 1000, attempts: 0, status: "pending" }]));
  resetMock(); forwardBehavior = "fail-once";
  const origRandom = Math.random; Math.random = () => 1; // cron chance check fails -> no new post
  await T.doScheduled(env, NOOP_CTX);
  Math.random = origRandom;
  const fwdCalls = tgCalls.filter((c) => c.method === "forwardMessage");
  check("stale forward retried once after MESSAGE_ID_INVALID (2 calls)", fwdCalls.length === 2, `got ${fwdCalls.length}`);
  check("forward targets DNBLMGP with correct ids",
    fwdCalls[0].body.chat_id === -1002115697205 && fwdCalls[0].body.from_chat_id === -1001363434981 && fwdCalls[0].body.message_id === 4597);
  check("forwarded entry cleared after success", (JSON.parse(kv.map.get("pending_forwards") || "[]")).length === 0);
  check("today_forwards incremented", JSON.parse(kv.map.get("state")).today_forwards === 1);
  // fail-always on a fresh (non-stale) entry: waitUntil path would handle it;
  // cron staleOnly must NOT touch it yet
  kv.map.set("pending_forwards", JSON.stringify([{ message_id: 4598, due_at: Date.now() + 60000, attempts: 0, status: "pending" }]));
  resetMock(); forwardBehavior = "fail-always";
  await T.doScheduled(env, NOOP_CTX);
  check("cron does not touch a fresh (not stale) forward",
    tgCalls.filter((c) => c.method === "forwardMessage").length === 0
    && JSON.parse(kv.map.get("pending_forwards")).length === 1);
}

// ---- 10. Send Photo Now ----------------------------------------------------
console.log("10. Send Photo Now");
{
  const kv = new MockKV(); seedKV(kv);
  const env = freshEnv(kv); resetMock();
  await postUpdate(env, msgUpd(40, OWNER, "/start"));
  const menu = sentToOwner()[0];
  check("menu has send:photo button", JSON.stringify(menu.body.reply_markup).includes("send:photo"));
  // Seeded library (surreal minimal): 6 usable surreal photos, 9 archived
  // moody ones. send:photo must pick a SURREAL one, never an archived one.
  resetMock();
  await postUpdate(env, cbUpd(41, OWNER, "send:photo"));
  const photos = tgCalls.filter((c) => c.method === "sendPhoto");
  check("seeded library: exactly one sendPhoto", photos.length === 1, `got ${photos.length}`);
  check("seeded library: caption ends with @DNBLM | +",
    photos.length === 1 && (photos[0].body.caption || "").endsWith("\n\n@DNBLM | +"),
    photos[0]?.body.caption?.slice(-30));
  const st0 = JSON.parse(kv.map.get("state"));
  const picked = (st0.posted_ids || []).find((id) => id.startsWith("surreal-"));
  check("seeded library: picked photo is a surreal one (never archived)",
    !!picked, `posted_ids: ${(st0.posted_ids || []).join(",")}`);
  check("seeded library: forward enqueued", (() => {
    const pf = JSON.parse(kv.map.get("pending_forwards") || "[]");
    return pf.length === 1 && pf[0].message_id === 5000;
  })());
  check("seeded library: today_media is photo", st0.today_media === "photo");
  // Second tap: no daily limit on manual taps (Erfan 2026-12-06) — posts
  // a second, DIFFERENT photo (posted ids are never re-picked).
  const firstCaption = photos[0].body.caption;
  resetMock();
  await postUpdate(env, cbUpd(42, OWNER, "send:photo"));
  const photos2nd = tgCalls.filter((c) => c.method === "sendPhoto");
  check("second send:photo tap posts one more photo (no manual daily limit)",
    photos2nd.length === 1, `got ${photos2nd.length}`);
  check("second manual photo is a different photo (never re-picked)",
    photos2nd.length === 1 && photos2nd[0].body.caption !== firstCaption);
  // All-archived library: no usable photo → Persian reply, posts nothing.
  const kv2 = new MockKV(); seedKV(kv2);
  const env2 = freshEnv(kv2); resetMock();
  const lib2 = JSON.parse(kv2.map.get("media-library"));
  lib2.items = lib2.items.map((it) => ({ ...it, status: "archived — replaced by surreal minimal style 2026-12-02" }));
  kv2.map.set("media-library", JSON.stringify(lib2));
  await postUpdate(env2, cbUpd(43, OWNER, "send:photo"));
  check("all-archived library: no sendPhoto call", !tgCalls.some((c) => c.method === "sendPhoto"));
  check("all-archived library: no text post either", sentToChannel().length === 0);
  check("all-archived library: Persian no-photo reply",
    tgCalls.some((c) => c.body.text && c.body.text.includes("عکسی برای ارسال نیست")));
  // Mocked usable photo (file_id, so no download is attempted): posts once.
  const lib = JSON.parse(kv.map.get("media-library"));
  lib.items = [{ id: "lib-photo-test", type: "photo", file_id: "TEST_FILE_ID",
    caption: "بعضی وقتا فقط باید وایسی و نگاه کنی", title: "Test photo", photographer: "Test",
    license: "Unsplash License", source_url: "", file: "", status: "usable" }];
  kv.map.set("media-library", JSON.stringify(lib));
  // Reset the one-photo-per-day guard so this tap can post.
  const stReset = JSON.parse(kv.map.get("state"));
  stReset.today_media = null;
  kv.map.set("state", JSON.stringify(stReset));
  resetMock();
  await postUpdate(env, cbUpd(44, OWNER, "send:photo"));
  const photos2 = tgCalls.filter((c) => c.method === "sendPhoto");
  check("usable photo (file_id): exactly one sendPhoto", photos2.length === 1, `got ${photos2.length}`);
  check("usable photo (file_id): caption ends with @DNBLM | +",
    photos2.length === 1 && (photos2[0].body.caption || "").endsWith("\n\n@DNBLM | +"),
    photos2[0]?.body.caption?.slice(-30));
  const st1 = JSON.parse(kv.map.get("state"));
  check("usable photo (file_id): id in posted_ids", st1.posted_ids.includes("lib-photo-test"));
}

// ---- 11. catch-up beats gap + yesterday's leftovers carry over ----------
console.log("11. catch-up + carry-over (2026-12-05 debug)");
{
  const cfg = { start_date: "2026-01-01", enabled: true, posts_per_day: 4,
    window_start: "09:00", window_end: "24:00", min_gap_minutes: 120 };
  const state = { today_total: 3, today_archive: 2, today_similar: 1,
    last_post_at: new Date(Date.now() - 30 * 60 * 1000).toISOString() };
  const [okLate] = T.shouldPostNow(cfg, state, { date: "2026-12-06", hour: 22, minute: 30, epochMs: Date.now() });
  check("22:30 catch-up posts despite 30-min gap", okLate === true);
  const [okEarly, reasonEarly] = T.shouldPostNow(cfg, state, { date: "2026-12-06", hour: 21, minute: 0, epochMs: Date.now() });
  check("21:00 with 30-min gap still blocked", okEarly === false && String(reasonEarly).includes("gap"), reasonEarly || "");
  // Carry-over: yesterday's queue with one unposted similar item left.
  const kv = new MockKV(); seedKV(kv);
  const env = freshEnv(kv);
  const q = JSON.parse(kv.map.get("queue"));
  q.date = "2026-12-05";
  q.items.forEach((i) => { i.status = "posted"; });
  q.items[3].status = "queued"; // sim-004 left over
  kv.map.set("queue", JSON.stringify(q));
  const qNew = await T.generateQueue(env, "2026-12-06");
  check("leftover queued item carried into today's queue",
    qNew.items.some((i) => i.id === "sim-004" && i.status === "queued" && i.scheduled_date === "2026-12-06"));
  check("carried queue still 2 archive + 2 similar",
    qNew.items.filter((i) => i.source === "archive").length === 2
    && qNew.items.filter((i) => i.source === "similar").length === 2);
}

// ---- 12. uploads (photo/music → library) + Send Music Now ----------------
console.log("12. uploads + send music");
{
  const kv = new MockKV(); seedKV(kv);
  const env = freshEnv(kv); resetMock();
  const photoUpd = (id, userId, fileId, caption) => upd(id, { message: { message_id: 60, chat: { id: userId, type: "private" }, from: { id: userId }, photo: [{ file_id: fileId + "-small" }, { file_id: fileId }], caption } });
  const audioUpd = (id, userId, audio, caption) => upd(id, { message: { message_id: 61, chat: { id: userId, type: "private" }, from: { id: userId }, audio, caption } });
  const libItems = () => JSON.parse(kv.map.get("media-library")).items;
  const libBefore = libItems().length;

  // Owner sends a photo with a caption → added to the library.
  await postUpdate(env, photoUpd(50, OWNER, "UPLOAD_PHOTO_1", "یه عکس از خودم"));
  const addedPhoto = libItems().find((i) => i.file_id === "UPLOAD_PHOTO_1");
  check("owner photo upload added to library", libItems().length === libBefore + 1 && !!addedPhoto);
  check("uploaded photo is usable with his caption",
    !!addedPhoto && addedPhoto.type === "photo" && addedPhoto.caption === "یه عکس از خودم"
    && String(addedPhoto.status).startsWith("usable"));
  check("upload confirmation sent to owner",
    sentToOwner().some((c) => c.body.text && c.body.text.includes("به لیست اضافه شد")));

  // Same photo again → dedupe, no growth.
  resetMock();
  await postUpdate(env, photoUpd(51, OWNER, "UPLOAD_PHOTO_1", "دوباره"));
  check("duplicate upload does not grow the library", libItems().length === libBefore + 1);
  check("duplicate upload gets already-in-list reply",
    sentToOwner().some((c) => c.body.text && c.body.text.includes("قبلاً تو لیسته")));

  // Owner sends two tracks (no caption → title — performer).
  resetMock();
  await postUpdate(env, audioUpd(52, OWNER, { file_id: "UPLOAD_AUDIO_1", title: "Track One", performer: "Artist A", duration: 200 }));
  await postUpdate(env, audioUpd(53, OWNER, { file_id: "UPLOAD_AUDIO_2", title: "Track Two", performer: "Artist B", duration: 180 }, "کپشن خودم"));
  const addedAudio = libItems().filter((i) => ["UPLOAD_AUDIO_1", "UPLOAD_AUDIO_2"].includes(i.file_id));
  check("owner audio uploads added to library", addedAudio.length === 2);
  check("audio caption falls back to title — performer",
    addedAudio.find((i) => i.file_id === "UPLOAD_AUDIO_1")?.caption === "Track One — Artist A");
  check("audio caption keeps his own caption",
    addedAudio.find((i) => i.file_id === "UPLOAD_AUDIO_2")?.caption === "کپشن خودم");

  // Non-owner upload → rejected, nothing added.
  resetMock();
  const libCountBeforeStranger = libItems().length;
  await postUpdate(env, photoUpd(54, 999999, "STRANGER_PHOTO", "x"));
  check("non-owner upload rejected", libItems().length === libCountBeforeStranger
    && !libItems().some((i) => i.file_id === "STRANGER_PHOTO"));

  // Send Music Now: posts one track, manual (no quota), second tap another.
  const stBefore = JSON.parse(kv.map.get("state"));
  resetMock();
  await postUpdate(env, cbUpd(55, OWNER, "send:music"));
  const audios1 = tgCalls.filter((c) => c.method === "sendAudio" && c.body.chat_id === -1001363434981);
  check("send:music posts exactly one track", audios1.length === 1, `got ${audios1.length}`);
  check("send:music caption ends with @DNBLM | +",
    audios1.length === 1 && (audios1[0].body.caption || "").endsWith("\n\n@DNBLM | +"));
  const stAfter1 = JSON.parse(kv.map.get("state"));
  check("send:music does NOT consume the daily auto quota",
    stAfter1.today_total === stBefore.today_total);
  resetMock();
  await postUpdate(env, cbUpd(56, OWNER, "send:music"));
  const audios2 = tgCalls.filter((c) => c.method === "sendAudio" && c.body.chat_id === -1001363434981);
  check("second send:music tap posts the other track (never re-picked)",
    audios2.length === 1 && audios2[0].body.audio !== audios1[0].body.audio);

  // Empty music library → Persian reply, nothing posted.
  const kv2 = new MockKV(); seedKV(kv2);
  const env2 = freshEnv(kv2); resetMock();
  await postUpdate(env2, cbUpd(57, OWNER, "send:music"));
  check("send:music with empty library posts nothing",
    !tgCalls.some((c) => c.method === "sendAudio")
    && tgCalls.some((c) => c.body.text && c.body.text.includes("موزیکی برای ارسال نیست")));

  // Caption-less media posts footer-only — never a borrowed queue text
  // (Erfan 2026-12-11: caption fits the photo, or no caption).
  const kv3 = new MockKV(); seedKV(kv3);
  const env3 = freshEnv(kv3);
  kv3.map.set("media-library", JSON.stringify({ items: [
    { id: "upl-photo-nocap", type: "photo", file_id: "NOCAP_PHOTO", caption: "", status: "usable (owner upload)" },
    { id: "upl-audio-nocap", type: "audio", file_id: "NOCAP_AUDIO", caption: "", status: "usable (owner upload)" },
  ] }));
  kv3.map.set("media", JSON.stringify({ items: [] }));
  resetMock();
  await postUpdate(env3, cbUpd(58, OWNER, "send:photo"));
  const nocapPhotos = tgCalls.filter((c) => c.method === "sendPhoto" && c.body.chat_id === -1001363434981);
  check("caption-less photo posts footer-only (no borrowed text)",
    nocapPhotos.length === 1 && nocapPhotos[0].body.caption === "@DNBLM | +",
    nocapPhotos[0]?.body.caption);
  resetMock();
  await postUpdate(env3, cbUpd(59, OWNER, "send:music"));
  const nocapAudios = tgCalls.filter((c) => c.method === "sendAudio" && c.body.chat_id === -1001363434981);
  check("caption-less track posts footer-only (no borrowed text)",
    nocapAudios.length === 1 && nocapAudios[0].body.caption === "@DNBLM | +",
    nocapAudios[0]?.body.caption);

  // Auto-caption: caption-less photo upload gets an AI caption (mocked).
  const kv4 = new MockKV(); seedKV(kv4);
  const env4 = freshEnv(kv4); resetMock();
  await postUpdate(env4, photoUpd(60, OWNER, "UPLOAD_PHOTO_NOCAP", undefined));
  const autoCap = JSON.parse(kv4.map.get("media-library")).items.find((i) => i.file_id === "UPLOAD_PHOTO_NOCAP");
  check("caption-less upload gets an auto caption", !!autoCap && autoCap.caption === "headphones on, world off",
    autoCap?.caption);
  check("auto caption shown in confirmation",
    sentToOwner().some((c) => c.body.text && c.body.text.includes("کپشنش: «headphones on, world off»")));
  // AI failure: upload still stored, caption stays empty, honest note.
  const kv5 = new MockKV(); seedKV(kv5);
  const env5 = freshEnv(kv5);
  env5.AI = { run: async () => { throw new Error("ai down"); } };
  resetMock();
  await postUpdate(env5, photoUpd(61, OWNER, "UPLOAD_PHOTO_AIFAIL", undefined));
  const noCap = JSON.parse(kv5.map.get("media-library")).items.find((i) => i.file_id === "UPLOAD_PHOTO_AIFAIL");
  check("AI failure: upload stored without caption", !!noCap && noCap.caption === "");
  check("AI failure: honest note in confirmation",
    sentToOwner().some((c) => c.body.text && c.body.text.includes("کپشنش نوشته نشد")));

  // Caption language setting: fa produces a Persian caption; toggle flips.
  const kv6 = new MockKV(); seedKV(kv6);
  const cfg6 = JSON.parse(kv6.map.get("config")); cfg6.caption_lang = "fa";
  kv6.map.set("config", JSON.stringify(cfg6));
  const env6 = freshEnv(kv6);
  env6.AI = { run: async () => ({ response: "یه کپشن فارسی" }) };
  resetMock();
  await postUpdate(env6, photoUpd(62, OWNER, "UPLOAD_PHOTO_FA", undefined));
  const faCap = JSON.parse(kv6.map.get("media-library")).items.find((i) => i.file_id === "UPLOAD_PHOTO_FA");
  check("caption_lang=fa stores the Persian auto caption", !!faCap && faCap.caption === "یه کپشن فارسی", faCap?.caption);
  resetMock();
  await postUpdate(env6, cbUpd(63, OWNER, "s:captionlang"));
  check("caption language toggle flips fa to en",
    JSON.parse(kv6.map.get("config")).caption_lang === "en");
}

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
