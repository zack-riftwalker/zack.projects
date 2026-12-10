# Eitaa mini app (برنامک) for the store — build plan

The owner wants a polished **Eitaa mini app storefront** ("liquid glass" UI) for the existing store, styled like
the company website (Maya / Mai Academia, repo `my-site`). It sells the **same products** as the Telegram store bot.

## Hard rules (owner's standing orders — never break)

- **Never damage either database.** No destructive SQL, no rewriting existing rows. The mini app **reads** STORE_DB;
  any new table/column is a new, additive migration (`CREATE TABLE IF NOT EXISTS` / `ALTER TABLE ... ADD COLUMN`).
- The store bot and monshi must keep every customer, order and conversation exactly as they are today. Do not change
  the behaviour of existing Telegram/Eitaa flows; the existing test suite must stay green.
- Never commit real IDs, tokens or config. `wrangler.toml` keeps its placeholder IDs. No secrets in code or docs.
- Do **not** deploy and do **not** touch production (no `wrangler deploy`, no `wrangler d1 ... --remote`). The
  orchestrating session reviews, backs up both databases and deploys.
- Prices are never changed by this work. The card number is shown only on the payment step.
- All customer-facing text is Persian (RTL). Code, comments and commit messages are English.

## What Eitaa mini apps are (research summary — official docs are github.com/eitaa/Documentation)

- A web app opened in Eitaa's WebView. Registered at **eitaayar.ir → «برنامه‌ها»** (owner will do this later):
  icon, title, username, button text, **target URL (HTTPS, must not redirect)**. A "برنامه" can have up to 5 "برنامک"s.
- Runs only on Eitaa **Android and Windows desktop** (no iOS, no web). Chromium WebView → modern CSS works,
  including `backdrop-filter`, but low-end Android phones are slow with heavy blur.
- SDK: `<script src="https://developer.eitaa.com/eitaa-web-app.js"></script>` in `<head>`, before other scripts. Docs
  say load it from that URL (do not vendor it). Global: `window.Eitaa.WebApp`. It is a near-copy of Telegram's WebApp:
  `initData`, `initDataUnsafe` (`user{id,first_name,last_name,language_code,allows_write_to_pm}`, `start_param`,
  `auth_date`, `device_id`, `chat_type`, `chat_instance`, `query_id`, `hash`), `version`, `platform`, `colorScheme`,
  `themeParams` (also CSS vars `--tg-theme-bg-color` etc.), `isExpanded`, `viewportHeight`, `viewportStableHeight`,
  `safeAreaInset`, `contentSafeAreaInset`, `ready()`, `expand()`, `close()`, `requestFullScreen()`,
  `setHeaderColor()`, `setBackgroundColor()`, `setBottomBarColor()`, `enableClosingConfirmation()`,
  `disableVerticalSwipes()`, `onEvent/offEvent` (themeChanged, viewportChanged, safeAreaChanged,
  contentSafeAreaChanged, mainButtonClicked, backButtonClicked, popupClosed, writeAccessRequested, contactRequested,
  …), `openLink(url,{try_browser})`, `openEitaaLink(url)`, `showPopup/showAlert/showConfirm`, `requestWriteAccess`,
  `requestContact`, `MainButton`/`SecondaryButton` (setText, show, hide, enable, disable, showProgress, setParams),
  `BackButton` (show, hide, onClick, offClick), `SettingsButton`, `HapticFeedback` (impactOccurred,
  notificationOccurred, selectionChanged), `isVersionAtLeast`, `addToHomeScreen`, `downloadFile`, `showScanQrPopup`.
  **No** CloudStorage, payments, biometrics or location. Every call must be guarded (`window.Eitaa?.WebApp?.x?.()`)
  so the page also works in a normal browser for previews/tests.
