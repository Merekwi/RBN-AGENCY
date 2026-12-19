# RBN Agency — Neon backend

This folder contains the recoverable Node.js 24 source deployed as the `rbnagency` Neon Function.

## Files
- `index.mjs`: setup panel, session login, PostgreSQL access, Telegram collector with source-photo extraction, OpenRouter classifier, photo-aware news-card publisher, and digest worker.
- `neon-driver.mjs`: vendored `@neondatabase/serverless` 1.2.2 bundle (MIT), used for HTTP PostgreSQL queries without an external runtime install.

## Runtime secrets
The Neon Function needs the following existing secrets. They are stored in Neon and are intentionally not committed here:
- `SETUP_PASSWORD`
- `SESSION_SECRET`
- `CONFIG_ENCRYPTION_KEY`

The database stores public settings in `news_app_config.public_config` and encrypted credentials in `news_app_config.encrypted_secrets`. The current app preserves the encrypted value; it does not print or export credential contents.

## Collection and AI policy
- Poll one configured Telegram source per minute in round-robin order, so all configured channels are revisited about every nine minutes. Each source fetch reads up to six preview pages and uses the saved message cursor. If the RIA News preview is blocked from the function environment, use the official RIA RSS feed `https://ria.ru/export/rss2/archive/index.xml` as a fallback.
- First successful poll of a new source establishes a cursor; historic posts are not backfilled into the news channel. Existing sources are paginated backwards between polls to avoid gaps.
- New messages are saved with source/message deduplication.
- OpenRouter model is read from saved public config. Use `openrouter/free` for the free router.
- A separate AI worker checks the backlog every five minutes and processes batches of up to 12 items. It uses its own database lock, counts failed provider attempts against the daily cap, and spreads the 45-request/day OpenRouter free quota across UTC day while catching up on previously unused capacity. The theoretical maximum is 540 items/day; provider outages and the daily free limit can still delay a larger backlog.
- Urgent items are published separately; regular items are queued and released as individual news cards one per minute. Source photos are attached when Telegram exposes a usable image URL; otherwise Telegram link previews remain enabled.
- The worker compares only the monitored Telegram sources. There is no independent web fact-check in this deployment; single-source claims are labelled as unverified, and statements by parties are attributed.

## Cron
The Neon Function Trigger should call:
- Function slug: `rbnagency`
- `news-collector-1m`: private `/internal/collect/<token>` path, every minute (`* * * * *` UTC).
- `news-ai-worker-5m`: private `/internal/ai-boost/<token>` path, every five minutes (`*/5 * * * *` UTC).
- `news-publisher-1m`: private `/internal/publish/<token>` path, every minute (`* * * * *` UTC).

All private route tokens are stored in `news_runtime_state` under `rbn_internal_route`. Do not copy them into source files.

The private token is stored in the database, not in this repository. Do not copy it into source files.

## Setup panel
Open `/setup`. The existing `SETUP_PASSWORD` is used. Secrets are not shown in the browser. The panel only edits non-secret monitoring settings.

## Deployment
The ZIP must contain `index.mjs` and `neon-driver.mjs` at its root and target Node.js 24. Preserve the existing Neon Function environment when deploying; do not replace the secret environment map.
