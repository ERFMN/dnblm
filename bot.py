#!/usr/bin/env python3
"""
DNBLM smart Telegram bot — v2.1.

Posts to the Telegram channel @DNBLM (id -1001363434981) via @dnblm_bot
(id 9183823986). No external dependencies, Python standard library only.

Posts to the Telegram channel @DNBLM (id -1001363434981) via @dnblm_bot
(id 9183823986). No external dependencies, Python standard library only.

Modes:
    python3 bot.py post      — one scheduled-post attempt (GitHub Actions cron)
    python3 bot.py panel     — process pending Telegram panel commands once
    python3 bot.py status    — print today's status, no network calls
    python3 bot.py generate-queue --date YYYY-MM-DD
                             — build a 4-post queue for a date (2 archive + 2 similar)

Rules (Erfan, 2026-12-02):
  * 4 posts per day: 2 from the DNBLM archive + 2 NEW similar posts in the
    same style. Never present a "similar" post as an archive repost.
  * Archive (v2.2, Erfan's correction): data/archive.json holds ONLY posts
    from the export that originally carried the @DNBLM tag (801 unique
    posts, 2023-05-28 to 2026-11-30). Daily archive picks are RANDOM,
    never oldest-first and never sequential/adjacent in archive order.
  * Format ALWAYS: text, blank line, then the tag on its own line.
    Archive posts end with "@DNBLM". Similar posts (written by Murph)
    and manual panel posts end with "@DNBLM | +" so Erfan can tell how
    they were written. The tag is never on the same line as the text.
  * Random hours in 09:00-24:00 Tehran, minimum 120 minutes between posts.
  * PAUSED by default. data/config.json has enabled=false and
    start_date="2026-12-29", so the bot posts NOTHING while the existing
    30-day Telegram scheduled plan runs to 2026-12-28. Erfan says start
    (Telegram /resume, or set enabled=true) and only then does it post.
  * The bot token comes ONLY from the TELEGRAM_BOT_TOKEN environment
    variable (GitHub Secret in Actions). It is NEVER in code, files or logs.

Panel v2.1 (primary control): private chat with @dnblm_bot.
  Persian inline-keyboard menu with glass-style labelled buttons:
  main menu (queue / today's posts / manual post / send-next-now /
  pause-resume / forward / settings / stats), a separate Settings
  section (hours / forward / media / password), and per-post edit /
  skip / delete buttons in the queue. All replies are in Persian.
  Old text commands still work as fallback.
  Owner is discovered on first /start in a private chat and stored in
  data/config.json as owner_telegram_id (100135841). Only that Telegram
  ID can use the panel. Web dashboard panel/index.html is a read-only
  glassmorphism view; it is NOT the secure control surface. See
  README.md for the password rule.

  Panel layout rule (v2.1): every section uses the same clean layout —
  one Persian header, one separator line, a short numbered list, one
  action row per post, and a single «◀️ بازگشت» back button. No
  duplicated help text. Main menu: at most 2 buttons per row.

  «📅 پست‌های امروز» (m:today): shows the posts scheduled for today
  (number, source label, first 100 chars, status). If there is no
  queue for today yet, it says so and shows the next queue date's
  posts instead, labelled as the next day. Queue items carry only a
  date, so no clock times are shown or invented.

  «🚀 ارسال همین الان» (Send Now): each queued post has a send-now
  button (callback "send:<item_id>", and "send:next" for the first
  queued post). Tapping it posts THAT post to @DNBLM immediately.
  ONE TAP = EXACTLY ONE POST (Erfan 2026-12-02): "send:next" sends
  only the first queued post of the day, never all of them; after the
  send that post is marked posted and leaves the pending list, so the
  next tap sends the NEW first post. There is no send-all button or
  code path. The reply states how many posts remain queued
  («فقط پست اول ارسال شد، ۳ پست دیگر در صف ماندند»).
  Send Now is an explicit owner action, so it bypasses the start_date
  (2026-12-29) and enabled=false guards by design. Double-post guard:
  the item id is checked against the queue status and posted_ids, and
  the menu message is edited to the result, so a second tap replies
  «قبلاً ارسال شده» and posts nothing. After a manual send, the
  forward happens in the SAME run, after the usual 180s delay
  (same as the scheduled post flow), if forwarding is enabled and
  the daily cap is not reached.

Forwarding: after a channel post, the bot forwards it to DNBLMGP
(-1002115697205) after a delay, capped at 2 forwards/day. The bot IS a
member of that group (Erfan added it 2026-12-02; first forward
2026-12-02 ok). A failed forward never blocks the channel post and is
recorded in data/stats.json under "forward_failures"; a failed forward
is retried once after 30s (2026-12-02 the second forward of the day
failed once with "MESSAGE_ID_INVALID" while the identical call had
succeeded minutes earlier for the previous post, so the retry covers a
transient Telegram-side rejection). Never forward to TrustDNBLM, and
never re-forward a message without Erfan's say-so.

Stats: the Telegram Bot API does NOT expose view/reaction counts for
channel posts, so data/stats.json records what the API can provide
(message_id, link, source, date, forward status). Views/reactions must
be read from the channel itself. Do not invent view numbers.
"""
import hashlib
import json
import os
import random
import re
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
from datetime import datetime, timedelta, timezone
from pathlib import Path
from zoneinfo import ZoneInfo

ROOT = Path(__file__).resolve().parent
DATA = ROOT / "data"
TEHRAN = ZoneInfo("Asia/Tehran")
CHANNEL_ID = -1001363434981
CHANNEL_USERNAME = "DNBLM"
BOT_ID = 9183823986
TAG = "@DNBLM"
TAG_SIMILAR = "@DNBLM | +"  # footer for Murph-written posts (similar/manual)


def footer_for(source):
    """Archive posts end with @DNBLM; similar/manual posts with @DNBLM | +."""
    return TAG_SIMILAR if source in ("similar", "manual") else TAG


def load_json(path, default):
    try:
        with open(path, encoding="utf-8") as f:
            return json.load(f)
    except (FileNotFoundError, json.JSONDecodeError):
        return default


def save_json(path, obj):
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_suffix(path.suffix + ".tmp")
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(obj, f, ensure_ascii=False, indent=2)
        f.write("\n")
    tmp.replace(path)


def load_config():
    cfg = load_json(DATA / "config.json", {})
    cfg.setdefault("enabled", False)
    cfg.setdefault("start_date", "2026-12-29")
    cfg.setdefault("posts_per_day", 4)
    cfg.setdefault("archive_per_day", 2)
    cfg.setdefault("similar_per_day", 2)
    cfg.setdefault("window_start", "09:00")
    cfg.setdefault("window_end", "24:00")
    cfg.setdefault("min_gap_minutes", 120)
    cfg.setdefault("timezone", "Asia/Tehran")
    cfg.setdefault("owner_telegram_id", None)
    cfg.setdefault("panel_password_sha256", "")
    cfg.setdefault("forwarding_enabled", True)
    cfg.setdefault("forward_delay_seconds", 180)
    cfg.setdefault("forward_max_per_day", 2)
    cfg.setdefault("forward_targets", [{"chat_id": -1002115697205, "name": "DNBLMGP", "enabled": True}])
    cfg.setdefault("media_enabled", True)
    cfg.setdefault("media_every_n_posts", 5)
    cfg.setdefault("photo_days_per_week", 5)
    cfg.setdefault("photo_weekdays", [5, 6, 0, 1, 2])  # Sat, Sun, Mon, Tue, Wed
    # Music is PAUSED (Erfan 2026-12-02 «بیخیالش شو فعلا»): no music
    # config keys, no music day in the schedule. The Spotify playlist
    # «My Destiny» is recorded in README only, as a future source.
    return cfg


def load_state():
    return load_json(DATA / "state.json", {
        "today": "", "today_archive": 0, "today_similar": 0, "today_total": 0,
        "today_forwards": 0, "last_post_at": None, "total_posts": 0,
        "posted_ids": [], "update_offset": None,
    })


def now_tehran():
    return datetime.now(TEHRAN)


def format_post(text, source="archive"):
    """Text, blank line, then the tag on its own line. Always.

    Archive posts: "@DNBLM". Similar/manual posts (Murph-written):
    "@DNBLM | +". Any footer already in the text is stripped first so
    a re-posted or edited text never gets a doubled footer.
    """
    clean = re.sub(r"(?m)^\s*@DNBLM\s*(\|\s*\+)?\s*$", "", text or "").strip()
    clean = re.sub(r"\s*@DNBLM\s*(\|\s*\+)?\s*$", "", clean).strip()
    return f"{clean}\n\n{footer_for(source)}"


