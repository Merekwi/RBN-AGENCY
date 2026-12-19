# RBN Agency — Neon backend

This folder contains the recoverable Node.js 24 source deployed as the `rbnagency` Neon Function.

## Files
- `index.mjs`: setup panel, session login, PostgreSQL access, Telegram collector with source-photo/video/Telegraph article extraction, cross-source story deduplication, OpenRouter classifier, expanded licensed-image search, editorial article formatting, and the Moscow-time daily roundup worker.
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
- Telegram collector also detects links to `telegra.ph` / `graph.org` inside monitored channel posts, reads the page through Telegraph's official `getPage` API, and extracts its cover or first inline image. The Telegraph article URL is used only for extraction: it is removed from visible post text and is never added as a link to RBN publication captions or the daily digest.
- New messages are saved with source/message deduplication. Before AI analysis, scheduling, and publication, RBN compares new/queued stories against recent published and in-flight stories from every monitored source. It uses normalized Russian/English event terms, numbers, matching locations, incident outcomes, and a few explicit incident signatures (including the fake-paramedic case). Commons queries prefer translated English event/geography terms and preserve actual Latin-script names, avoiding useless truncated Russian stems. Generic similarity requires stronger title/body evidence; location mismatches and separate fatality/injury incidents are kept. Repeated stories are marked `skipped` while materially new events remain eligible.
- For the RIA RSS fallback, before AI analysis RBN fetches the linked article page and extracts article text from JSON-LD/paragraphs/description, the original preview image (`og:image`/JSON-LD), and direct MP4 links from Open Graph, HTML video/source elements, JSON-LD `VideoObject`, or RSS enclosures. Only HTTPS media hosted by the article's own domain/subdomains or Telegram's media CDN are accepted. Extracted text, image, and video URL are saved back to the existing news row.
- Editorial quality gate: the model must answer the question in the headline with concrete details from the source, not paraphrase the headline. If the summary substantially repeats the title or a RIA item has no substantive body beyond the title, the item is skipped rather than published as an empty card. Generic filler in `why_it_matters` is explicitly discouraged.
- The AI worker tries the ERO community Kyrune pool first via ERO's public chat endpoint using `kyrune-mini-1.0-free`. ERO keeps donor keys encrypted, selects eligible keys, tracks quotas/cooldowns, and fails over between pool keys. RBN never stores or receives donor API keys.
- Kyrune requests ask for JSON-object output explicitly. If a response arrives as prose, invalid JSON, the wrong object shape, or missing item IDs, RBN asks once for a correction and repairs invalid escape characters conservatively. If Kyrune Mini is malformed or unavailable, RBN tries the shared ERO pool's GLM-5.3 Flash and GLM-5.3 models before the exhausted OpenRouter fallback. Retries consume provider quota.
- OpenRouter model is read from saved public config (default `openrouter/free`) and is the fallback if Kyrune pool is unavailable or paused.
- A separate AI worker checks the backlog every five minutes. Kyrune processes batches of 6 items and has a ceiling of 100 pool calls/day (theoretical maximum about 600 source messages/day); OpenRouter fallback processes batches of up to 12 with a 45-call/day ceiling. Failed attempts count against the provider ceiling, and the combined request budget is paced across UTC day. Actual throughput depends on pool-key availability, source volume, and valid structured output. Editorial instructions prioritize concise Telegram cards (1-2 short sentences, no article-length rewrites) with varied, natural headlines and wording.
- Media selection order: (1) source MP4 video from Telegram/article; (2) original Telegram or Telegraph article image; (3) relevant licensed Openverse photo; (4) relevant Wikimedia Commons photo; (5) explicitly labelled Cloudflare Workers AI illustration if configured; (6) text-only publication if no suitable visual succeeds.
- Важно: Telegram Bot API часто не может самостоятельно скачать публичный CDN URL исходного Telegram-поста и возвращает `failed to get HTTP URL content`. Поэтому RBN сам скачивает изображение по публичному HTTPS URL, отклоняет localhost/private IP и небезопасные редиректы, проверяет тип/сигнатуру JPEG или PNG и загружает файл в Telegram multipart-формой. Не отправляет Telegram внешнюю URL-ссылку на CDN.
- Допускаются только JPEG/PNG размером до 10 MB. Неверный MIME, невалидная сигнатура, слишком большой файл, HTTP-ошибка или редирект на неизвестный хост приводят к следующему шагу цепочки изображений. Загрузки фото в Telegram повторяются до трёх раз при временных сетевых ошибках, HTTP 5xx и ограничении частоты запросов.
- Openverse runs up to two sequential semantic searches per article with 20 results each. Queries combine event type, geography, named entities and transliterated Russian headline terms. Anonymous API rate limits are respected: an HTTP 429 pauses further Openverse requests until `Retry-After` or a 10-minute fallback cooldown. Wikimedia Commons runs up to eight expanded searches in batches of three, with up to 25 candidates per query. Candidate scoring checks headline, topic, region and story context; weak generic matches are rejected. Only relevant large landscape JPEG/PNG photographs with CC0, PDM, CC BY or CC BY-SA licences are eligible. Attribution and licence/source links are added to captions.
- Openverse и Commons-фото используются только при распознанной свободной лицензии: Public Domain, CC0, CC BY или CC BY-SA; лицензии NC/ND, Fair Use и неизвестные лицензии отклоняются. Для CC-лицензий сохраняются автор, страница оригинала и лицензия. Старые снимки помечаются архивными, если есть достоверная дата съёмки.
- Если подходящее фото источника или Commons не найдено, RBN пробует создать иллюстрацию через Cloudflare Workers AI. ИИ-иллюстрации всегда отмечаются в подписи; случайные стоковые фото не используются.
- RBN has an internal cap of 150 image-generation attempts per UTC day. Cloudflare Workers AI free allowance is shared across the account and measured in 10,000 Neurons/day; this cap is a safety ceiling, not a guarantee if other Cloudflare AI workloads consume the shared allowance.
- Add the Cloudflare API Token and Account ID in the authenticated `/setup` panel under “Фотографии и ИИ-иллюстрации”. The token is stored inside `news_app_config.encrypted_secrets` using the existing AES-256-GCM scheme, never sent back to the browser. The token must have Workers AI Read and Workers AI Edit permissions.
- Urgent items are published separately; regular items are queued and released as individual news cards one per minute.
- The daily roundup is scheduled for 22:00 Europe/Moscow (19:00 UTC every day, year-round). It selects up to eight high-importance published stories within Moscow calendar-day boundaries, uses a redesigned editorial layout, and pins the new post before unpinning the previous RBN digest.
- The worker compares only the monitored Telegram sources. There is no independent web fact-check in this deployment; single-source claims are labelled as unverified, and statements by parties are attributed.

## Cron
The Neon Function Trigger should call:
- Function slug: `rbnagency`
- `news-collector-1m`: private `/internal/collect/<token>` path, every minute (`* * * * *` UTC).
- `news-ai-worker-1m`: private `/internal/ai-boost/<token>` path, every minute (`* * * * *` UTC). The worker respects the daily provider budget and processes one bounded batch per run.
- `news-publisher-1m`: private `/internal/publish/<token>` path, every minute (`* * * * *` UTC).
- `news-daily-digest-22-moscow`: every five minutes during 19:00–19:55 UTC; runs only when Moscow local time is 22:xx. Moscow does not switch to daylight saving time.

All private route tokens are stored in `news_runtime_state` under `rbn_internal_route`. Do not copy them into source files.

The private token is stored in the database, not in this repository. Do not copy it into source files.

## Setup panel
Open `/setup`. The existing `SETUP_PASSWORD` is used. Secrets are not shown in the browser. The panel only edits non-secret monitoring settings.

## Deployment
The ZIP must contain `index.mjs` and `neon-driver.mjs` at its root and target Node.js 24. Preserve the existing Neon Function environment when deploying; do not replace the secret environment map.
