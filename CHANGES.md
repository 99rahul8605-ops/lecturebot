# EduBot update: Study tab, multi-select lectures, new backend

## Update 14: Deep link single-use and user-bound (network tab attack fixed)
Problem: `POST /api/lectures/send` returns a deep link `t.me/Bot?start=BS_xyz` in the response body.
Anyone watching the network tab could copy this link and open it themselves — the bot had no check
that the person clicking the link was the one who requested it.

Fix:
1. User-binding: when the bot processes a `BS_` start param, it checks that the clicking user's
   Telegram ID matches the `user_id` stored in the bulk batch (`ms_<userId>` prefix). If they
   don't match, the bot rejects the request with a clear message.
2. Single-use: the temp bulk batch is deleted from the DB immediately when the bot processes it,
   before sending any files. Even if someone gets the link later, it's already gone.
3. TTL reduced from 24h to 1h (redundant now since single-use, but safety net for unused links).

Network-tab visibility: HTTPS encrypts the connection so the network is safe, but the browser's
DevTools can always inspect its own requests. The real fix is making the token worthless for
anyone else — which user-binding + single-use achieves.

## Update 13: Watch Ad / Spin — 401 Unauthorized fix
Root cause: 20+ `/api/` calls in `public/index.html` used raw `fetch()` instead of `apiFetch()`.
`apiFetch` is the wrapper that adds `x-tg-init-data: <Telegram initData>` to every request.
Raw `fetch()` sent no Telegram auth header at all, so the new `router.param('userId', _denyUnlessSelf)`
guard rejected them with 401 Unauthorized.

Affected routes (now all use `fetchAuth`):
  spin status/token/claim, access status/token/claim, rewards summary/redeem/eligible-batches/history,
  watched lectures GET/POST, adsfree status, refer stats, giveaway status,
  force-join/check (×2), coupons/validate (×3), paytm/initiate, pay-request.

Fix: added `fetchAuth(url, options)` helper in `index.html` — identical interface to `fetch()` but always
merges `Content-Type: application/json` and `x-tg-init-data` into the request headers. All 20+ affected
calls now use `fetchAuth` instead of `fetch`. The three calls that already had an explicit `x-tg-init-data`
header (`admin/me`, `razorpay/create-order`, `razorpay/verify`) are left unchanged.

## Update 12: Deep security audit (round 2 — "treat it as someone else's project")

**A. Bot token leak in channel photo URL — critical (from Update 11)**
Already fixed. See Update 11.

**B. /health endpoint — info disclosure without auth**
`GET /health` returned `mongo`, `sqlite`, and `uptime` to anyone on the internet with no authentication.
Attackers use this to fingerprint the tech stack, learn restart times (useful for detecting when patches deploy),
and confirm the server is live for recon. Fix: internal callers (loopback + secret token) still see the full
response; anyone else gets only `{status:"ok"}` — enough for load-balancer health checks.

**C. POST /coupons/validate — coupon enumeration without login**
No Telegram session was required, so a script could brute-force valid coupon codes without a Mini App session.
The actual discount is always recalculated server-side so this never turned into a free purchase, but it
would have let anyone discover active codes. Fix: a valid Telegram session is now required (401 otherwise).

**D. Duplicate HMAC code with inconsistent freshness window**
`getVerifiedTelegramCheckoutUser` in `server.js` was a 40-line copy of the shared Telegram HMAC check in
`security.js`, with a 24-hour window instead of the shared 48-hour window. Two code paths = two places to
update when the check needs changing, and risk of divergence. Fix: replaced with a one-line call to
`security.getTgUser(req, 24 * 60 * 60)`. Added an optional `maxAgeSec` argument to `getTgUser` so callers
can tighten the window without duplicating the HMAC logic. The 24-hour window for payment routes is kept
(tighter is more secure for financial operations).

**E. Findings that looked suspicious but are safe (documented for completeness)**
* `:uid` params on admin routes — all have `verifyOwner`/`verifyAdmin` directly on the route. ✓
* All `:userId` param routes — covered by `router.param('userId', _denyUnlessSelf)`. ✓
* `POST /rewards/redeem` and `/redeem-referral-adsfree` — `bodyIdentityGuard` enforces caller = owner. ✓
* Razorpay webhook — HMAC checked with `crypto.timingSafeEqual` on the raw body. ✓
* Paytm callback — checksum verified via `PaytmChecksum.verifySignature`, then authoritative status re-fetched
  from Paytm's DevPort API (double verification). ✓