# ---------------------------------------------------------------- Telegram API
def api(method, payload=None, files=None):
    token = os.environ.get("TELEGRAM_BOT_TOKEN", "").strip()
    if not token:
        raise RuntimeError("TELEGRAM_BOT_TOKEN is not set")
    url = f"https://api.telegram.org/bot{token}/{method}"
    if files:
        body, content_type = encode_multipart(payload or {}, files)
        req = urllib.request.Request(url, data=body, headers={"Content-Type": content_type}, method="POST")
    else:
        data = json.dumps(payload or {}).encode("utf-8") if payload is not None else None
        headers = {"Content-Type": "application/json"} if data else {}
        req = urllib.request.Request(url, data=data, headers=headers,
                                     method="POST" if data else "GET")
    try:
        with urllib.request.urlopen(req, timeout=30) as resp:
            return json.loads(resp.read().decode("utf-8"))
    except urllib.error.HTTPError as e:
        body = e.read().decode("utf-8", "replace")
        try:
            return json.loads(body)
        except json.JSONDecodeError:
            return {"ok": False, "error_code": e.code, "description": body[:300]}


def encode_multipart(fields, files):
    boundary = "----dnblm" + str(int(time.time() * 1000))
    out = bytearray()
    for key, value in fields.items():
        out += f"--{boundary}\r\nContent-Disposition: form-data; name=\"{key}\"\r\n\r\n{value}\r\n".encode()
    for key, (filename, content, mime) in files.items():
        out += f"--{boundary}\r\nContent-Disposition: form-data; name=\"{key}\"; filename=\"{filename}\"\r\nContent-Type: {mime}\r\n\r\n".encode()
        out += content + b"\r\n"
    out += f"--{boundary}--\r\n".encode()
    return bytes(out), f"multipart/form-data; boundary={boundary}"


def send_text(chat_id, text, source="archive"):
    return api("sendMessage", {"chat_id": chat_id, "text": format_post(text, source),
                               "disable_web_page_preview": True})


def download_media_bytes(url, max_bytes=10 * 1024 * 1024):
    """Download a media file from an approved source URL (Unsplash photo
    or a royalty-free music library). Returns bytes, or raises."""
    req = urllib.request.Request(url, headers={"User-Agent": "dnblm-bot/2.1"})
    with urllib.request.urlopen(req, timeout=60) as resp:
        data = resp.read(max_bytes + 1)
    if len(data) > max_bytes:
        raise ValueError(f"media file too large: {url}")
    if not data:
        raise ValueError(f"empty download: {url}")
    return data


def send_media(item, source="similar"):
    """item: {type: photo|audio, file_id?: str, file?: repo path,
    source_url?: str, caption?: str}. Priority: file_id, then repo file,
    then download from source_url (Unsplash / royalty-free library).
    The audio branch is dormant: music is paused (Erfan 2026-12-02),
    the schedule never produces an "audio" day, so sendAudio is
    never called by do_post. Kept only as generic media plumbing.
    The caption footer follows `source` (media captions are new
    content, so the default is the "@DNBLM | +" footer)."""
    caption = format_post(item.get("caption", ""), source)
    method = "sendPhoto" if item["type"] == "photo" else "sendAudio"
    field = "photo" if item["type"] == "photo" else "audio"
    if item.get("file_id"):
        return api(method, {"chat_id": CHANNEL_ID, field: item["file_id"], "caption": caption})
    if item.get("file"):
        path = ROOT / item["file"]
        if not path.is_file():
            return {"ok": False, "description": f"media file not found: {item.get('file')}"}
        mime = "image/jpeg" if item["type"] == "photo" else "audio/mpeg"
        return api(method, {"chat_id": CHANNEL_ID, "caption": caption},
                   files={field: (path.name, path.read_bytes(), mime)})
    if item.get("source_url"):
        try:
            data = download_media_bytes(item["source_url"])
        except Exception as e:
            return {"ok": False, "description": f"media download failed: {e}"}
        mime = "image/jpeg" if item["type"] == "photo" else "audio/mpeg"
        name = "photo.jpg" if item["type"] == "photo" else "music.mp3"
        return api(method, {"chat_id": CHANNEL_ID, "caption": caption},
                   files={field: (name, data, mime)})
    return {"ok": False, "description": "media item has no file_id, file or source_url"}


def forward_to_groups(message_id, cfg, state):
    """Forward a posted channel message to the configured groups.

    Delayed, capped, best-effort. Returns a list of per-target results.
    The bot must be a member of each target group or Telegram returns 403.
    """
    if not cfg.get("forwarding_enabled"):
        return [{"target": t.get("name"), "ok": False, "reason": "forwarding disabled"} for t in cfg.get("forward_targets", [])]
    if state.get("today_forwards", 0) >= cfg.get("forward_max_per_day", 2):
        return [{"target": t.get("name"), "ok": False, "reason": "daily forward cap reached"} for t in cfg.get("forward_targets", [])]
    delay = int(cfg.get("forward_delay_seconds", 180))
    if delay > 0:
        print(f"[forward] waiting {delay}s before forwarding")
        time.sleep(delay)
    results = []
    for target in cfg.get("forward_targets", []):
        if not target.get("enabled"):
            continue
        res = api("forwardMessage", {"chat_id": target["chat_id"],
                                     "from_chat_id": CHANNEL_ID, "message_id": message_id})
        ok = bool(res.get("ok"))
        if not ok:
            # 2026-12-02: the second forward of the day failed once with
            # "MESSAGE_ID_INVALID" while the identical call had succeeded
            # minutes earlier — a transient Telegram-side rejection.
            # Retry once after 30s before giving up.
            print(f"[forward] {target.get('name')}: failed ({res.get('description', '')}), retrying once in 30s")
            time.sleep(30)
            res = api("forwardMessage", {"chat_id": target["chat_id"],
                                         "from_chat_id": CHANNEL_ID, "message_id": message_id})
            ok = bool(res.get("ok"))
        results.append({"target": target.get("name"), "chat_id": target["chat_id"],
                        "ok": ok, "description": res.get("description", ""),
                        "message_id": message_id})
        if ok:
            state["today_forwards"] = state.get("today_forwards", 0) + 1
        print(f"[forward] {target.get('name')}: ok={ok} {res.get('description', '')}")
    return results


def record_forward_results(stats, results):
    """Record failed forwards in stats so they are visible in the panel
    instead of only in the run log. Never re-forwards anything."""
    for r in results or []:
        if not r.get("ok"):
            stats.setdefault("forward_failures", []).append({
                "date": now_tehran().date().isoformat(),
                "message_id": r.get("message_id"),
                "target": r.get("target"),
                "description": r.get("description", ""),
                "note": "not re-forwarded; retry once already attempted in-run",
            })


# ---------------------------------------------------------------- picking
def unused(items, posted_ids):
    return [i for i in items if i.get("id") not in set(posted_ids)]


def pick_next(cfg, state):
    """Return (source, item_dict) for the next post, honouring the 2+2 mix.

    Manual queue items go first. Then the source with remaining quota.
    """
    queue = load_json(DATA / "queue.json", {"items": []})
    for item in queue.get("items", []):
        if item.get("status") == "queued":
            return "manual", item
    archive = load_json(DATA / "archive.json", {"posts": []}).get("posts", [])
    similar = load_json(DATA / "similar.json", {"posts": []}).get("posts", [])
    posted = set(state.get("posted_ids", []))
    arch_left = cfg["archive_per_day"] - state.get("today_archive", 0)
    sim_left = cfg["similar_per_day"] - state.get("today_similar", 0)
    candidates = []
    if arch_left > 0:
        candidates += [("archive", i) for i in unused(archive, posted)]
    if sim_left > 0:
        candidates += [("similar", i) for i in unused(similar, posted)]
    if not candidates:
        return None, None
    # Prefer the source with more quota left, then random.
    arch_c = [c for c in candidates if c[0] == "archive"]
    sim_c = [c for c in candidates if c[0] == "similar"]
    if arch_c and sim_c:
        pick_from = arch_c if arch_left >= sim_left else sim_c
        # 25% of the time take the other source so the order is not rigid.
        if random.random() < 0.25:
            pick_from = sim_c if pick_from is arch_c else arch_c
    else:
        pick_from = arch_c or sim_c
    return random.choice(pick_from)