- `start_param` also arrives as GET param `tgWebAppStartParam`.
- **initData validation** (server side, identical to Telegram): parse the query string, take out `hash`, sort the
  remaining `key=value` pairs (values URL-decoded), join with `\n`; `secret = HMAC_SHA256(key="WebAppData",
  msg=APP_TOKEN)`; `hex(HMAC_SHA256(key=secret, msg=data_check_string)) == hash` (constant-time compare). Also reject
  an old `auth_date` (24 h is fine for browsing; ordering also requires it). APP_TOKEN = the token eitaayar gives the
  registered app (NOT the Telegram bot token). Doc test vector (verified, use it in a unit test): token
  `5768337691:AAGDAe6rjxu1cUgxK4BizYi--Utc3J9v5AU`, initData
  `auth_date=1709144340&device_id=5d41402abc4b2a76b9719d911017c592&chat_instance=-3788475317572404878&chat_type=private&user=%7B%22id%22%3A279058397%2C%22first_name%22%3A%22%D9%85%D9%87%D8%AF%DB%8C%22%2C%22last_name%22%3A%22%D9%87%D8%A7%D8%B4%D9%85%DB%8C%22%2C%22language_code%22%3A%22fa%22%2C%22allows_write_to_pm%22%3Atrue%7D&hash=c3bb1efcada7b75eec382110554ab07e57622e982a72cac38ba3e64f51d40bb9`
  → valid. Use WebCrypto (`crypto.subtle`), not node:crypto.
- Optional extra check `https://eitaayar.ir/api/app/verify` and push messages `https://eitaayar.ir/api/app/sendMessage`
  exist, but reachability from Cloudflare is unknown. **Do not depend on them.**

## Where things are today (read before coding)

- Worker entry `src/index.ts` (routes `/tg/store`, `/tg/monshi`, `/setup`, `/health`). `src/apps.ts` builds
  `apps.store` / `apps.monshi` (each may be null when unconfigured). Subrequest `Budget` (50/invocation) in `src/lib`.
- Products: `customer_products` (+ `product_groups`). The Eitaa auto-reply already reads the catalog in store order:
  `loadEitaaProducts()` in `src/monshi/eitaa/menu.ts` (uses `store.db.getEitaaProducts()`,
  `buildCatalogEntries`, `sortOptions`). Price display helpers: `src/store/catalog.ts` (`priceLines`,
  `hasCompareAt`), `formatPrice`, `warrantyLengthText`, `formatJalaliLong` in `src/lib/time.ts`. Terms are
  `terms_text` + Telegram-style `terms_entities` (UTF-16 offsets). Photos are Telegram `photo_file_id`s
  (`customer_products.photo_file_id`). Card details: `store.db.getStoreSettings()` → `card_number`,
  `card_holder_name`. Availability: `is_available` (0 = out of stock). Check `getEitaaProducts`' SELECT and add
  the columns the app needs (e.g. `photo_file_id`, `duration_days`, warranty) — reading more columns is fine.
- Today an Eitaa customer buys **in chat** with the support Eitaa account (monshi, `src/monshi/eitaa/*`): «خرید N»
  → `buildPayment` (amount + card), then a photo within 24 h is treated as the receipt and forwarded to the owner on
  Telegram by `notifyAdmin(...)` with reason «🧾 رسید پرداخت · name · price» (see `poll.ts handleMessage`).
  Eitaa customers live in MONSHI_DB under **negative chat ids** (`eitaaChatId(userId) = -userId`). The owner replies
  through the Telegram reply bridge; sending to an Eitaa user needs their `access_hash` (table `eitaa_peers`), which
  exists only after the customer has messaged the support account.
- The Eitaa support account's username is not stored. Get it from the Eitaa API once (e.g. `users.getUsers` with
  `inputUserSelf`, via `call()` in `client.ts`) and cache it in monshi app state; fall back gracefully if unknown.
- Store purchase flow in Telegram has an agree screen with the button text
  `AGREE_BUTTON = '✅ همه موارد بالا را خواندم و می‌پذیرم'` (`src/store/handlers/storefront.ts`). Mirror it.

## What to build

### 1. Hosting / routes (same Worker `business-bots`)
- Static files under `miniapp/public/` served by Workers static assets (`[assets] directory = "./miniapp/public"`,
  binding `ASSETS`, with `run_worker_first` for `/miniapp/api/*` or route the API in `fetch` before assets — make
  sure `/tg/*`, `/setup`, `/health` and the cron keep working exactly as now). App URL: `/miniapp/` (index.html).
  No redirects on that URL (Eitaa forbids them): serve `/miniapp/` directly; if `/miniapp` without slash is needed,
  serve the same HTML rather than redirect.
- Keep the page small and fast on weak phones in Iran: no frameworks or bundlers needed — vanilla HTML/CSS/JS
  (ES modules) is preferred. No third-party CDNs except the Eitaa SDK script (many are slow/blocked in Iran).
- Font: **Estedad** (OFL), self-hosted woff2 Regular + Bold from
  `https://raw.githubusercontent.com/aminabedi68/Estedad/master/fonts/webfonts/Estedad-{Regular,Bold}.woff2`
  (subset to Persian+Latin+digits if fonttools is available; keep the OFL license file next to them).