* MongoDB queries in `study.js` — all use `req.uid` (set by verified `auth` middleware); `isId()` validates
  ObjectId params before they reach Mongoose; no raw operator injection path exists. ✓
* `GET /force-join/channels` — public endpoint returning admin-configured channel names and links. These are
  the channels users need to join, so them being public is by design. ✓
* `grantBatchAccess` — called only after payment signature verification; uses MongoDB `$addToSet` (idempotent,
  no double-grant on retries). ✓
* `Batch.findById(req.params.bid)` — Mongoose casts `:bid` to ObjectId; malformed values throw CastError
  (caught by try/catch → 500); operator-injection objects become "[object Object]" strings in URL params. ✓
* Razorpay public key (`RAZORPAY_KEY_ID`) in `/api/razorpay/create-order` response — this is the PUBLIC key
  required by Razorpay Checkout.js in the browser. The SECRET key never leaves the server. ✓

**F. Known risk (intentional, documented)**
`/mn-sdk.js` proxies `https://libtl.com/sdk.js` (Monetag ad SDK) with no integrity check. If libtl.com is
ever compromised, the cached malicious script would run in users' Mini Apps for up to 10 minutes. This is a
supply-chain risk that exists whenever any third-party ad SDK is used. The comment in the code acknowledges
this and explains the proxy was added to bypass ad-blockers. If the proxy is re-disabled (pointing directly
to libtl.com), the risk moves to the client's browser instead. No code change made here — business decision.

## Update 11: Security hardening
All these gaps were confirmed by reading and testing the code; none required exploiting a live instance.

### A — Identity: who is this user?
* `security.js` now holds one shared, timing-safe HMAC check that rejects Telegram `initData` older than 48 hours
  (before: a leaked `initData` was valid indefinitely as a session replay token).
* `server.js` and `routes/study.js` both use this shared helper.
* `app.set("trust proxy", 1)` (was `true` = trust ALL hops; a client could have spoofed its own IP, defeating
  same-IP detection and all rate limits).
* `app.disable("x-powered-by")` stops the server from advertising Express + its version.

### B — IDOR: acting as someone else
* `router.param("userId", ...)` + `router.use(bodyIdentityGuard)` in `routes/course.js`: any route that names a
  user (`:userId` URL param, `userId`/`referredId` in the body or query) now verifies the caller is THAT user or an
  admin. Before this, any logged-in student could call e.g. `/api/refer/record` with
  `referredId: "someone_else"` to credit themselves with another person's referral.