def should_post_now(cfg, state):
    """Gate for the hourly cron. Returns (ok, reason)."""
    today = now_tehran().date().isoformat()
    if today < cfg.get("start_date", "2026-12-29"):
        return False, f"before start_date {cfg['start_date']} (30-day plan still running)"
    if not cfg.get("enabled", False):
        return False, "paused (enabled=false)"
    if state.get("today_total", 0) >= cfg.get("posts_per_day", 4):
        return False, "daily quota reached"
    now = now_tehran()
    start_h, start_m = map(int, cfg.get("window_start", "09:00").split(":"))
    end_h, end_m = map(int, cfg.get("window_end", "24:00").split(":"))
    minutes = now.hour * 60 + now.minute
    if minutes < start_h * 60 + start_m:
        return False, "before today's window"
    end_minutes = 24 * 60 if (end_h, end_m) == (24, 0) else end_h * 60 + end_m
    if minutes >= end_minutes:
        return False, "after today's window"
    last = state.get("last_post_at")
    if last:
        last_dt = datetime.fromisoformat(last)
        if (now - last_dt).total_seconds() < cfg.get("min_gap_minutes", 120) * 60:
            return False, "minimum gap not reached"
    # Spread 4 posts over the 15-hour window: post with a rising chance
    # as the day goes on, so the run is random, not fixed-hour.
    remaining_slots = cfg.get("posts_per_day", 4) - state.get("today_total", 0)
    remaining_hours = max(1, (end_minutes - minutes) / 60)
    chance = min(0.85, remaining_slots / remaining_hours * 0.9)
    if minutes >= 22 * 60 and remaining_slots > 0:
        chance = 1.0  # end-of-day catch-up: do not lose a slot
    if random.random() > chance:
        return False, f"random skip this hour (chance was {chance:.2f})"
    return True, "due"


def record_post(state, stats, source, item, message_id):
    today = now_tehran().date().isoformat()
    state["today_total"] = state.get("today_total", 0) + 1
    if source in ("archive", "manual"):
        state["today_archive"] = state.get("today_archive", 0) + 1
    else:
        state["today_similar"] = state.get("today_similar", 0) + 1
    state["last_post_at"] = now_tehran().isoformat()
    state["total_posts"] = state.get("total_posts", 0) + 1
    state.setdefault("posted_ids", []).append(item.get("id"))
    stats.setdefault("posts", []).append({
        "message_id": message_id, "date": today,
        "link": f"https://t.me/{CHANNEL_USERNAME}/{message_id}",
        "source": source, "item_id": item.get("id"),
        "text_preview": (item.get("text") or item.get("caption") or "")[:60],
        "views": None, "reactions": None,
        "note": "views/reactions are not available via the Bot API",
    })
    # Mark queue item posted.
    queue = load_json(DATA / "queue.json", {"items": []})
    changed = False
    for q in queue.get("items", []):
        if q.get("id") == item.get("id") and q.get("status") == "queued":
            q["status"] = "posted"
            q["message_id"] = message_id
            changed = True
    if changed:
        save_json(DATA / "queue.json", queue)


def _record_media_fallback(state, stats, kind):
    """A media day with no usable media file: count it, do not invent one."""
    stats.setdefault("totals", {})["media_fallbacks"] = \
        stats.get("totals", {}).get("media_fallbacks", 0) + 1
    stats["totals"]["last_media_fallback"] = {
        "date": now_tehran().date().isoformat(), "kind": kind,
        "note": "no usable media file (no file_id, no file in repo); posted text instead",
    }


def do_post():
    cfg = load_config()
    state = load_state()
    stats = load_json(DATA / "stats.json", {"posts": [], "totals": {}})
    today = now_tehran().date().isoformat()
    if state.get("today") != today:
        state.update({"today": today, "today_archive": 0, "today_similar": 0,
                      "today_total": 0, "today_forwards": 0, "today_media": None})
    ok, reason = should_post_now(cfg, state)
    print(f"[post] {today} {now_tehran().strftime('%H:%M')} Tehran: {reason}")
    if not ok:
        save_json(DATA / "state.json", state)
        return 0
    # Media slot (schedule, not every-Nth): on photo days the FIRST
    # post of the day is the media post, replacing one text post — the
    # daily total stays 4. If no usable media exists, fall back to text
    # and record the fallback once per day (never invent a file_id).
    # Music is paused (Erfan 2026-12-02): no audio day in the schedule.
    kind = media_kind_for_today(cfg) if cfg.get("media_enabled") else None
    if kind and not state.get("today_media"):
        usable = usable_media_items(kind)
        if usable:
            item = usable[0]
            caption = (item.get("caption") or "").strip()
            cap_source = "similar"  # media captions are new content
            if not caption:
                cap_source, cap_item = pick_next(cfg, state)
                # Footer follows the caption item's own source (see do_post
                # below: pick_next labels queued items "manual").
                if cap_item:
                    cap_source = cap_item.get("source", cap_source)
                caption = (cap_item or {}).get("text", "") if cap_item else ""
            send_item = dict(item)
            send_item["caption"] = caption
            res = send_media(send_item, cap_source)
            if not res.get("ok"):
                print(f"[post] media failed: {res.get('description')}, falling back to text")
                _record_media_fallback(state, stats, kind)
                state["today_media"] = f"fallback:{kind}"
            else:
                mid = res["result"]["message_id"]
                record_post(state, stats, "similar",
                            {"id": item["id"], "caption": caption}, mid)
                state["today_media"] = kind
                print(f"[post] media posted ({kind}): {mid} https://t.me/{CHANNEL_USERNAME}/{mid}")
                record_forward_results(stats, forward_to_groups(mid, cfg, state))
                save_json(DATA / "state.json", state)
                save_json(DATA / "stats.json", stats)
                return 0
        else:
            print(f"[post] media day ({kind}) but no usable media item; falling back to text")
            _record_media_fallback(state, stats, kind)
            state["today_media"] = f"fallback:{kind}"
    source, item = pick_next(cfg, state)
    if not item:
        print("[post] no unused archive/similar posts left; add more to data/archive.json or data/similar.json")
        save_json(DATA / "state.json", state)
        return 0
    # The footer follows the ITEM's own source, not pick_next's label:
    # pick_next returns queued items as "manual", but a queued archive
    # post must still end with "@DNBLM", not "@DNBLM | +".
    source = item.get("source", source)
    res = send_text(CHANNEL_ID, item.get("text", ""), source)
    if not res.get("ok"):
        print(f"[post] send failed: {res.get('description')}")
        save_json(DATA / "state.json", state)
        return 1
    mid = res["result"]["message_id"]
    record_post(state, stats, source, item, mid)
    print(f"[post] posted ({source}): {mid} https://t.me/{CHANNEL_USERNAME}/{mid}")
    record_forward_results(stats, forward_to_groups(mid, cfg, state))
    save_json(DATA / "state.json", state)
    save_json(DATA / "stats.json", stats)
    return 0


# ---------------------------------------------------------------- panel v2
# پنل فارسی با دکمه‌های شیشه‌ای (اینلاین‌کیبورد تلگرام).
# منوی اصلی با /start و /panel باز می‌شود؛ هر بخش دکمه‌های خودش را دارد و
# پیام منو همان پیام قبلی ویرایش می‌شود، پس چت همیشه یک منوی تمیز دارد.
# همه‌ی دستورهای متنی قدیمی هنوز به‌عنوان جایگزین کار می‌کنند.
# مالک فقط آیدی تلگرام ثبت‌شده در data/config.json است (۱۰۰۱۳۵۸۴۱).
# رمز پنل فقط به‌صورت هش SHA-256 ذخیره می‌شود، هرگز متن ساده‌ی آن نه در
# فایل می‌رود، نه در پیام برگشتی نمایش داده می‌شود.
PANEL_HELP = (
    "🎛️ پنل DNBLM — راهنما\n"
    "━━━━━━━━━━━━━━\n"
    "دکمه‌ها را بزنید یا دستور بفرستید:\n"
    "/panel — منوی اصلی\n"
    "/today — پست‌های امروز\n"
    "/queue — صف پست‌ها\n"
    "/pause — توقف\n"
    "/resume — شروع (از ۲۰۲۶-۱۲-۲۹)\n"
    "/add <متن> — پست دستی\n"
    "/edit <شماره> <متن جدید> — ویرایش\n"
    "/skip <شماره> — رد کردن\n"
    "/delete <شماره> — حذف\n"
    "/hours <شروع>-<پایان> — مثلا /hours 10:00-23:00\n"
    "/setpassword <رمز> — رمز پنل وب (فقط هش ذخیره می‌شود)\n"
    "/stats — آمار\n"
    "ارسال فوری: در بخش «صف» یا «پست‌های امروز»، دکمه‌ی «🚀 ارسال همین الان» پست را همان لحظه می‌فرستد.\n"
    "ارسال عکس فوری: دکمه‌ی «📷 ارسال عکس همین الان» در منوی اصلی، یک عکس را همان لحظه می‌فرستد (اگر عکس قابل استفاده‌ای باشد؛ وگرنه هیچ‌چیز نمی‌فرستد)."
)


