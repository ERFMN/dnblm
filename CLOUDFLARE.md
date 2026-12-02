# DNBLM bot — Cloudflare Workers (instant replies)

> Status 2026-12-02 21:07 Tehran: Worker **DEPLOYED and verified live**
> (deployment `d55031667b484982b87be9e311d7ac15`, cron `*/15 * * * *`,
> KV seeded, `/status` returns `kv_seeded: true`).
> The Telegram **webhook is NOT set** and the token secret is NOT set —
> the GitHub Actions bot is still the live one. Do not set the webhook
> until the token secret is set and Erfan approves the switch (§6).

## 1. Why

GitHub Actions only wakes the bot on a schedule (hourly, or every 15 min
after the 2026-12-02 change). A button tap therefore waits up to a whole
schedule interval before anything happens. Erfan asked for instant answers
(2026-12-02 21:15). A Cloudflare Worker receives Telegram webhook updates
the moment they happen, so the panel answers in ~1 second, and scheduled
posting runs on Workers Cron Triggers every 15 minutes.

## 2. Architecture

```
Telegram ──webhook──▶ Worker dnblm-bot (fetch handler) ──▶ api.telegram.org
                          │  KV: DNBLM_KV (state)
                          │  • config, state, queue, stats
                          │  • archive (801 posts), similar (16)
                          │  • media, media-library, pending_forwards
                          └─▶ Cron Trigger */15 * * * * (scheduled handler)
                                posts when due, processes stale forwards
GitHub repo ERFMN/dnblm (public)
  └─▶ seed source: Worker GET /seed copies data/*.json into KV from
      https://raw.githubusercontent.com/ERFMN/dnblm/main/data/...
```

- **Worker:** `cloudflare-worker/worker.js` (JavaScript, no dependencies,
  Web APIs only: `fetch`, `Response`, `crypto.subtle`, `Intl`).
  Name: `dnblm-bot`, URL: `https://dnblm-bot.officialerf.workers.dev`
  Account: `Officialerf@gmail.com's Account` (`99addb58d0bf7454a4cae557abdb7694`),
  subdomain: `officialerf`.
- **State: Workers KV, not D1.** Justification: the bot's state is a few
  small JSON documents (config, state, queue, stats) plus two read-mostly
  catalogues (archive 242 KB, similar 2 KB). KV's simple key→JSON model
  matches the Python bot's file-per-document layout 1:1, needs no schema
  or migrations, and the free tier (100k reads/day, 1k writes/day) is far
  above this bot's traffic (a few hundred ops/day). D1 would add SQL and
  a schema for no benefit. R2 was not needed: no media files are stored
  (0 usable media right now).
- **Existing KV reused:** namespace `DNBLM_KV`
  (`51657e1824f64e9599194605a17055a3`) already existed in the account and
  was empty — it was reused, not duplicated.
- **Existing workers untouched:** `dnblmforward`, `telegram-reposter`,
  `telegram-auto-post-bot`, `cinreby` were already in the account and
  were not modified. (Note: `dnblmforward` contains a hardcoded old bot
  token in its source — a pre-existing issue in Erfan's account, not
  used by this bot. It should be rotated/deleted separately; it is not
  quoted anywhere here.)
- **Scheduled posting:** Cron Trigger `*/15 * * * *`. The cron handler
  runs the same gate as `bot.py should_post_now`, with the random chance
  scaled down by 4 (four 15-min runs per hour, so 4 posts still spread
  over the 09:00–24:00 Tehran window instead of bunching). Min gap
  120 min, end-of-day catch-up from 22:00, start_date 2026-12-29 and
  `enabled` guards unchanged. At day rollover the cron auto-generates
  today's queue (2 random archive + 2 similar, never adjacent) — the
  Python bot needed a manual `generate-queue` step; the Worker does it
  itself, but only once posting is possible (enabled and on/after
  start_date), so no random picks are churned before the start.