- Brand assets already copied from the website into `miniapp/public/brand/`: `logo.webp` (96px neon logo),
  `maya-hero-mobile.webp` (dark blue wave), `hero-dark-mobile.webp`, `hero-light-mobile.webp`, `favicon-192.png`.

### 2. API (JSON, `/miniapp/api/*`)
- `GET /miniapp/api/catalog` — public, read-only: groups + products in catalog order (id, name without the leading
  RLM, group, price, compare_at, discount %, available, duration/warranty text, has photo, terms as safe HTML built
  from entities — escape everything, allow only bold/italic/underline/strike/code/pre/blockquote/links with
  http(s) URLs). Cache briefly (Cache API or `Cache-Control: max-age=60`). Never include the card number here.
- `GET /miniapp/api/photo/:productId` — proxies the product's Telegram photo through the store bot (getFile + file
  download), with long cache headers + Cache API so Telegram is hit rarely. Never expose the bot token or file path.
- `POST /miniapp/api/checkout` — requires valid `initData` (header `X-Eitaa-Init-Data`), returns the payment info
  (amount, card number, holder) for one available product, records the terms-acceptance time in the response.
- `POST /miniapp/api/receipt` — requires valid initData; multipart with `productId`, `acceptedAt`, image file
  (jpeg/png/webp, ≤ 5 MB; check magic bytes, not just the MIME). Forwards the photo to the owner exactly like an Eitaa
  chat receipt: upsert the Eitaa customer in MONSHI_DB (`eitaaChatId(user.id)`, name from initData), store an `in`
  message row so it shows in the customer's history, then `notifyAdmin(...)` with the photo and a reason like
  `🧾 رسید پرداخت (برنامک) · name · price تومان` plus a line `📜 شرایط را پذیرفته: <jalali time>` and
  `👤 ایتا: <name> · <code>id</code>`. Rate limit per Eitaa user (e.g. 5 receipts / hour, 20 / day) and per IP.
  Must never create/modify store `orders` (the order pipeline is Telegram-only).
- If the app token secret `EITAA_APP_TOKEN` is **not set**, the signed endpoints answer 503 with a Persian message and
  the catalog response says `ordering: false`; the UI then hides in-app upload and offers only the chat path. Add the
  secret to `src/env.ts` as optional. Document in README how to set it (`wrangler secret put EITAA_APP_TOKEN`).
- Errors: JSON `{ ok:false, error:'<Persian message>' }`; log with the repo's existing emoji-prefixed style.

### 3. UI / UX — "liquid glass", Maya website look
Website tokens (from `my-site/frontend/src/app/globals.css`, dark is the default theme):
```
--ink-0 #070a15  --ink-1 #0b1020  --ink-2 #10172b  --ink-3 #182440  --ink-4 #213254
--line-1 #23304b --line-2 #33496b --line-3 #5272a6
--fg-1 #f5f7ff   --fg-2 #c4d1e9   --fg-3 #a1b2d0
--blue-200 #d0e4ff --blue-300 #96c4ff --blue-400 #60a5ff --blue-500 #1261ff --blue-600 #084de0 (rgb 18 97 255)
--violet-300 #ccadff --violet-500 #9c48ff (rgb 156 72 255)
--gold-200 #ffe5a3 --gold-300 #ffd36b --gold-400 #ffc43d --gold-ink #2b1b00 (gold = purchase actions)
--ok-400 #5fd39a --warn-400 #f2b45a --bad-400 #f0808f
--grad-blue linear-gradient(135deg,#1261ff,#084de0)  --grad-gold linear-gradient(135deg,#ffd36b,#ffc43d)
--grad-text-blue linear-gradient(90deg,#d0e4ff,#60a5ff 75%,#ccadff)
--glass rgb(11 16 32/.9) --glass-edge rgb(96 165 255/.3) --ring 0 0 0 3px rgb(96 165 255/.45)
radii 10/12/16/20/28/pill; spacing 4-px grid; body line-height 1.9 (Persian), headings 1.25
font: Estedad 400/700 only; ease cubic-bezier(.2,.8,.2,1)
```
Light theme (when `WebApp.colorScheme === 'light'`): page `#F7F9FF`, text `#101a32`, same blue, gold text `#8A6D25`,
glass = white at ~60–70 % with a subtle blue edge. Follow Eitaa's `colorScheme` and `themeChanged`.