def _kb(rows):
    """rows: list of [(label, callback_data), ...] — یک ردیف در هر لیست."""
    return {"inline_keyboard": [[{"text": label, "callback_data": data} for label, data in row] for row in rows]}


def _main_menu_text(cfg, state):
    status = "▶️ فعال" if cfg.get("enabled") else "⏸️ متوقف"
    return (
        "🎛️ پنل DNBLM\n"
        "━━━━━━━━━━━━━━\n"
        f"وضعیت: {status}  |  شروع از {cfg.get('start_date')}\n"
        f"امروز: {state.get('today_total', 0)}/{cfg.get('posts_per_day')} پست"
        f"  (آرشیو {state.get('today_archive', 0)}، مشابه {state.get('today_similar', 0)})\n"
        f"پنجره‌ی پست: {cfg.get('window_start')} تا {cfg.get('window_end')} تهران\n"
        "یک بخش را انتخاب کنید:"
    )


def _main_menu_kb(cfg):
    toggle = "⏸️ توقف ربات" if cfg.get("enabled") else "▶️ شروع ربات"
    return _kb([
        [("📋 صف پست‌ها", "m:queue"), ("📅 پست‌های امروز", "m:today")],
        [("✍️ پست دستی", "m:add"), ("🚀 ارسال بعدی همین الان", "send:next")],
        [(toggle, "m:toggle"), ("🔁 فوروارد", "m:forward")],
        [("⚙️ تنظیمات", "m:settings"), ("📊 آمار", "m:stats")],
        [("📷 ارسال عکس همین الان", "send:photo")],
    ])


SOURCE_LABEL = {"archive": "🗄️ آرشیو", "similar": "✨ مشابه +", "manual": "✍️ دستی +"}
STATUS_LABEL = {"queued": "در صف", "posted": "ارسال شده",
                "skipped": "رد شده", "deleted": "حذف شده"}


def _post_lines(items):
    """One numbered line per post: number, source, first 100 chars, status."""
    lines = []
    for i, q in enumerate(items, 1):
        kind = SOURCE_LABEL.get(q.get("source"), q.get("source"))
        status = STATUS_LABEL.get(q.get("status"), q.get("status"))
        lines.append(f"{i}. {kind} — {status}\n{(q.get('text') or '')[:100]}")
    return lines


def _today_items():
    """Return (is_today, date_label, items) for the Today view.

    Queue items carry only a date (no clock time), so no times are shown.
    If there is no queue for today, the next queue date's items are
    returned instead, labelled as the next day.
    """
    queue = load_json(DATA / "queue.json", {"items": []})
    today = now_tehran().date().isoformat()
    qdate = queue.get("date") or ""
    items = queue.get("items", [])
    if qdate == today:
        return True, today, items
    return False, (qdate or "—"), items


def _today_text():
    is_today, date_label, items = _today_items()
    if is_today:
        lines = [f"📅 پست‌های امروز — {date_label}", "━━━━━━━━━━━━━━"]
    else:
        lines = ["📅 پست‌های امروز", "━━━━━━━━━━━━━━",
                 "برای امروز صف تازه‌ای ساخته نشده است.",
                 f"پست‌های روز بعد — {date_label}:"]
    if not items:
        lines.append("صف خالی است — پست بعدی خودکار انتخاب می‌شود (۲ آرشیو + ۲ مشابه).")
    else:
        lines.extend(_post_lines(items))
    return "\n".join(lines)


def _today_kb():
    _, _, items = _today_items()
    rows = []
    for i, q in enumerate(items, 1):
        if q.get("status") == "queued":
            rows.append([(f"🚀 ارسال {i} همین الان", f"send:{q.get('id')}")])
    rows.append([("◀️ بازگشت", "m:main")])
    return _kb(rows)


# ---------------------------------------------------------------- media schedule
# برنامه‌ی عکس (عرفان، ۲۰۲۶-۱۲-۰۲): عکس ۵ روز در هفته — داخل همان ۴ پست
# روزانه، نه اضافه بر آن. یک پست عکس جای یک پست متنی آن روز را می‌گیرد.
# عددهای روز هفته پایتون است: دوشنبه ۰ … جمعه ۴، شنبه ۵، یکشنبه ۶.
#   عکس: شنبه تا چهارشنبه (۵، ۶، ۰، ۱، ۲) — پنج روز در هفته
#   پنجشنبه (۳) و جمعه (۴): فقط متن
# موزیک متوقف است (عرفان، ۲۰۲۶-۱۲-۰۲ «بیخیالش شو فعلا»): هیچ روز موزیکی
# در برنامه نیست و هیچ تنظیم موزیکی خوانده نمی‌شود. پلی‌لیست Spotify
# «My Destiny» فقط در README به‌عنوان منبع آینده ثبت شده است.
# محدودیت صادقانه: فعلا هیچ فایل عکسی قابل استفاده نیست. خروجی
# تلگرام فقط ۸۵۶ مورد را در data/media-import.json کاتالوگ کرده با مسیر
# محلی که هیچ‌وقت آپلود نشده است؛ Bot API برای رسانه به file_id واقعی یا
# فایل واقعی نیاز دارد. پس وقتی رسانه‌ی قابل استفاده نیست، ربات به متن
# برمی‌گردد و این برگشت در آمار ثبت می‌شود. file_id جعل نمی‌شود.
WEEKDAY_FA = ["دوشنبه", "سه‌شنبه", "چهارشنبه", "پنجشنبه", "جمعه", "شنبه", "یکشنبه"]


def media_kind_for_today(cfg, day=None):
    """Return "photo" or None for a given date (default: today).
    Music is paused (Erfan 2026-12-02): there is no "audio" day."""
    day = day or now_tehran().date()
    wd = day.weekday()
    if wd in cfg.get("photo_weekdays", [5, 6, 0, 1, 2]):
        return "photo"
    return None


def usable_media_items(kind=None):
    """Media entries that can actually be posted: type matches (if
    given), not already posted, and either a file_id, a real file in
    the repo, or a source_url (Unsplash photo — downloaded at post
    time; audio entries exist but are never scheduled while music is
    paused). Entries come from data/media.json AND
    data/media-library.json. The catalog in data/media-import.json
    does NOT count — it has only local paths that were never uploaded."""
    entries = []
    entries += load_json(DATA / "media.json", {"items": []}).get("items", [])
    entries += load_json(DATA / "media-library.json", {"items": []}).get("items", [])
    state = load_state()
    posted = set(state.get("posted_ids", []))
    out = []
    for m in entries:
        if kind and m.get("type") != kind:
            continue
        if m.get("id") in posted:
            continue
        # Status gate (Erfan 2026-12-02, surreal minimal style): only
        # entries whose status starts with "usable" can ever be picked.
        # Archived / paused / candidate entries are never picked, even
        # if they still carry a source_url or file.
        if not str(m.get("status") or "").startswith("usable"):
            continue
        if m.get("file_id"):
            out.append(m)
        elif m.get("file") and (ROOT / m["file"]).is_file():
            out.append(m)
        elif m.get("source_url"):
            out.append(m)
    return out


def media_counts():
    photos = usable_media_items("photo")
    audios = usable_media_items("audio")
    return len(photos), len(audios)