- **Forwarding after 60 s:** the webhook handler must answer fast, so it
  never sleeps 60 s inline. A posted message is enqueued in KV
  (`pending_forwards`, due at now + 60 s) and a `ctx.waitUntil` task
  sleeps until due and forwards it. If that task never runs, the 15-min
  cron is the backup — but it only claims entries **more than 5 minutes
  overdue**, so the live waitUntil path and the cron can never
  double-forward the same message. A failed forward is retried once
  (after 30 s) and then recorded in `stats.forward_failures`, never
  re-forwarded automatically.
- **Media:** photo days Sat–Wed (5/week) as one of the 4 daily posts;
  music paused. Style is surreal minimal (Erfan 2026-12-02): 6 usable
  surreal photos (`surreal-001`–`surreal-006`); the 9 earlier moody
  silhouettes are archived and never picked — the picker only uses
  entries whose status starts with `usable`. With no usable media the
  Worker falls back to text exactly like `bot.py` (records
  `media_fallbacks` in stats). A media item with a `file_id` is sent
  with `sendPhoto`/`sendAudio`; one with a `source_url` is downloaded
  and re-uploaded as multipart form data.
- **Webhook security:** if the `TELEGRAM_WEBHOOK_SECRET` secret is set,
  the Worker rejects webhook calls whose
  `x-telegram-bot-api-secret-token` header does not match. Set the same
  value as `secret_token` in the `setWebhook` call (§6).

## 3. What the Worker implements (mirrors bot.py v2.2)

Full Persian inline-keyboard panel: main menu (queue / today's posts /
manual post / send-next-now / pause-resume / forward / settings / stats),
queue with per-post send-now / edit / skip / delete, today's posts view,
settings (hours / forward / media / password), stats, and all legacy text
commands (`/start /panel /today /queue /pause /resume /add /edit /skip
/delete /hours /setpassword /stats /help`).

Rules carried over exactly:

- Archive = only posts that originally had the `@DNBLM` tag (801).
- Random picks, never sequential, never two adjacent archive posts in
  one day's queue.
- Archive footer `@DNBLM`; similar/manual footer `@DNBLM | +`
  (text, blank line, then the tag on its own line; existing footers are
  stripped first so nothing doubles).
- Send Now = exactly one post per tap (first in queue for `send:next`),
  double-post guard, bypasses start_date/enabled (explicit owner action).
- Owner gating: Telegram ID `100135841` only. Password stored as SHA-256
  only (Web Crypto `crypto.subtle`), never the plain value.
- Stats: views/reactions are not available via the Bot API — recorded as
  null, never invented.
- No Spotify / Iranian-site music downloading. Music is paused.

Routes: `GET /` (health text), `GET /status` (JSON status, no token
needed), `GET /seed` (seed missing KV keys from GitHub raw;
`?force=data` re-seeds archive/similar/media/media-library only, never
config/state/queue/stats), `POST /` (Telegram webhook updates).

## 4. Files

- `cloudflare-worker/worker.js` — the Worker (948 lines).
- `cloudflare-worker/wrangler.toml` — Worker config (name, KV binding,
  cron `*/15 * * * *`). Deploy: `npx wrangler deploy`.
- `cloudflare-worker/package.json` — `npm test` runs the tests.
- `cloudflare-worker/test/worker.test.mjs` — 50 local tests, mocked
  Telegram API + in-memory KV, zero live calls (see §5).
- `cloudflare-worker/deploy.mjs` — deploys via the Cloudflare connector
  (`node deploy.mjs deploy`, `node deploy.mjs schedules`,
  `node deploy.mjs verify`).

## 5. Deployed state (2026-12-02 21:07 Tehran)

- Worker `dnblm-bot` **deployed** at
  `https://dnblm-bot.officialerf.workers.dev` (fetch + scheduled
  handlers, KV binding `DNBLM_KV`, compatibility date 2025-06-01,
  deployment `d55031667b484982b87be9e311d7ac15`). The first upload
  attempt was interrupted by a service restart and did not land; the
  retry was approved and succeeded.
- Cron Trigger `*/15 * * * *` set (created 2026-12-02T18:03:04Z).
  The workers.dev subdomain had to be enabled explicitly via the API
  (it was `false` after the API upload); it is now `enabled: true`.
