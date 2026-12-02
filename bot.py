#!/usr/bin/env python3
"""
DNBLM smart Telegram bot — v1.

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
  * Format ALWAYS: text, blank line, then @DNBLM on its own line.
  * Random hours in 09:00-24:00 Tehran, minimum 120 minutes between posts.
  * PAUSED by default. data/config.json has enabled=false and
    start_date="2026-12-29", so the bot posts NOTHING while the existing
    30-day Telegram scheduled plan runs to 2026-12-28. Erfan says start
    (Telegram /resume, or set enabled=true) and only then does it post.
  * The bot token comes ONLY from the TELEGRAM_BOT_TOKEN environment
    variable (GitHub Secret in Actions). It is NEVER in code, files or logs.

Panel (primary control): private chat with @dnblm_bot.
  Owner is discovered on first /start in a private chat and stored in
  data/config.json as owner_telegram_id. Only that Telegram ID can use
  panel commands. There is NO hardcoded owner ID in v1.
  Web dashboard panel/index.html is a read-only view; it is NOT the
  secure control surface. See README.md for the password rule.

Forwarding: after a channel post, the bot forwards it to DNBLMGP
(-1002115697205) after a delay, capped at 2 forwards/day. The bot is
currently NOT a member of that group (status "left", checked 2026-12-02),
so forwarding fails until Erfan adds @dnblm_bot to the group. A failed
forward never blocks the channel post. Never forward to TrustDNBLM.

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
    return cfg


def load_state():
    return load_json(DATA / "state.json", {
        "today": "", "today_archive": 0, "today_similar": 0, "today_total": 0,
        "today_forwards": 0, "last_post_at": None, "total_posts": 0,
        "posted_ids": [], "update_offset": None,
    })


def now_tehran():
    return datetime.now(TEHRAN)


def format_post(text):
    """Text, blank line, then @DNBLM on its own line. Always."""
    clean = re.sub(r"(?m)^\s*@DNBLM\s*$", "", text or "").strip()
    clean = re.sub(r"\s*@DNBLM\s*$", "", clean).strip()
    return f"{clean}\n\n{TAG}"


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


def send_text(chat_id, text):
    return api("sendMessage", {"chat_id": chat_id, "text": format_post(text),
                               "disable_web_page_preview": True})


def send_media(item):
    """item: {type: photo|audio, file_id?: str, file?: repo path, caption?: str}"""
    caption = format_post(item.get("caption", ""))
    if item.get("file_id"):
        method = "sendPhoto" if item["type"] == "photo" else "sendAudio"
        field = "photo" if item["type"] == "photo" else "audio"
        return api(method, {"chat_id": CHANNEL_ID, field: item["file_id"], "caption": caption})
    path = ROOT / item.get("file", "")
    if not path.is_file():
        return {"ok": False, "description": f"media file not found: {item.get('file')}"}
    method = "sendPhoto" if item["type"] == "photo" else "sendAudio"
    field = "photo" if item["type"] == "photo" else "audio"
    mime = "image/jpeg" if item["type"] == "photo" else "audio/mpeg"
    return api(method, {"chat_id": CHANNEL_ID, "caption": caption},
               files={field: (path.name, path.read_bytes(), mime)})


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
        results.append({"target": target.get("name"), "chat_id": target["chat_id"],
                        "ok": ok, "description": res.get("description", "")})
        if ok:
            state["today_forwards"] = state.get("today_forwards", 0) + 1
        print(f"[forward] {target.get('name')}: ok={ok} {res.get('description', '')}")
    return results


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


def do_post():
    cfg = load_config()
    state = load_state()
    stats = load_json(DATA / "stats.json", {"posts": [], "totals": {}})
    today = now_tehran().date().isoformat()
    if state.get("today") != today:
        state.update({"today": today, "today_archive": 0, "today_similar": 0,
                      "today_total": 0, "today_forwards": 0})
    ok, reason = should_post_now(cfg, state)
    print(f"[post] {today} {now_tehran().strftime('%H:%M')} Tehran: {reason}")
    if not ok:
        save_json(DATA / "state.json", state)
        return 0
    # Media slot: every Nth post overall, if a media item is available.
    media = load_json(DATA / "media.json", {"items": []}).get("items", [])
    media_unused = [m for m in media if m.get("id") not in set(state.get("posted_ids", []))]
    use_media = (cfg.get("media_enabled") and media_unused
                 and (state.get("total_posts", 0) + 1) % cfg.get("media_every_n_posts", 5) == 0)
    if use_media:
        item = media_unused[0]
        res = send_media(item)
        if not res.get("ok"):
            print(f"[post] media failed: {res.get('description')}, falling back to text")
            use_media = False
        else:
            mid = res["result"]["message_id"]
            record_post(state, stats, "similar", {"id": item["id"], "caption": item.get("caption", "")}, mid)
            print(f"[post] media posted: {mid} https://t.me/{CHANNEL_USERNAME}/{mid}")
            forward_to_groups(mid, cfg, state)
            save_json(DATA / "state.json", state)
            save_json(DATA / "stats.json", stats)
            return 0
    source, item = pick_next(cfg, state)
    if not item:
        print("[post] no unused archive/similar posts left; add more to data/archive.json or data/similar.json")
        save_json(DATA / "state.json", state)
        return 0
    res = send_text(CHANNEL_ID, item.get("text", ""))
    if not res.get("ok"):
        print(f"[post] send failed: {res.get('description')}")
        save_json(DATA / "state.json", state)
        return 1
    mid = res["result"]["message_id"]
    record_post(state, stats, source, item, mid)
    print(f"[post] posted ({source}): {mid} https://t.me/{CHANNEL_USERNAME}/{mid}")
    forward_to_groups(mid, cfg, state)
    save_json(DATA / "state.json", state)
    save_json(DATA / "stats.json", stats)
    return 0


# ---------------------------------------------------------------- panel
PANEL_HELP = (
    "DNBLM panel (owner only)\n"
    "/panel — status and next queue\n"
    "/queue — list queued posts\n"
    "/pause — pause posting\n"
    "/resume — resume posting (after 2026-12-29)\n"
    "/add <text> — add a manual post to the queue\n"
    "/edit <n> <new text> — edit queued post n\n"
    "/skip <n> — skip queued post n\n"
    "/delete <n> — delete queued post n\n"
    "/hours <start>-<end> — e.g. /hours 10:00-23:00\n"
    "/setpassword <new password> — set the web-panel password (stored as hash only)\n"
    "/stats — posting stats"
)


def panel_reply(chat_id, text):
    return api("sendMessage", {"chat_id": chat_id, "text": text, "disable_web_page_preview": True})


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
        msg = upd.get("message") or {}
        chat = msg.get("chat", {})
        if chat.get("type") != "private":
            continue  # panel only in private chat, never in groups/channels
        sender = msg.get("from", {})
        sender_id = sender.get("id")
        text = (msg.get("text") or "").strip()
        if not text.startswith("/"):
            continue
        parts = text.split(None, 1)
        cmd = parts[0].split("@")[0].lower()
        arg = parts[1].strip() if len(parts) > 1 else ""
        # Owner discovery: first /start in private chat claims ownership.
        if cfg.get("owner_telegram_id") is None:
            if cmd == "/start":
                cfg["owner_telegram_id"] = sender_id
                save_json(DATA / "config.json", cfg)
                changed = True
                panel_reply(chat["id"], "You are now the DNBLM panel owner.\n"
                            "Set a web-panel password with: /setpassword <a strong password>\n" + PANEL_HELP)
                continue
            panel_reply(chat["id"], "Send /start first to claim this panel.")
            continue
        if sender_id != cfg["owner_telegram_id"]:
            panel_reply(chat["id"], "This panel is private to the channel owner.")
            continue
        queue = load_json(DATA / "queue.json", {"items": []})
        if cmd == "/start":
            panel_reply(chat["id"], "DNBLM panel. You are the owner.\n" + PANEL_HELP)
        elif cmd == "/help":
            panel_reply(chat["id"], PANEL_HELP)
        elif cmd == "/panel":
            queued = [q for q in queue.get("items", []) if q.get("status") == "queued"]
            panel_reply(chat["id"], f"Status: {'ACTIVE' if cfg.get('enabled') else 'PAUSED'} | start {cfg.get('start_date')}\n"
                        f"Today: {state.get('today_total', 0)}/{cfg.get('posts_per_day')} "
                        f"(archive {state.get('today_archive', 0)}, similar {state.get('today_similar', 0)})\n"
                        f"Queue: {len(queued)} | total posts: {state.get('total_posts', 0)}\n"
                        f"Next: " + (queued[0].get("text", "")[:80] if queued else "(auto-picked)"))
        elif cmd == "/queue":
            queued = [q for q in queue.get("items", []) if q.get("status") == "queued"]
            if not queued:
                panel_reply(chat["id"], "Queue is empty. Next posts are auto-picked (2 archive + 2 similar).")
            else:
                lines = [f"{i+1}. [{q.get('source')}] {q.get('text','')[:100]}" for i, q in enumerate(queued)]
                panel_reply(chat["id"], "\n".join(lines))
        elif cmd == "/pause":
            cfg["enabled"] = False
            save_json(DATA / "config.json", cfg)
            changed = True
            panel_reply(chat["id"], "Paused. No posts will go out until /resume.")
        elif cmd == "/resume":
            cfg["enabled"] = True
            save_json(DATA / "config.json", cfg)
            changed = True
            panel_reply(chat["id"], f"Resumed. Posting starts on/after {cfg.get('start_date')} in the 09:00-24:00 window.")
        elif cmd == "/add" and arg:
            new_id = f"manual-{int(time.time())}"
            queue.setdefault("items", []).append({"id": new_id, "source": "manual", "text": arg, "status": "queued"})
            save_json(DATA / "queue.json", queue)
            panel_reply(chat["id"], f"Added to the queue as #{len([q for q in queue['items'] if q['status']=='queued'])}.")
        elif cmd in ("/skip", "/delete") and arg.isdigit():
            queued = [q for q in queue.get("items", []) if q.get("status") == "queued"]
            n = int(arg)
            if 1 <= n <= len(queued):
                queued[n-1]["status"] = "skipped" if cmd == "/skip" else "deleted"
                save_json(DATA / "queue.json", queue)
                panel_reply(chat["id"], f"Post {n} {queued[n-1]['status']}.")
            else:
                panel_reply(chat["id"], "No queued post with that number. See /queue.")
        elif cmd == "/edit" and arg:
            m = re.match(r"(\d+)\s+(.+)", arg, re.S)
            queued = [q for q in queue.get("items", []) if q.get("status") == "queued"]
            if m and 1 <= int(m.group(1)) <= len(queued):
                queued[int(m.group(1))-1]["text"] = m.group(2).strip()
                save_json(DATA / "queue.json", queue)
                panel_reply(chat["id"], f"Post {m.group(1)} updated.")
            else:
                panel_reply(chat["id"], "Usage: /edit <n> <new text>")
        elif cmd == "/hours" and re.match(r"^\d{1,2}:\d{2}-\d{1,2}:\d{2}$", arg):
            start, end = arg.split("-")
            cfg["window_start"], cfg["window_end"] = start, end
            save_json(DATA / "config.json", cfg)
            changed = True
            panel_reply(chat["id"], f"Posting window set to {start}-{end} Tehran.")
        elif cmd == "/setpassword" and arg:
            cfg["panel_password_sha256"] = hashlib.sha256(arg.encode()).hexdigest()
            save_json(DATA / "config.json", cfg)
            changed = True
            panel_reply(chat["id"], "Web-panel password set (stored as a hash only, never as plain text).")
        elif cmd == "/stats":
            stats = load_json(DATA / "stats.json", {"posts": []})
            panel_reply(chat["id"], f"Total posts: {state.get('total_posts', 0)} | today: {state.get('today_total', 0)} | "
                        f"forwards today: {state.get('today_forwards', 0)}\n"
                        "Views/reactions are not available via the Bot API; see the channel for those.")
        else:
            panel_reply(chat["id"], "Unknown or incomplete command.\n" + PANEL_HELP)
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


def do_generate_queue(date_str):
    cfg = load_config()
    state = load_state()
    archive = load_json(DATA / "archive.json", {"posts": []}).get("posts", [])
    similar = load_json(DATA / "similar.json", {"posts": []}).get("posts", [])
    posted = set(state.get("posted_ids", []))
    arch = unused(archive, posted)[:cfg["archive_per_day"]]
    sim = unused(similar, posted)[:cfg["similar_per_day"]]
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