def _media_text(cfg):
    kind = media_kind_for_today(cfg)
    today_kind = "📷 عکس" if kind == "photo" else "📝 فقط متن"
    photos, _audios = media_counts()
    fwd = "✅ روشن" if cfg.get("media_enabled") else "❌ خاموش"
    return (
        "📷 عکس\n"
        "━━━━━━━━━━━━━━\n"
        f"وضعیت: {fwd}\n"
        f"برنامه: عکس {cfg.get('photo_days_per_week', 5)} روز در هفته (شنبه تا چهارشنبه) — پنجشنبه و جمعه فقط متن\n"
        f"امروز: {today_kind}\n"
        f"عکس قابل استفاده: {photos} (فعلا ۰ — فایل واقعی لازم است)\n"
        "🎵 موزیک: فعلاً متوقف است — پلی‌لیست Spotify «My Destiny» برای بعداً در README ثبت شده است.\n"
        "وقتی عکس قابل استفاده نیست، ربات به‌جای آن متن می‌فرستد."
    )


def _media_kb(cfg):
    toggle = "📷 خاموش کردن" if cfg.get("media_enabled") else "📷 روشن کردن"
    return _kb([
        [(toggle, "s:media")],
        [("◀️ بازگشت", "m:settings")],
    ])


def _queue_items():
    queue = load_json(DATA / "queue.json", {"items": []})
    return [q for q in queue.get("items", []) if q.get("status") == "queued"]


def _queue_text():
    items = _queue_items()
    lines = ["📋 صف پست‌ها", "━━━━━━━━━━━━━━"]
    if not items:
        lines.append("صف خالی است — پست بعدی خودکار انتخاب می‌شود")
        lines.append("(۲ آرشیو + ۲ مشابه).")
        return "\n".join(lines)
    lines.extend(_post_lines(items[:5]))
    return "\n".join(lines)


def _post_action_rows(items):
    """One action row per queued post: Send Now on its own row, then
    edit / skip / delete together on the next row. Max 3 buttons a row."""
    rows = []
    for i, q in enumerate(items[:5], 1):
        rows.append([(f"🚀 ارسال {i} همین الان", f"send:{q.get('id')}")])
        rows.append([(f"✏️ ویرایش {i}", f"q:edit:{i}"),
                     (f"⏭ رد {i}", f"q:skip:{i}"),
                     (f"🗑 حذف {i}", f"q:del:{i}")])
    return rows


def _queue_kb():
    rows = _post_action_rows(_queue_items())
    rows.append([("✍️ پست دستی", "m:add"), ("◀️ بازگشت", "m:main")])
    return _kb(rows)


def _settings_text(cfg):
    pw = "✅ تنظیم شده" if cfg.get("panel_password_sha256") else "❌ تنظیم نشده"
    fwd = "✅ روشن" if cfg.get("forwarding_enabled") else "❌ خاموش"
    media = "✅ روشن" if cfg.get("media_enabled") else "❌ خاموش"
    return (
        "⚙️ تنظیمات\n"
        "━━━━━━━━━━━━━━\n"
        f"🕘 پنجره‌ی پست: {cfg.get('window_start')} تا {cfg.get('window_end')} تهران\n"
        f"🔁 فوروارد به گروه‌ها: {fwd} (تاخیر {cfg.get('forward_delay_seconds')} ثانیه، سقف {cfg.get('forward_max_per_day')} در روز)\n"
        f"📷 عکس: {media} (عکس {cfg.get('photo_days_per_week', 5)} روز در هفته؛ 🎵 موزیک فعلاً متوقف است)\n"
        f"🔑 رمز پنل: {pw}\n"
        "یک مورد را انتخاب کنید:"
    )


def _settings_kb(cfg):
    return _kb([
        [("🕘 ساعت‌ها", "s:hours"), ("🔁 فوروارد", "s:forward")],
        [("📷 عکس", "m:media"), ("🔑 رمز پنل", "s:password")],
        [("◀️ بازگشت", "m:main")],
    ])


def _forward_text(cfg, state):
    fwd = "✅ روشن" if cfg.get("forwarding_enabled") else "❌ خاموش"
    targets = ", ".join(t.get("name", "") for t in cfg.get("forward_targets", []) if t.get("enabled"))
    return (
        "🔁 فوروارد هوشمند\n"
        "━━━━━━━━━━━━━━\n"
        f"وضعیت: {fwd}\n"
        f"گروه‌ها: {targets or '—'}\n"
        f"تاخیر بعد از هر پست: {cfg.get('forward_delay_seconds')} ثانیه\n"
        f"سقف روزانه: {cfg.get('forward_max_per_day')} فوروارد\n"
        f"فوروارد امروز: {state.get('today_forwards', 0)}\n"
        "اگر ربات عضو گروه نباشد، فوروارد ناموفق می‌شود ولی پست کانال سر جایش می‌ماند."
    )


def _stats_text(cfg, state):
    stats = load_json(DATA / "stats.json", {"posts": []})
    fails = stats.get("forward_failures", [])
    fail_line = ""
    if fails:
        last = fails[-1]
        fail_line = (f"\n⚠️ فوروارد ناموفق: {len(fails)} مورد — آخرین مورد پیام "
                     f"{last.get('message_id')} به {last.get('target')} "
                     f"({last.get('description', '')})؛ دوباره فوروارد نمی‌شود.")
    return (
        "📊 آمار\n"
        "━━━━━━━━━━━━━━\n"
        f"کل پست‌ها: {state.get('total_posts', 0)}\n"
        f"امروز: {state.get('today_total', 0)}/{cfg.get('posts_per_day')}"
        f"  (آرشیو {state.get('today_archive', 0)}، مشابه {state.get('today_similar', 0)})\n"
        f"فوروارد امروز: {state.get('today_forwards', 0)}"
        f"{fail_line}\n"
        "بازدید و واکنش از طریق Bot API در دسترس نیست؛ برای آن‌ها پست را در خود کانال ببینید."
    )


def panel_reply(chat_id, text, reply_markup=None):
    payload = {"chat_id": chat_id, "text": text, "disable_web_page_preview": True}
    if reply_markup:
        payload["reply_markup"] = reply_markup
    return api("sendMessage", payload)


def panel_edit(chat_id, message_id, text, reply_markup=None):
    payload = {"chat_id": chat_id, "message_id": message_id, "text": text,
               "disable_web_page_preview": True}
    if reply_markup:
        payload["reply_markup"] = reply_markup
    res = api("editMessageText", payload)
    if not res.get("ok"):
        # اگر پیام قابل ویرایش نبود (مثلا همان متن)، پیام تازه بفرست.
        return panel_reply(chat_id, text, reply_markup)
    return res


def panel_answer(callback_id, text=None):
    payload = {"callback_query_id": callback_id}
    if text:
        payload["text"] = text
    return api("answerCallbackQuery", payload)


def _set_pending(state, user_id, action):
    state["panel_pending"] = {"user": user_id, "action": action}
    save_json(DATA / "state.json", state)


def _clear_pending(state):
    if state.get("panel_pending"):
        state.pop("panel_pending", None)
        save_json(DATA / "state.json", state)


def _show_section(chat_id, message_id, section, cfg, state):
    """نمایش یک بخش با ویرایش همان پیام منو."""
    if section == "main":
        return panel_edit(chat_id, message_id, _main_menu_text(cfg, state), _main_menu_kb(cfg))
    if section == "queue":
        return panel_edit(chat_id, message_id, _queue_text(), _queue_kb())
    if section == "today":
        return panel_edit(chat_id, message_id, _today_text(), _today_kb())
    if section == "media":
        return panel_edit(chat_id, message_id, _media_text(cfg), _media_kb(cfg))
    if section == "settings":
        return panel_edit(chat_id, message_id, _settings_text(cfg), _settings_kb(cfg))
    if section == "forward":
        return panel_edit(chat_id, message_id, _forward_text(cfg, state),
                          _kb([[(("🔁 خاموش کردن" if cfg.get("forwarding_enabled") else "🔁 روشن کردن"), "s:forward")],
                               [("◀️ بازگشت", "m:main")]]))
    if section == "stats":
        return panel_edit(chat_id, message_id, _stats_text(cfg, state),
                          _kb([[("◀️ بازگشت", "m:main")]]))
    return panel_edit(chat_id, message_id, _main_menu_text(cfg, state), _main_menu_kb(cfg))


def _fa_num(n):
    """Western digits -> Persian digits (۱۲۳), for panel replies."""
    return str(n).translate(str.maketrans("0123456789", "۰۱۲۳۴۵۶۷۸۹"))


