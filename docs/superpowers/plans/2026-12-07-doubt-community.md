# Study Tab Doubt Community Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Build a secure, Telegram-channel-backed Doubt Community inside the Study tab with text/image posts, text/image answers, likes, author solved-marking, user reporting, Telegram admin alerts, and admin moderation actions, styled cleanly per `/unslop`.

**Architecture:** Metadata, likes, comments, and reports live in MongoDB (`models/StudyDoubt.js`) while sanitized JPEG images are stored in a dedicated Telegram Storage Channel (`DOUBT_STORAGE_CHANNEL_ID`, strictly separate from `STORAGE_CHANNEL_ID`) and streamed through an HMAC-signed backend proxy. Express routes live in a dedicated `routes/doubts.js` module wired into `routes/study.js` and `server.js` (including Telegram inline callback moderation), and the frontend lives in `public/study-doubts.js` extending `window.Study`.

**Tech Stack:** Node.js 20, Express 4, Mongoose 8, `jimp` 1.6.1, `node-telegram-bot-api`, SQLite (`sqlite-manager.js` banned users), Vanilla JS + Tabler Icons + CSS variables (`study.css`, `theme-focus.css`).

**Spec:** [2026-12-07-doubt-community-design.md](file:///r:/lecture%20bot/docs/superpowers/specs/2026-12-07-doubt-community-design.md)

## Global Constraints
- Auth on every Study/Doubt API call via `security.getTgUser` (`x-tg-init-data`); `userId` never trusted from body/params.
- Scoped `2.5 MB` body cap ONLY on `/api/study/doubts/upload`; all other `/api/study/*` routes keep `20 KB` limit in `server.js`.
- Images must pass magic-byte verification (JPEG/PNG/GIF/BMP only; reject SVG/HTML/JS/PDF) and be re-encoded through `Jimp` (max 1200px, JPEG q82) before uploading to Telegram.
- Zero `BOT_TOKEN` exposure in client URLs or JSON responses; media served via short-lived HMAC-signed URL with `X-Content-Type-Options: nosniff` and `Content-Type: image/jpeg`.
- All user-supplied strings cleaned via `security.cleanText` and HTML-escaped on render (`S.esc`).
- UI follows `/unslop`: Focus palette tokens, 4px spacing grid, sentence-case labels, weights 400–600, tabular numerals, Tabler icons 16–18px, zero emojis/glows/hue gradients/exclamation marks.

## Review Focus
1. **Polyglot / malicious image upload (SVG with `<script>`, HTML disguised as `.jpg`, corrupted binary):** `sanitizeImageUpload()` must reject non-image magic bytes and anything `Jimp.read()` fails to decode, returning HTTP 400 without touching Telegram.
2. **Forged `mediaToken` or cross-user attachment theft:** `POST /doubts` and `POST /doubts/:id/comments` must verify HMAC signature, expiration, and `token.userId === req.uid` before saving `fileId`.
3. **Oversized payload or daily storage spam:** Uploading >2 MB decoded image or exceeding daily upload/post caps (6 doubts/day, 25 comments/day, 10 uploads/day) must return HTTP 413/429 before hitting Telegram.
4. **Doubt-suspended or banned user attempting write/upload:** Both `upload` and `create doubt/comment/like` must reject users with `doubtSuspendedUntil > now` (403) or `isBanned(uid)` (403).
5. **Non-author marking solved or non-admin executing moderation:** Only the doubt author may toggle `solved`; only Owner or authorized admins may view/act on reports, and sub-admins cannot suspend/ban the Owner or other admins.

---

### Task 1: Doubt Data Models & Profile Suspension Fields

**Files:**
- Modify: `models/Study.js:21-32`
- Create: `models/StudyDoubt.js`
- Test: `tests/doubts.unit.test.js`

**Interfaces:**
- Consumes: `mongoose` from `models/Study.js`
- Produces:
  - `StudyProfile` with `doubtSuspendedUntil: Date | null`, `doubtSuspendReason: String`
  - `StudyDoubt`, `StudyDoubtComment`, `StudyDoubtReport` from `models/StudyDoubt.js`

- [ ] **Step 1: Add suspension fields to `StudyProfile` in `models/Study.js`**
  Add `doubtSuspendedUntil: { type: Date, default: null }` and `doubtSuspendReason: { type: String, default: "", maxlength: 200 }` to `StudyProfile`.

- [ ] **Step 2: Create `models/StudyDoubt.js`**
  Define `StudyDoubt`, `StudyDoubtComment`, and `StudyDoubtReport` schemas with indexes (`{ deleted: 1, createdAt: -1 }`, `{ deleted: 1, solved: 1, createdAt: -1 }`, `{ doubtId: 1, deleted: 1, createdAt: 1 }`, and unique compound report index `{ reporterId: 1, targetType: 1, doubtId: 1, commentId: 1 }` with `partialFilterExpression` or `commentId: ""` string default so uniqueness works reliably even when `commentId` is empty).

- [ ] **Step 3: Write schema & field constraint test in `tests/doubts.unit.test.js`**
  Verify `StudyProfile` has `doubtSuspendedUntil` and `StudyDoubt`, `StudyDoubtComment`, `StudyDoubtReport` compile cleanly with expected indexes and defaults.

- [ ] **Step 4: Run test**
  Run: `node --test tests/doubts.unit.test.js` (or syntax check if running in a Node-enabled environment).

---

### Task 2: Image Sanitizer, Media Token Signing & Telegram Channel Helpers

**Files:**
- Create: `lib/doubt-media.js`
- Test: `tests/doubts.unit.test.js`

**Interfaces:**
- Consumes: `jimp` (`require("jimp").Jimp`), `crypto`, `security` (`BOT_TOKEN` / `CHAT_ENC_KEY`)
- Produces:
  - `detectImageMagic(buf: Buffer) -> "jpeg" | "png" | "gif" | "bmp" | null`
  - `sanitizeImageBuffer(base64OrDataUrl: string, maxRawBytes?: number) -> Promise<Buffer>` (validates MIME prefix if data URL, checks decoded byte length `<= 2MB`, validates magic bytes, `Jimp.read`, `scaleToFit({ w: 1200, h: 1200 })` when larger, returns clean JPEG buffer)
  - `signMediaToken({ userId, fileId, channelMsgId }, ttlSec?: number) -> string`
  - `verifyMediaToken(token: string, expectedUserId: string) -> { fileId: string, channelMsgId: number | null } | null`
  - `signMediaUrl(fileId: string, ttlSec?: number) -> string` (`?exp=...&sig=...`)
  - `verifyMediaUrl(fileId: string, exp: string, sig: string) -> boolean`

- [ ] **Step 1: Write failing unit tests in `tests/doubts.unit.test.js`**
  Test:
  - `detectImageMagic` accepts JPEG/PNG/GIF/BMP magic headers and rejects `<svg>`, `<html>`, `MZ`, random bytes.
  - `sanitizeImageBuffer` rejects SVG data URL, rejects >2 MB buffer, accepts a real 2x2 PNG generated via `Jimp`, and outputs a valid JPEG buffer starting with `FF D8 FF`.
  - `signMediaToken` / `verifyMediaToken` succeeds for matching `userId`, rejects wrong `userId`, rejects tampered token, rejects expired token.
  - `signMediaUrl` / `verifyMediaUrl` validates matching `fileId`, rejects wrong `fileId` or expired `exp`.

- [ ] **Step 2: Implement `lib/doubt-media.js`**
  Implement the pure helper functions using `crypto.timingSafeEqual` for all HMAC comparisons and `Jimp` v1.6.1 API (`new Jimp(...)`, `Jimp.read(buf)`, `img.scaleToFit({ w: 1200, h: 1200 })`, `await img.getBuffer("image/jpeg", { quality: 82 })`).

- [ ] **Step 3: Run unit tests and confirm pass**
  Run: `node --test tests/doubts.unit.test.js` -> all tests pass.

---

### Task 3: Doubt Backend Routes, Quotas, Media Proxy & Moderation Service

**Files:**
- Create: `routes/doubts.js`
- Modify: `routes/study.js:18-65,751-760`
- Modify: `server.js:1103,1815,2456-2499`

**Interfaces:**
- Consumes: `models/StudyDoubt.js`, `models/Study.js`, `lib/doubt-media.js`, `security.js`, `bot` instance, moderation hooks (`isOwner`, `isAdmin`, `banUser`, `isBanned`, `ownerId`, `storageChannelId`, `webUrl`)
- Produces:
  - Express router mounted at `/api/study/doubts` (inside `routes/study.js`):
    - `GET /` — list doubts (`filter=all|open|solved|mine`, `q`, `subject`, `cursor`), returns `{ items, myQuota, isModerator, openReportCount, suspendedUntil }`
    - `POST /upload` — sanitize image via `sanitizeImageBuffer`, check daily upload quota (10/day), upload via `bot.sendPhoto`, return `{ mediaToken, previewUrl }`
    - `POST /` — create doubt (rate-limited 15s, max 6/day, optional verified `mediaToken`), return `{ doubt }`
    - `GET /media/:fileId` — verify `exp` + `sig`, fetch file via `bot.getFileLink(fileId)` server-side, stream JPEG with `nosniff` + `Content-Type: image/jpeg`
    - `GET /:id` — get single doubt + comments
    - `POST /:id/like` — toggle like atomically (`$addToSet` / `$pull`)
    - `POST /:id/solve` — author-only toggle `solved`
    - `DELETE /:id` — author or moderator soft-delete + delete Telegram channel photo if present
    - `POST /:id/comments` — add comment (text and/or verified `mediaToken`, rate-limited 5s, max 25/day)
    - `DELETE /:id/comments/:cid` — author or moderator soft-delete + delete channel photo
    - `POST /report` — create `StudyDoubtReport` (deduped), send Telegram DM to `OWNER_ID` with inline buttons
    - `GET /admin/reports` — moderator-only list of open/recent reports
    - `POST /admin/reports/:rid/action` — moderator-only `{ action: "ignore" | "delete" | "suspend24h" | "suspend7d" | "ban" }`
  - `handleReportCallback(query)` exported on `routes/doubts.js` (and re-exported via `routes/study.js`) for Telegram inline buttons `dr_ign_`, `dr_del_`, `dr_s24_`, `dr_s7d_`, `dr_ban_`.

- [ ] **Step 1: Update `server.js` body limit & wiring**
  - At `server.js:1103`: keep `20 * 1024` for `/api/study`, except allow up to `3 * 1024 * 1024` specifically on `req.method === "POST" && req.path === "/doubts/upload"`.
  - Pass moderation & storage hooks via `studyRoutes.setDoubtHooks({ ownerId: OWNER_ID, storageChannelId: Number(process.env.DOUBT_STORAGE_CHANNEL_ID || 0) || null, webUrl: WEB_URL, isOwner: (uid) => isOwner(Number(uid)), isModerator: (uid) => hasBotAdminPower(uid, "banUsers") || hasBotAdminPower(uid, "adminPanel"), canProtectAdmin: (uid) => isOwner(Number(uid)) || (courseRoutes.isAnyAdmin && courseRoutes.isAnyAdmin(uid)), isBanned: (uid) => db.bannedUser.isBanned(String(uid)), banUser: (uid, reason, by) => db.bannedUser.ban({ userId: String(uid), reason, bannedBy: String(by) }) })`.
  - In `bot.on("callback_query")` (`server.js:2456+`), route `data.startsWith("dr_")` to `studyRoutes.handleDoubtCallback(query)`.

- [ ] **Step 2: Implement `routes/doubts.js`**
  Implement all endpoints, shared `applyModerationAction({ reportId, action, actorId, actorName })` used by both the web admin endpoint and Telegram `handleReportCallback`, daily IST quota helpers, and `bot.deleteMessage` cleanup helper.

- [ ] **Step 3: Mount `routes/doubts.js` in `routes/study.js`**
  Mount `router.use("/doubts", doubtsRouter)` and forward `setBot` / `setDoubtHooks` / `handleDoubtCallback`.

- [ ] **Step 4: Add route-level integration tests in `tests/doubts.unit.test.js`**
  Test `applyModerationAction` / quota logic / auth rejection / token binding / non-author solve rejection using mocked Mongoose/bot/Express req/res objects.

---

### Task 4: Frontend Doubt Community UI (`/unslop` Pass)

**Files:**
- Modify: `public/study.js:55,68-92`
- Modify: `public/index.html:6218-6223`
- Create: `public/study-doubts.js`
- Modify: `public/study.css`

**Interfaces:**
- Consumes: `window.Study` (`S.api`, `S.esc`, `S.say`, `S.sheet`, `S.closeSheet`, `S.confirm`, `S.avatarColor`, `S.initial`, `S.ACT`, `S.go`, `S.$`), `apiFetch` for image upload
- Produces:
  - `TABS` in `public/study.js` updated with `['doubts', 'Doubts', 'ti-help-circle']`
  - `S.doubts` view & subviews (`list`, `detail`, `reports`) + `S.ACT.*` handlers in `public/study-doubts.js`
  - Scoped `.st-db-*` CSS rules in `public/study.css` adhering strictly to `/unslop` (4px grid, Focus tokens, weights 400–600, sentence case, tabular numerals, nested radii, hairline borders, zero emojis/glows/hue gradients/exclamation marks).

- [ ] **Step 1: Add `Doubts` tab to `public/study.js` and load `study-doubts.js` in `public/index.html`**
  - Update `TABS` in `public/study.js` to include `['doubts', 'Doubts', 'ti-help-circle']`.
  - Dispatch `tab === 'doubts'` (and `'doubt'` detail) in `S.go`.
  - Add `<script src="/study-doubts.js"></script>` right after `study-social.js` in `public/index.html`.

- [ ] **Step 2: Build `public/study-doubts.js`**
  Implement:
  - **Doubt list screen**: header (`Doubts` + `Ask doubt` button), search input (`Search doubts`), filter chips (`All`, `Open`, `Solved`, `Mine`, plus `Reports` chip with open count for moderators), suspended notice banner if `suspendedUntil` active, doubt cards with author, subject tag, `Open`/`Solved` status badge, title + preview body, framed thumbnail (`loading="lazy"`), Like toggle, Comments count, and detail navigation.
  - **Ask Doubt bottom sheet (`S.sheet`)**: subject picker/input, title input, body textarea, image file input (client-side preview + clear button, uploads to `/api/study/doubts/upload` as base64), submit handler.
  - **Doubt detail screen**: back button, author controls (`Mark solved` / `Reopen`, `Delete`), `Report` button, full image with tap-to-zoom lightbox overlay, Like button, comment list (each comment with text and/or image, `Report`, `Delete`), bottom reply composer (text + image attachment preview + send).
  - **Report bottom sheet**: reason radio options (`Spam`, `Abuse or harassment`, `Inappropriate content`, `Off-topic`, `Other`) + optional detail note + submit.
  - **Admin Reports queue** (when `Reports` filter is selected by moderators): list of open reports with `Ignore`, `Delete`, `Suspend 24h`, `Suspend 7d`, `Ban` actions.

- [ ] **Step 3: Add `/unslop`-compliant styles in `public/study.css`**
  Style `.st-db-*` classes using existing `--bg`, `--surface`, `--surface2`, `--surface3`, `--border`, `--text`, `--text2`, `--accent`, `--on-accent`, `--green`, `--red` tokens, 4px spacing multiples, 400–600 font weights, hairline `1px` borders, nested radii (`16px` cards, `10px` controls, `12px` media), and responsive lightbox overlay.

---

### Task 5: End-to-End Verification & Unslop Checklist Audit

**Files:**
- Check: `public/study-doubts.js`, `public/study.css`, `public/study.js`, `public/index.html`, `routes/doubts.js`, `routes/study.js`, `models/StudyDoubt.js`, `models/Study.js`, `lib/doubt-media.js`, `server.js`

- [ ] **Step 1: Verify JS syntax across all modified/created backend and frontend files**
  Verify all JS syntax parses cleanly (and run `node --test tests/doubts.unit.test.js` if Node is available; otherwise verify via static checks & inspect every route/handler).
- [ ] **Step 2: Run `/unslop` checklist against all new UI code**
  Confirm zero emojis, zero `font-weight: 700/800/900` on new `.st-db-*` headings, zero uppercase tracked labels, zero exclamation marks in UI copy, 4px grid spacing, single accent + semantic green/red only, and clean light/dark theme token usage.
- [ ] **Step 3: Security & quota audit**
  Confirm:
  - `/api/study` stays capped at `20 KB` except `POST /api/study/doubts/upload`.
  - No `BOT_TOKEN` in responses or URLs.
  - All user text passes `cleanText` + `S.esc`.
  - All admin/moderation routes enforce moderator checks and protect Owner/admins from sub-admin ban/suspend.
