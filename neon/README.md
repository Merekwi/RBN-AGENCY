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
- For the RIA RSS fallback, before AI analysis RBN fetches the linked article page and extracts article text from JSON-LD/paragraphs/description plus the page's original preview image (`og:image`/JSON-LD). Only HTTPS images hosted by the article's own domain or its RIA CDN are accepted. Extracted text and image URL are saved back to the existing news row.
- Editorial quality gate: the model must answer the question in the headline with concrete details from the source, not paraphrase the headline. If the summary substantially repeats the title or a RIA item has no substantive body beyond the title, the item is skipped rather than published as an empty card. Generic filler in `why_it_matters` is explicitly discouraged.
- The AI worker tries the ERO community Kyrune pool first via ERO's public chat endpoint using `kyrune-mini-1.0-free`. ERO keeps donor keys encrypted, selects eligible keys, tracks quotas/cooldowns, and fails over between pool keys. RBN never stores or receives donor API keys.
- Kyrune requests ask for JSON-object output explicitly. If a response still arrives as prose or an array, RBN makes one format-correction retry before pausing the pool and falling back to OpenRouter. The retry consumes an additional internal provider quota unit.
- OpenRouter model is read from saved public config (default `openrouter/free`) and is the fallback if Kyrune pool is unavailable or paused.
- A separate AI worker checks the backlog every five minutes. Kyrune processes batches of 6 items and has a ceiling of 100 pool calls/day (theoretical maximum about 600 source messages/day); OpenRouter fallback processes batches of up to 12 with a 45-call/day ceiling. Failed attempts count against the provider ceiling, and the combined request budget is paced across UTC day. Actual throughput depends on pool-key availability, source volume, and valid structured output. Editorial instructions prioritize concise Telegram cards (1-2 short sentences, no article-length rewrites) with varied, natural headlines and wording.
- Иллюстрации и фотографии публикуются по приоритету: (1) фото исходного Telegram-поста/страницы источника; (2) подходящее фото Wikimedia Commons; (3) публикация без изображения. Cloudflare Workers AI как источник фото временно отключён до подтверждения доставки реальных снимков.
- Важно: Telegram Bot API часто не может самостоятельно скачать публичный CDN URL исходного Telegram-поста и возвращает `failed to get HTTP URL content`. Поэтому RBN сам скачивает изображение с разрешённого HTTPS-хоста (`telesco.pe`, `*.telesco.pe`, `ria.ru`, `*.ria.ru`, `upload.wikimedia.org`), проверяет тип/сигнатуру JPEG или PNG и загружает файл в Telegram multipart-формой. Не отправляет Telegram внешнюю URL-ссылку на CDN.
- Допускаются только JPEG/PNG размером до 10 MB. Неверный MIME, невалидная сигнатура, слишком большой файл, HTTP-ошибка или редирект на неизвестный хост приводят к текстовой публикации, а не к генерации ИИ.
- Поиск Commons выполняет до трёх более широких запросов по сочетаниям типа события, географии и ключевых сущностей; кандидаты затем проходят смысловую проверку по заголовку, тексту и описанию файла. Случайные совпадения по одному общему слову не публикуются.
- Commons-фото используются только при распознанной свободной лицензии: Public Domain, CC0, CC BY или CC BY-SA; лицензии NC/ND, Fair Use и неизвестные лицензии отклоняются. Для CC-лицензий требуется указание автора. В подписи сохраняются автор, ссылка на страницу файла и лицензия. Старые снимки помечаются архивными, если есть достоверная дата съёмки.
- Если реальное фото не удалось получить, RBN публикует новость без картинки. Случайные фото и ИИ-картинки сейчас не используются.
- RBN has an internal cap of 150 image-generation attempts per UTC day. Cloudflare Workers AI free allowance is shared across the account and measured in 10,000 Neurons/day; this cap is a safety ceiling, not a guarantee if other Cloudflare AI workloads consume the shared allowance.
- Add the Cloudflare API Token and Account ID in the authenticated `/setup` panel under “ИИ-иллюстрации к новостям”. The token is stored inside `news_app_config.encrypted_secrets` using the existing AES-256-GCM scheme, never sent back to the browser. The token must have Workers AI Read and Workers AI Edit permissions.
- Urgent items are published separately; regular items are queued and released as individual news cards one per minute.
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