def _send_now(item_id, cfg, state, chat_id, message_id):
    """Post one queued item to @DNBLM RIGHT NOW, on the owner's tap.

    ONE TAP = EXACTLY ONE POST (Erfan 2026-12-02): "send:next" sends
    only the FIRST queued post of the day, and "send:<item_id>" sends
    only that one post. There is NO button or code path that sends all
    queued posts at once. After the send, the post is marked posted and
    leaves the pending list, so the next tap sends the NEW first post.
    The reply states how many posts remain queued.
    Explicit owner action: bypasses the start_date and enabled guards
    by design. Double-post guard: the item id is checked against the
    queue status and posted_ids, and the menu message is edited to the
    result, so a second tap finds the item already posted and sends
    nothing. Forwarding happens in the SAME run, after the usual
    delay, if forwarding is enabled and the daily cap is not reached.
    Returns True (nothing about config changes here).
    """
    queue = load_json(DATA / "queue.json", {"items": []})
    item = next((q for q in queue.get("items", []) if q.get("id") == item_id), None)
    if item is None:
        panel_edit(chat_id, message_id, "❌ آن پست پیدا نشد.",
                   _kb([[("◀️ بازگشت", "m:main")]]))
        return False
    if item.get("status") != "queued" or item.get("id") in set(state.get("posted_ids", [])):
        panel_edit(chat_id, message_id,
                   "⚠️ قبلاً ارسال شده است.\n━━━━━━━━━━━━━━\nاین پست قبلا به کانال رفته و دوباره فرستاده نمی‌شود.",
                   _kb([[("📅 پست‌های امروز", "m:today"), ("◀️ بازگشت", "m:main")]]))
        return False
    today = now_tehran().date().isoformat()
    if state.get("today") != today:
        state.update({"today": today, "today_archive": 0, "today_similar": 0,
                      "today_total": 0, "today_forwards": 0})
    # Was this the first queued post? (decides the reply wording).
    queued_before = [q for q in queue.get("items", []) if q.get("status") == "queued"]
    was_first = bool(queued_before) and queued_before[0].get("id") == item_id
    source = item.get("source", "archive")
    res = send_text(CHANNEL_ID, item.get("text", ""), source)
    if not res.get("ok"):
        panel_edit(chat_id, message_id,
                   f"❌ ارسال ناموفق شد: {res.get('description', '')}\nدوباره امتحان کنید.",
                   _kb([[("◀️ بازگشت", "m:main")]]))
        save_json(DATA / "state.json", state)
        return False
    mid = res["result"]["message_id"]
    stats = load_json(DATA / "stats.json", {"posts": [], "totals": {}})
    record_post(state, stats, source, item, mid)
    save_json(DATA / "state.json", state)
    save_json(DATA / "stats.json", stats)
    # Forward in the SAME run, after the usual delay (see README).
    record_forward_results(stats, forward_to_groups(mid, cfg, state))
    save_json(DATA / "state.json", state)
    save_json(DATA / "stats.json", stats)
    link = f"https://t.me/{CHANNEL_USERNAME}/{mid}"
    # One-post-only rule: say how many posts remain queued.
    remaining = [q for q in load_json(DATA / "queue.json", {"items": []}).get("items", [])
                 if q.get("status") == "queued"]
    n = len(remaining)
    if n == 0:
        left_line = "صف خالی شد — پست دیگری در صف نمانده است."
    elif n == 1:
        left_line = ("فقط پست اول ارسال شد، ۱ پست دیگر در صف ماند." if was_first
                     else "فقط همین یک پست ارسال شد، ۱ پست دیگر در صف ماند.")
    else:
        left_line = (f"فقط پست اول ارسال شد، {_fa_num(n)} پست دیگر در صف ماندند." if was_first
                     else f"فقط همین یک پست ارسال شد، {_fa_num(n)} پست دیگر در صف ماندند.")
    panel_edit(chat_id, message_id,
               "✅ ارسال شد\n━━━━━━━━━━━━━━\n"
               f"{(item.get('text') or '')[:120]}\n\n{left_line}\n\n🔗 {link}",
               _kb([[("📅 پست‌های امروز", "m:today"), ("◀️ بازگشت", "m:main")]]))
    return False


def _send_photo_now(cfg, state, chat_id, message_id):
    """Post ONE photo to @DNBLM RIGHT NOW, on the owner's tap.

    Explicit owner action (Erfan 2026-12-02): bypasses the start_date
    and enabled guards by design, like text Send Now. ONE TAP = EXACTLY
    ONE PHOTO. Double-post guard: at most one photo per day — if a photo
    already went today (scheduled or manual, state["today_media"] ==
    "photo"), the tap sends nothing. A picked photo's id is recorded in
    posted_ids, so the same photo is never picked again.
    If NO usable photo exists (current state: 5 Unsplash candidates with
    no verified download link), the button replies in Persian that no
    usable photo is available and posts NOTHING — no text post pretending
    to be a photo, no invented URL. Caption footer follows the caption's
    own source (new content: "@DNBLM | +"). Forwarding happens in the
    SAME run, after the usual delay, like text Send Now.
    """
    today = now_tehran().date().isoformat()
    if state.get("today") != today:
        state.update({"today": today, "today_archive": 0, "today_similar": 0,
                      "today_total": 0, "today_forwards": 0, "today_media": None})
    save_json(DATA / "state.json", state)
    if state.get("today_media") == "photo":
        panel_edit(chat_id, message_id,
                   "⚠️ امروز یک عکس فرستاده شده است.\n━━━━━━━━━━━━━━\n"
                   "هر روز فقط یک عکس با «ارسال عکس همین الان» می‌رود.\nفردا دوباره می‌توانید بفرستید.",
                   _kb([[("◀️ بازگشت", "m:main")]]))
        return False
    usable = usable_media_items("photo")
    if not usable:
        panel_edit(chat_id, message_id,
                   "📷 عکسی برای ارسال نیست\n━━━━━━━━━━━━━━\n"
                   "هنوز هیچ عکس قابل استفاده‌ای نداریم — ۵ عکس کاندید Unsplash هست "
                   "ولی لینک دانلود تاییدشده ندارن.\n"
                   "برای اینکه عکس بفرستم، باید لینک دانلود تاییدشده یا خود فایل عکس "
                   "به کتابخانه اضافه بشه.\n"
                   "متن به‌جای عکس فرستاده نمی‌شود.",
                   _kb([[("◀️ بازگشت", "m:main")]]))
        return False
    item = random.choice(usable)
    caption = (item.get("caption") or "").strip()
    cap_source = "similar"  # media captions are new content
    if not caption:
        cap_source, cap_item = pick_next(cfg, state)
        if cap_item:
            cap_source = cap_item.get("source", cap_source)
        caption = (cap_item or {}).get("text", "") if cap_item else ""
    send_item = dict(item)
    send_item["caption"] = caption
    res = send_media(send_item, cap_source)
    if not res.get("ok"):
        panel_edit(chat_id, message_id,
                   f"❌ ارسال عکس ناموفق شد: {res.get('description', '')}\nدوباره امتحان کنید.",
                   _kb([[("◀️ بازگشت", "m:main")]]))
        return False
    mid = res["result"]["message_id"]
    stats = load_json(DATA / "stats.json", {"posts": [], "totals": {}})
    record_post(state, stats, "similar",
                {"id": item["id"], "caption": caption}, mid)
    state["today_media"] = "photo"
    save_json(DATA / "state.json", state)
    save_json(DATA / "stats.json", stats)
    record_forward_results(stats, forward_to_groups(mid, cfg, state))
    save_json(DATA / "state.json", state)
    save_json(DATA / "stats.json", stats)
    link = f"https://t.me/{CHANNEL_USERNAME}/{mid}"
    remaining = len(usable_media_items("photo"))
    panel_edit(chat_id, message_id,
               "✅ عکس ارسال شد\n━━━━━━━━━━━━━━\n"
               f"{(caption or '')[:120]}\n\n{remaining} عکس قابل استفاده مانده است.\n\n🔗 {link}",
               _kb([[("📅 پست‌های امروز", "m:today"), ("◀️ بازگشت", "m:main")]]))
    return False