Design direction:
- Background: deep ink with the blue wave art (`maya-hero-mobile.webp`) fixed at the bottom + soft blue/violet
  radial glows; light mode uses `hero-light-mobile.webp`.
- Liquid glass surfaces: translucent fill, `backdrop-filter: blur(18–24px) saturate(160%)`, 1px gradient hairline
  edge, inner top highlight (`inset 0 1px 0 rgb(255 255 255/.08)`), a slow specular sheen on the hero/CTA, soft
  shadows. `@supports not (backdrop-filter: blur(1px))` → solid `--ink-2`. A **lite mode** (class on `<html>`) for
  weak devices (`navigator.deviceMemory <= 2` or `hardwareConcurrency <= 4`) and `prefers-reduced-motion`: smaller
  blur, no sheen/parallax.
- Screens:
  1. **Home**: glass header with logo + «مای آکادمی» style brand (check the store/site name used in repo texts) and
     a greeting with the user's first name; search field; group chips (horizontal scroll); product cards (photo or a
     branded placeholder, name, price, struck compare-at with «٪ تخفیف» badge, «ناموجود» state); skeleton loading.
  2. **Product sheet** (bottom sheet / page): photo, name, price block, duration/warranty (`warrantyLengthText` rule:
     1 day = «۲۴ ساعت»), terms rendered as rich text, then the agree button with the exact text
     `✅ همه موارد بالا را خواندم و می‌پذیرم` (disabled until scrolled to the end of the terms or clearly visible;
     keep it simple), and a decline/back option.
  3. **Payment**: amount (big, gold), card number in a glass "bank card" with tap-to-copy (+ haptic + toast), holder
     name, numbered steps. Two clear options (owner chose **both**):
     a) «📤 ارسال رسید همین‌جا» — pick/take a photo, preview, send with progress, then a success screen.
     b) «💬 پرداخت و پیگیری در چت پشتیبانی» — copies `خرید <menu number>` (the same number the chat menu uses:
        `menuNumberOf`) to the clipboard, shows a short hint, and opens the support chat with
        `openEitaaLink('https://eitaa.com/<support username>')` (fallback `openLink`). Hide if username is unknown.
     After an in-app receipt, also show the support-chat button: «برای پیگیری، یک پیام به پشتیبانی بدهید» (the owner
     can only reply to Eitaa customers who have messaged the support account).
  4. **Success / error / empty / offline** states, all designed.
- Navigation: Eitaa `BackButton` mirrors in-app back; `HapticFeedback` on taps; `ready()` + `expand()` on start;
  header/background colors set to the ink color; respect `safeAreaInset`/`contentSafeAreaInset` (CSS env vars
  too). Deep link: `start_param` / `tgWebAppStartParam` like `p12` opens product 12.
- Persian digits everywhere in prices/numbers; RTL; tap targets ≥ 44px; visible focus; works at 320–480px width and
  in a desktop window. Prices formatted like the bot (`formatPrice` + « تومان»).

### 4. Tests (vitest, alongside the existing 1050+ tests — all must pass, `npx tsc --noEmit` clean)
- initData validation: doc vector valid; tampered field / wrong token / missing hash / old auth_date rejected.
- catalog endpoint: order matches `loadEitaaProducts`, no card number in the payload, inactive products hidden,
  terms HTML escaped (script tags, javascript: links).
- checkout/receipt: 503 without the token; 401 on bad initData; receipt reaches `notifyAdmin` with photo + reason;
  rate limit; oversize/non-image rejected; **no write to store tables** (assert row counts unchanged).
- Existing routes unaffected.
Use the repo's existing test helpers/fakes (see `test/`), not new frameworks.

### 5. Visual check
Run the page locally (e.g. `wrangler dev` or a small static server + mocked API) with the pre-installed Playwright
Chromium at a phone viewport (e.g. 390×844, dark and light) and look at screenshots of every screen; iterate until it
looks premium. Save the final screenshots under `miniapp/screenshots/` (small PNGs) so the owner can see them.

### 6. Docs
README section «برنامک ایتا» (Persian): what it is, the URL path, how to register it in eitaayar (fields to fill:
target URL = `https://<worker host>/miniapp/`, no redirect), how to set `EITAA_APP_TOKEN`, and that a custom domain
is recommended because `workers.dev` is often filtered in Iran. Add a migration only if truly needed (additive).

## Delivery
Work on branch `business-bots-cloudflare`, commit in logical steps, push (`git push -u origin business-bots-cloudflare`).
End with a short report: what was built, test counts, screenshots list, anything unverified.