- KV seeded via `GET /seed`: all 8 keys present, 0 failed
  (config, state, queue, stats, archive, similar, media,
  media-library).
- `GET /status` verified live: `kv_seeded: true`, `enabled: true`,
  `start_date: 2026-12-29`, `today: 2026-12-02`, `today_total: 2`,
  `total_posts: 2`, `owner_telegram_id: 100135841`,
  `queue_date: 2026-12-29`, `queue_queued: 4`, `token_set: false`.
- `TELEGRAM_BOT_TOKEN` secret: **NOT SET** (see §6 — the real token
  value is only in Muse's secure storage; the deploy could not read it).
- Telegram webhook: **NOT SET**. GitHub Actions remains the live bot.
- Tests: **50/50 passed** locally (`node test/worker.test.mjs`):
  seed + status, menu + owner gating, today view, Send Now (one post,
  correct footer per source, double-post guard, forward enqueue),
  footers + password (SHA-256 only, plaintext nowhere in KV), random
  queue (different picks, no adjacency, posted ids excluded), cron
  gating (before start_date: no post), cron posting (one post at quota),
  forwards (stale retry after MESSAGE_ID_INVALID, fresh entries
  untouched by cron). No live Telegram call was made during tests.

## 6. Final step — switch to instant mode (needs Erfan's approval)

Do these in order; until step 3 the Actions bot keeps working and
nothing double-posts.

1. **Set the token secret** (the one value this build could not set —
   the real `@dnblm_bot` token lives only in Muse's secure storage and
   cannot be extracted by the deploy). From any machine logged into
   Erfan's Cloudflare account, in `cloudflare-worker/`:
   `npx wrangler secret put TELEGRAM_BOT_TOKEN`
   then paste the full BotFather token for `@dnblm_bot` (from
   @BotFather → /mybots → API Token). Never paste it in chat.
   Optional but recommended: `npx wrangler secret put TELEGRAM_WEBHOOK_SECRET`
   with a random string (e.g. `openssl rand -hex 32`).
2. **Check `/status`**: `token_set` must be `true` and `kv_seeded` `true`.
3. **Set the webhook** (this instantly disables `getUpdates` polling, so
   the Actions bot stops receiving panel updates — that is the point):
   `curl "https://api.telegram.org/bot<TOKEN>/setWebhook?url=https://dnblm-bot.officialerf.workers.dev/&drop_pending_updates=true"`
   Add `&secret_token=<the same random string>` if step 1 set the secret.
   Verify with `getWebhookInfo` — `url` must be the Worker URL and
   `pending_update_count` 0.
4. **Test live with Erfan**: send `/panel` to `@dnblm_bot` — the menu
   must arrive in ~1 second. Tap `📅 پست‌های امروز`. Do NOT tap
   `🚀 ارسال بعدی همین الان` unless he wants a live channel post
   (it bypasses start_date by design).
5. **Turn off the Actions bot** (only after step 4 works): in the repo
   `ERFMN/dnblm`, disable the `DNBLM Post` workflow
   (Actions → DNBLM Post → Disable workflow), or set `enabled: false`
   in `data/config.json`. Leave the workflow file in place as the
   fallback.

## 7. Fallback / double-post safety

- Only ONE bot may be active at a time. While the webhook is set, the
  Actions bot's `getUpdates` returns nothing (Telegram delivers updates
  to the webhook instead), so it cannot answer the panel — but its cron
  `post` run could still post on schedule. That is why step 5 disables
  it. Conversely, if the Worker is ever disabled, delete the webhook
  (`.../setWebhook?url=` with an empty url) and re-enable the Actions
  workflow; the Worker and the Actions bot read/write different state
  stores (KV vs repo files), so before switching back, copy the Worker's
  state out via `/status` + KV export and reconcile `posted_ids` in the
  repo by hand — the two stores are not synced automatically.
- KV is the Worker's source of truth after seeding. The repo files stay
  the seed source and the fallback bot's state; they are not written by
  the Worker.