def _handle_callback(upd, cfg, state):
    """یک callback_query را پردازش می‌کند. True برمی‌گرداند اگر config عوض شد."""
    cb = upd.get("callback_query") or {}
    data = cb.get("data", "")
    chat = (cb.get("message") or {}).get("chat", {})
    chat_id = chat.get("id")
    message_id = (cb.get("message") or {}).get("message_id")
    sender_id = (cb.get("from") or {}).get("id")
    if not chat_id or chat.get("type") != "private":
        panel_answer(cb.get("id"), "فقط در چت خصوصی با ربات.")
        return False
    if cfg.get("owner_telegram_id") is not None and sender_id != cfg.get("owner_telegram_id"):
        panel_answer(cb.get("id"), "این پنل فقط برای مالک کانال است.")
        return False
    panel_answer(cb.get("id"))
    changed = False
    if data == "m:main":
        _show_section(chat_id, message_id, "main", cfg, state)
    elif data == "m:queue":
        _show_section(chat_id, message_id, "queue", cfg, state)
    elif data == "m:today":
        _show_section(chat_id, message_id, "today", cfg, state)
    elif data == "m:media":
        _show_section(chat_id, message_id, "media", cfg, state)
    elif data == "send:next":
        items = _queue_items()
        if items:
            _send_now(items[0].get("id"), cfg, state, chat_id, message_id)
        else:
            panel_edit(chat_id, message_id, "📋 صف خالی است — پستی برای ارسال فوری نیست.",
                       _kb([[("◀️ بازگشت", "m:main")]]))
    elif data == "send:photo":
        _send_photo_now(cfg, state, chat_id, message_id)
    elif data.startswith("send:"):
        _send_now(data.split(":", 1)[1], cfg, state, chat_id, message_id)
    elif data == "m:settings":
        _show_section(chat_id, message_id, "settings", cfg, state)
    elif data == "m:stats":
        _show_section(chat_id, message_id, "stats", cfg, state)
    elif data == "m:forward":
        _show_section(chat_id, message_id, "forward", cfg, state)
    elif data == "m:toggle":
        cfg["enabled"] = not cfg.get("enabled", False)
        save_json(DATA / "config.json", cfg)
        changed = True
        _show_section(chat_id, message_id, "main", cfg, state)
    elif data == "m:add":
        _set_pending(state, sender_id, "add")
        panel_edit(chat_id, message_id,
                   "✍️ پست دستی\n━━━━━━━━━━━━━━\nمتن پست را در یک پیام بفرستید.\n"
                   "پست به ابتدای صف می‌رود و با تگ @DNBLM | + منتشر می‌شود.",
                   _kb([[("❌ لغو", "m:main")]]))
    elif data == "s:hours":
        _set_pending(state, sender_id, "hours")
        panel_edit(chat_id, message_id,
                   "🕘 ساعت‌ها\n━━━━━━━━━━━━━━\nساعت شروع و پایان را به این شکل بفرستید:\n10:00-23:00",
                   _kb([[("❌ لغو", "m:settings")]]))
    elif data == "s:password":
        _set_pending(state, sender_id, "password")
        panel_edit(chat_id, message_id,
                   "🔑 رمز پنل\n━━━━━━━━━━━━━━\nرمز جدید را در یک پیام بفرستید.\n"
                   "رمز فقط به‌صورت هش ذخیره می‌شود و در هیچ پیامی نمایش داده نمی‌شود.",
                   _kb([[("❌ لغو", "m:settings")]]))
    elif data == "s:forward":
        cfg["forwarding_enabled"] = not cfg.get("forwarding_enabled", True)
        save_json(DATA / "config.json", cfg)
        changed = True
        _show_section(chat_id, message_id, "forward", cfg, state)
    elif data == "s:media":
        cfg["media_enabled"] = not cfg.get("media_enabled", True)
        save_json(DATA / "config.json", cfg)
        changed = True
        _show_section(chat_id, message_id, "media", cfg, state)
    elif data.startswith("q:skip:") or data.startswith("q:del:"):
        n = int(data.rsplit(":", 1)[1])
        items = _queue_items()
        if 1 <= n <= len(items):
            target = items[n - 1]
            queue = load_json(DATA / "queue.json", {"items": []})
            for q in queue.get("items", []):
                if q.get("id") == target.get("id"):
                    q["status"] = "skipped" if data.startswith("q:skip:") else "deleted"
            save_json(DATA / "queue.json", queue)
        _show_section(chat_id, message_id, "queue", cfg, state)
    elif data.startswith("q:edit:"):
        n = int(data.rsplit(":", 1)[1])
        _set_pending(state, sender_id, f"edit:{n}")
        panel_edit(chat_id, message_id,
                   f"✏️ ویرایش پست {n}\n━━━━━━━━━━━━━━\nمتن جدید را در یک پیام بفرستید.",
                   _kb([[("❌ لغو", "m:queue")]]))
    else:
        _show_section(chat_id, message_id, "main", cfg, state)
    return changed


def _handle_pending_text(chat_id, sender_id, text, cfg, state):
    """متن ساده‌ای که بعد از یک دکمه (پست دستی / ساعت / رمز / ویرایش) می‌رسد."""
    pending = state.get("panel_pending") or {}
    if pending.get("user") != sender_id:
        return False
    action = pending.get("action", "")
    _clear_pending(state)
    if action == "add":
        queue = load_json(DATA / "queue.json", {"items": []})
        queue.setdefault("items", []).append(
            {"id": f"manual-{int(time.time())}", "source": "manual", "text": text, "status": "queued"})
        save_json(DATA / "queue.json", queue)
        panel_reply(chat_id, "✅ پست دستی به صف اضافه شد و اول منتشر می‌شود.",
                    _kb([[("📋 دیدن صف", "m:queue"), ("◀️ منو", "m:main")]]))
        return True
    if action == "hours":
        if re.match(r"^\d{1,2}:\d{2}-\d{1,2}:\d{2}$", text):
            start, end = text.split("-")
            cfg["window_start"], cfg["window_end"] = start, end
            save_json(DATA / "config.json", cfg)
            panel_reply(chat_id, f"✅ پنجره‌ی پست {start} تا {end} تهران تنظیم شد.",
                        _kb([[("◀️ منو", "m:main")]]))
        else:
            panel_reply(chat_id, "❌ شکل ساعت درست نیست. مثال: 10:00-23:00",
                        _kb([[("◀️ منو", "m:main")]]))
        return True
    if action == "password":
        cfg["panel_password_sha256"] = hashlib.sha256(text.encode()).hexdigest()
        save_json(DATA / "config.json", cfg)
        panel_reply(chat_id, "✅ رمز پنل تنظیم شد. (فقط هش آن ذخیره شد، نه خود رمز.)",
                    _kb([[("◀️ منو", "m:main")]]))
        return True
    if action.startswith("edit:"):
        n = int(action.split(":", 1)[1])
        items = _queue_items()
        if 1 <= n <= len(items):
            target = items[n - 1]
            queue = load_json(DATA / "queue.json", {"items": []})
            for q in queue.get("items", []):
                if q.get("id") == target.get("id"):
                    q["text"] = text
            save_json(DATA / "queue.json", queue)
            panel_reply(chat_id, f"✅ پست {n} ویرایش شد.", _kb([[("📋 دیدن صف", "m:queue"), ("◀️ منو", "m:main")]]))
        else:
            panel_reply(chat_id, "❌ آن پست در صف نیست.", _kb([[("◀️ منو", "m:main")]]))
        return True
    return False