* `POST /api/refer/record` is now `requireInternal` (the bot's own loopback calls). A direct student call
  now returns 403.

### C — Data leaks in GET /batches
* The old handler sent every batch (including unpublished drafts) to anyone with a Telegram session.
  Now: only `isPublic === true` batches are sent to students, and unauthenticated requests get 401.
* `premiumUsers` (a full list of paying students' Telegram IDs) was sent to everyone.
  Now: a student only sees their own id in `premiumUsers` (or an empty array).
* Locked premium lectures' `link` and `notes` are set to `""` by `stripPremiumLinks` (this already existed).

### D — Payment tampering
* `POST /api/pay-request` and `POST /api/paytm/initiate` used to trust `finalAmount`/`discountPct` from the
  request body. Any student could send `finalAmount: 1` to make a Rs 999 course look like a Rs 1 purchase
  to the admin. Now: price and coupon discount are recomputed on the server via `resolveTrustedCheckoutAmount`;
  the client's figures are ignored.
* The admin notification caption also escaped `username` (was injected raw; could have caused layout issues).
* Used payment UTRs are now persisted to `bot_settings` (before: a server restart wiped the replay-protection
  set, allowing the same UTR to be reused for a second purchase).

### E — Rate limits, error masking, body size, headers
* Global: 300 req/min per verified user. Payment endpoints: 12/min. Reward spin/claim: 40/min.
  Group join/preview: 10/min. Study routes: 20 KB body cap.
* 5xx errors never send internal details (file paths, SQL errors, stack traces) to the browser.
* Security headers on every response: `X-Content-Type-Options`, `Referrer-Policy`, `Permissions-Policy`,
  `Cross-Origin-Resource-Policy`, `Cache-Control: no-store` for `/api/*`, HSTS on HTTPS.

### F — Chat at rest
* Group chat messages are encrypted with AES-256-GCM before saving to MongoDB (key = sha256 of `CHAT_ENC_KEY`
  env var, falls back to `BOT_TOKEN`; set `CHAT_ENC_KEY` in production). Old plaintext rows still decrypt
  correctly (the `open()` helper passes through strings that don't start with `enc1:`).
* User-entered text is stripped of control characters and bidi-override characters (used to disguise content
  or spoof sender names).
* Owner's Telegram ID removed from `GET /api/config` response.

### H — Bot token leak in channel image URL (critical)
`POST /api/force-join/check` returned the channel photo as `photoUrl: "https://api.telegram.org/file/bot<TOKEN>/..."`.
Anyone who opened the app and looked at the network tab (or at the JSON response in a browser DevTools) could read
the full bot token from that URL. With the token an attacker could send messages as the bot, access chats, delete
content, block users, and take over the bot entirely.
Fix: the token-containing URL is now stored only in the server-side cache under `_photoUrl` (never serialised to JSON).
The API returns `/api/channel-photo?id=<chatId>` instead. A new proxy endpoint fetches the image bytes from Telegram
server-side and streams them back with a strict content-type check; only `image/(jpeg|png|gif|webp)` bytes pass
through. The bot token never leaves the server.

### G — Internal API
* `security.INTERNAL_TOKEN`: a 24-byte random secret generated at startup and held in `process.env`. The bot
  uses this header to call its own API (e.g. `/api/refer/record`). Calls without the token and from a
  non-loopback address are rejected.

New files: `security.js`.

## Update 10: image cards on Free / Premium / Saved + daily motivation
* Home "All" stays bento tiles. **Free, Premium and Saved** now show the classic cards WITH the batch image
  (the app's original `_batchCard`: image, heart, premium badge, lock overlay, Buy / Free Redeem / View Demo), 2 per row.
* **Aaj ka motivation** card on Home: `public/quotes.js` holds 97 original lines (not attributed to anyone).
  One line per IST day, the same for every student, chosen automatically by the date; every line is shown once
  before any repeats and it rolls over at 00:00 IST. To add lines just append strings to the array.

## Update 9: Study > Timer layout broken (page turned into a row)
The dark Timer mode used the page class `st-dark`, which already existed in `study.css` as the *dark card* component
(`flex-direction:row; background:ink ...`). It matched `#page-study` and turned the whole page into a row: the header
sat on the left and the content was pushed off the right edge. Renamed the page class to `st-timer-dark`
(the card component keeps `.st-dark`). A CSS audit now confirms that none of the state classes added to body / pages
match an unrelated component rule.

## Update 8: pages now follow the design boards (not just the colours)
The earlier "Focus" theme only re-coloured the old layout. These pages were rebuilt to match the design file:
* **Home** (`home-ui.js`, `home-ui.css`): header (profile · Namaste · streak chip · bell), headline "Aaj kya padhna hai, CA Inter?",
  "Today's goal" card (ring = % of today's study target; title + "Open lecture" = the chapter you opened last),
  search icon + chips (All / Free / Premium / Saved), bento batch tiles (1 big + 2 small, alternating), lime "Spin & earn" strip with
  the live access timer. Every old batch feature is kept inside the tiles: save (heart), lock, Buy, Free Redeem, View Demo,
  reward-access timer, draft badge, % done. Old Home ids are kept (hidden) so no old code breaks.
* **Chapters page:** small label above a big title, dark progress card (% · "X of Y lectures"), 01/02 pastel number tiles.
  Same header style on Subjects / Units / Lectures pages.
* **Lectures / Notes popup:** big dark "Lectures" and mint "Notes" cards, design card states, one full-width button
  "Send 3 lectures to bot" (label follows what you picked).
* **Spin & Earn:** header with label + access timer pill, "Watch an ad" row, "Dost ko invite karo" card (code + Copy).
* **Admin panel:** dashboard first (big Add Lecture tile, 2x2 Batch/Subject/Chapter/Unit, Manage rows), a tile opens the
  original form with a back arrow. Tiles the admin has no permission for are not shown. Old tabs stay in the DOM.
* **Study > Timer** is dark focus mode like the design.
Intentional differences from the boards: a heart (save) on tiles, a "Saved" chip, no batch cover image on tiles,
the dock is Home / Study / Rewards / Profile (the app has no Library page).

## Update 7: chat layout, reply, support button
* **Messenger layout for group chat:** header + messages fill the screen and the write box is pinned to the bottom
  (it used to float in the middle). The page title and main tabs are hidden in chat to save room.
* **Keyboard:** while any text field is focused (`body.kb-open`, set app-wide by `rewards-ui.js`) the bottom dock is hidden,
  so it no longer rides up above the keyboard. Send no longer steals focus, so the keyboard stays open between messages.
* **Reply:** swipe a message sideways (either direction, 56px) or tap it and choose Reply. The reply bar shows above the box;
  the sent message shows a quote (tap it to jump to the original). Backend: `POST /groups/:id/messages` accepts `replyTo`
  (same-group, non-deleted, non-system messages only) and stores a snapshot of author + first 100 chars.
* **Tag:** tap a sender's name to insert `@Name`; `@tags` are highlighted.
* **Floating support (💬) button** is hidden on the Study and Profile tabs (Profile has "Contact support"). To remove it
  everywhere, delete the `#contactBtn` block in `index.html`.

## Update 6: remaining pages (new look applied everywhere)
* **Bottom nav** is now Home | Study | Rewards | Profile. Rewards = the old Access / Refer / Earn pages behind one tab with a
  segmented switch at the top of each (pages + logic unchanged; the old three nav buttons stay in the DOM, hidden, because
  `switchNavTab()` toggles them by id). The access status dot moved onto the Rewards tab.
* **Ads paused (moderation) mode** is respected: Rewards then opens Refer only, the switch is hidden and Profile hides "Access".
* **Profile page (new)** takes the Admin button and the theme toggle out of the Home topbar (same DOM nodes + ids, just moved).
* **Admin panel:** tabs became a 3-column tile grid (+ Lecture highlighted), rounded 28px sheet, new inputs/buttons.
* **Spin wheel / Access / Refer / forms / popups** restyled via `theme-focus.css`; text on accent2 backgrounds flips with the theme.
* New file: `public/rewards-ui.js`.

## Update 5: invisible text in the Study tab
`#page-study button{color:inherit}` outranked every component class (an #id beats classes), so active tabs, Start/Save
buttons, chips etc. got dark text on dark fills. The default is now wrapped in `:where()` (zero specificity), so each
component's own colour wins. Needs a WebView that supports `:where()` (Chrome/WebView 88+, Safari 14+).

## Update 4: the bot's video limits now apply to multi-select
The bot allows at most **3 lecture videos in a chat at once** (a 4th deletes the oldest immediately; owner exempt) and
**10 videos/day** (owner / admins with "bypass" exempt). Notes (documents) are not counted. Without handling this,
selecting 10 lectures would have deleted 7 of them instantly and used up the daily quota.
* Picker: the 4th lecture can't be selected ("Select first 3"), notes stay unlimited, owner is exempt.
* `/api/lectures/send` checks before building anything: videos > 3 -> 400 `too_many_videos`; more than today's remaining
  quota -> 400 `daily_limit`; and returns `replaces` (old videos in the chat that would be removed) so the app asks
  "N purane lecture video hat jayenge. Continue?" before opening the bot. A bulk-batch lecture counts as all its videos.
* `server.js` passes the real `MAX_ACTIVE_VIDEOS` / `DAILY_VIDEO_LIMIT` to the route (`courseRoutes.setLimits`) and
  exposes them in `/api/config`, so changing the constants in one place updates everything.

## Update 3: lectures not reaching the bot / notes opening a URL
Root cause: lecture and notes values are stored as a **bare code** (`RbZUHU`) or a legacy t.me link (the app's own
`openLecLink()` handles both). The new multi-select only understood full `https://t.me/...` links, so bare codes were
rejected by the server ("unsupported link") and bare-code notes were treated as external URLs and opened directly.
Fix: server and picker now accept bare codes, t.me / telegram.me links (with or without `https://`, any bot name),
use the bot's lookup order (stored file first, then a `B...` bulk batch), and external notes open through `openLecLink`.
Skipped items are logged as `[lectures/send] user <id> skipped: [...]` and the app shows a specific message.

## Update 2
* **Chat fixes:** the message box was rebuilt every 4s poll (typed text vanished), it sat behind the bottom nav,
  and load errors were silent. Now: the box is only rebuilt when your "can I write?" state changes, it sits above
  the nav, and an error message is shown if the chat can't load.
* **New look ("Focus")** via `public/theme-focus.css` (loaded last): cream/ink/lime tokens for light + dark,
  pastel bento batch tiles, segmented tabs, floating dock navigation, rounded rows, chapter progress bars,
  and a "Today's study" card on Home (daily target ring from the Study backend).
  Light (cream) is now the default for people who never picked a theme. To turn the new look off, delete the
  `<link href="/theme-focus.css">` line in `public/index.html`.

## New files
| File | What it is |
|---|---|
| `models/Study.js` | MongoDB models: profile, subjects, tasks, sessions, groups, group chat |
| `routes/study.js` | Backend for `/api/study/*` (timer, live room, stats, groups, roles, chat) |
| `public/study.js` | Study tab UI: timer, plan (target / subjects / to-do), stats |
| `public/study-social.js` | Groups, Global Room, group timers + chat, admin/co-admin management |
| `public/study.css` | Study tab styles (uses the app's existing theme variables) |
| `public/theme-focus.css` | The new visual theme (tokens + component overrides) |
| `public/lecture-picker.js/.css` | Lectures / Notes big buttons + multi-select popup |

## Changed files
* `server.js`: mounts `/api/study`, `studyRoutes.setBot(bot)`, group invite deep link `?start=grp_<CODE>`,
  and shutdown now saves running study timers before exit.
* `routes/course.js`: new `POST /api/lectures/send` (+ bot username cache).
* `public/index.html`: 5th nav tab "Study", `#page-study`, `switchNavTab('study')` hook,
  lecture rows replaced by `_lecPickerHtml(...)` (3 call sites), asset tags.

## How it works
**Multi-send.** The popup posts `{batchId, items:[{lectureId,type}]}` to `/api/lectures/send`.
The server re-checks premium access, resolves each lecture/notes link to its stored Telegram file, packs them
into a temporary bulk batch (`user_id = ms_<id>`, purged after 24h) and returns ONE `t.me/<bot>?start=BS...` link.
The bot's existing batch delivery sends everything (daily limit, 6h auto-delete, ban check unchanged).
Notes that are not Telegram links (e.g. Drive) open directly instead.

**Study timer.** The app sends a heartbeat every 30s. The server counts only *focus* time (breaks / pauses are
ignored), keeps live users in memory and saves a `StudySession` when the timer stops (or no heartbeat for 2 min).
Study days use IST. Sessions under 30s are discarded.

**Groups.** Roles: Admin (creator) > Co-admin (max 3) > Member. Co-admin can delete messages, pin, mute, remove
members and change chat settings. Only Admin can appoint co-admins, rename, change goal, delete the group.
A moderator can only act on someone of lower rank. Chat is polled every 4s, messages auto-delete after 30 days.
Group invite link: `https://t.me/<bot>?start=grp_<CODE>` -> bot sends a "Join Study Group" Mini App button.

## Deploy checklist
1. No new npm packages. No new env vars needed (`BOT_TOKEN`, `WEB_URL`, `MONGO_URI` already used).
   Optional: `BOT_USERNAME` (otherwise read from `bot.getMe()` at startup).
2. Deploy as ONE Node process. Live timers are in memory, so don't run several instances behind a load balancer.
3. First start creates the MongoDB collections and indexes automatically (incl. the 30-day chat TTL).
4. Open the app once in Telegram and test: start a timer, create a group, join with a second account.

## Known limits
* Global Room has no chat (spam risk); only live timers + today's leaderboard.
* A crash (not a normal restart/deploy) loses the running session's unsaved time.
* Deleted chat messages disappear for other people on their next full reload (incremental polling only adds new ones).