def _handle_command(chat_id, sender_id, text, cfg, state):
    """دستورهای متنی قدیمی — همه هنوز کار می‌کنند، ولی جواب‌ها فارسی‌اند."""
    parts = text.split(None, 1)
    cmd = parts[0].split("@")[0].lower()
    arg = parts[1].strip() if len(parts) > 1 else ""
    queue = load_json(DATA / "queue.json", {"items": []})
    back = _kb([[("◀️ بازگشت به منو", "m:main")]])
    if cmd in ("/start", "/panel"):
        panel_reply(chat_id, _main_menu_text(cfg, state), _main_menu_kb(cfg))
    elif cmd == "/help":
        panel_reply(chat_id, PANEL_HELP, _kb([[("◀️ منو", "m:main")]]))
    elif cmd == "/queue":
        panel_reply(chat_id, _queue_text(), _queue_kb())
    elif cmd == "/today":
        panel_reply(chat_id, _today_text(), _today_kb())
    elif cmd == "/pause":
        cfg["enabled"] = False
        save_json(DATA / "config.json", cfg)
        panel_reply(chat_id, "⏸️ ربات متوقف شد. تا /resume هیچ پستی نمی‌رود.", back)
        return True
    elif cmd == "/resume":
        cfg["enabled"] = True
        save_json(DATA / "config.json", cfg)
        panel_reply(chat_id, f"▶️ ربات شروع شد. پست‌ها از {cfg.get('start_date')} در پنجره‌ی {cfg.get('window_start')} تا {cfg.get('window_end')} می‌روند.", back)
        return True
    elif cmd == "/add" and arg:
        queue.setdefault("items", []).append(
            {"id": f"manual-{int(time.time())}", "source": "manual", "text": arg, "status": "queued"})
        save_json(DATA / "queue.json", queue)
        panel_reply(chat_id, "✅ پست دستی به صف اضافه شد.", back)
    elif cmd in ("/skip", "/delete") and arg.isdigit():
        items = _queue_items()
        n = int(arg)
        if 1 <= n <= len(items):
            target = items[n - 1]
            for q in queue.get("items", []):
                if q.get("id") == target.get("id"):
                    q["status"] = "skipped" if cmd == "/skip" else "deleted"
            save_json(DATA / "queue.json", queue)
            panel_reply(chat_id, f"✅ پست {n} {'رد شد' if cmd == '/skip' else 'حذف شد'}.", back)
        else:
            panel_reply(chat_id, "❌ پستی با آن شماره در صف نیست. /queue را ببینید.", back)
    elif cmd == "/edit" and arg:
        m = re.match(r"(\d+)\s+(.+)", arg, re.S)
        items = _queue_items()
        if m and 1 <= int(m.group(1)) <= len(items):
            target = items[int(m.group(1)) - 1]
            for q in queue.get("items", []):
                if q.get("id") == target.get("id"):
                    q["text"] = m.group(2).strip()
            save_json(DATA / "queue.json", queue)
            panel_reply(chat_id, f"✅ پست {m.group(1)} ویرایش شد.", back)
        else:
            panel_reply(chat_id, "❌ شکل دستور: /edit <شماره> <متن جدید>", back)
    elif cmd == "/hours" and re.match(r"^\d{1,2}:\d{2}-\d{1,2}:\d{2}$", arg):
        start, end = arg.split("-")
        cfg["window_start"], cfg["window_end"] = start, end
        save_json(DATA / "config.json", cfg)
        panel_reply(chat_id, f"✅ پنجره‌ی پست {start} تا {end} تهران تنظیم شد.", back)
        return True
    elif cmd == "/setpassword" and arg:
        cfg["panel_password_sha256"] = hashlib.sha256(arg.encode()).hexdigest()
        save_json(DATA / "config.json", cfg)
        panel_reply(chat_id, "✅ رمز پنل تنظیم شد. (فقط هش آن ذخیره شد، نه خود رمز.)", back)
        return True
    elif cmd == "/stats":
        panel_reply(chat_id, _stats_text(cfg, state), back)
    else:
        panel_reply(chat_id, "❓ دستور ناشناخته یا ناقص است.\n" + PANEL_HELP,
                    _kb([[("◀️ منو", "m:main")]]))
    return False


def do_panel():
    cfg = load_config()
    state = load_state()
    try:
        updates = api("getUpdates", {"offset": state.get("update_offset"), "timeout": 5})
    except RuntimeError as e:
        print(f"[panel] {e}")
        return 1
    if not updates.get("ok"):
        print(f"[panel] getUpdates failed: {updates.get('description')}")
        return 1
    changed = False
    for upd in updates.get("result", []):
        state["update_offset"] = upd["update_id"] + 1
        # ۱) دکمه‌های اینلاین (callback_query)
        if upd.get("callback_query"):
            if _handle_callback(upd, cfg, state):
                changed = True
            continue
        msg = upd.get("message") or {}
        chat = msg.get("chat", {})
        if chat.get("type") != "private":
            continue  # پنل فقط در چت خصوصی، هرگز در گروه یا کانال
        sender = msg.get("from", {})
        sender_id = sender.get("id")
        text = (msg.get("text") or "").strip()
        if not text:
            continue
        # مالکیت: اولین /start در چت خصوصی مالک را ثبت می‌کند.
        if cfg.get("owner_telegram_id") is None:
            if text.split(None, 1)[0].split("@")[0].lower() == "/start":
                cfg["owner_telegram_id"] = sender_id
                save_json(DATA / "config.json", cfg)
                changed = True
                panel_reply(chat["id"], "🎉 شما مالک پنل DNBLM شدید.\n\n" + _main_menu_text(cfg, state),
                            _main_menu_kb(cfg))
                continue
            panel_reply(chat["id"], "اول /start را بفرستید تا پنل برای شما ثبت شود.")
            continue
        if sender_id != cfg.get("owner_telegram_id"):
            panel_reply(chat["id"], "🔒 این پنل فقط برای مالک کانال است.")
            continue
        # ۲) متن ساده بعد از یک دکمه (پست دستی / ساعت / رمز / ویرایش)
        if not text.startswith("/"):
            _handle_pending_text(chat["id"], sender_id, text, cfg, state)
            continue
        # ۳) دستورهای متنی
        if _handle_command(chat["id"], sender_id, text, cfg, state):
            changed = True
    save_json(DATA / "state.json", state)
    if changed:
        save_json(DATA / "config.json", cfg)
    return 0



def do_status():
    cfg = load_config()
    state = load_state()
    stats = load_json(DATA / "stats.json", {"posts": []})
    print(json.dumps({
        "enabled": cfg.get("enabled"), "start_date": cfg.get("start_date"),
        "today": state.get("today"), "today_total": state.get("today_total", 0),
        "today_archive": state.get("today_archive", 0), "today_similar": state.get("today_similar", 0),
        "total_posts": state.get("total_posts", 0),
        "owner_telegram_id": cfg.get("owner_telegram_id"),
        "queue": len([q for q in load_json(DATA / "queue.json", {"items": []}).get("items", []) if q.get("status") == "queued"]),
        "stats_posts": len(stats.get("posts", [])),
        "channel": CHANNEL_USERNAME, "bot_id": BOT_ID,
    }, ensure_ascii=False, indent=2))
    return 0


def _random_picks(items, posted_ids, n):
    """Random picks, never adjacent in the original list order.

    Resamples until the picked items are not neighbours in `items`
    (so a day's queue is never two consecutive archive posts).
    With hundreds of items and n=2 this succeeds on the first try
    in practice; the loop is only a guard.
    """
    pool = unused(items, posted_ids)
    if len(pool) <= n:
        return pool
    idx_by_id = {it.get("id"): i for i, it in enumerate(items)}
    for _ in range(100):
        picks = random.sample(pool, n)
        idx = sorted(idx_by_id.get(p.get("id"), -1) for p in picks)
        if all(b - a > 1 for a, b in zip(idx, idx[1:])):
            return picks
    return picks


def do_generate_queue(date_str):
    cfg = load_config()
    state = load_state()
    archive = load_json(DATA / "archive.json", {"posts": []}).get("posts", [])
    similar = load_json(DATA / "similar.json", {"posts": []}).get("posts", [])
    posted = set(state.get("posted_ids", []))
    # v2.2 (Erfan 2026-12-02): RANDOM picks, never oldest-first and
    # never two adjacent posts from the archive in one day.
    arch = _random_picks(archive, posted, cfg["archive_per_day"])
    sim = _random_picks(similar, posted, cfg["similar_per_day"])
    queue = {"date": date_str, "items": []}
    for i, p in enumerate(arch + sim):
        queue["items"].append({"id": p["id"], "source": p.get("source", "archive"),
                               "text": p["text"], "status": "queued", "scheduled_date": date_str})
    save_json(DATA / "queue.json", queue)
    print(f"Queue for {date_str}: {len(queue['items'])} posts "
          f"({len(arch)} archive, {len(sim)} similar)")
    return 0


if __name__ == "__main__":
    mode = sys.argv[1] if len(sys.argv) > 1 else "status"
    if mode == "post":
        sys.exit(do_post())
    if mode == "panel":
        sys.exit(do_panel())
    if mode == "status":
        sys.exit(do_status())
    if mode == "generate-queue":
        date = sys.argv[sys.argv.index("--date") + 1] if "--date" in sys.argv else now_tehran().date().isoformat()
        sys.exit(do_generate_queue(date))
    print(__doc__)
    sys.exit(2)
