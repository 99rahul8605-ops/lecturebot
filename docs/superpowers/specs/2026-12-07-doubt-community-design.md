# Study Tab Doubt Community — Design Spec

**Date:** 2026-12-07
**Target:** EduBot Telegram Mini App (`#page-study`) + Express/MongoDB/Telegram Bot backend (`node:20-alpine`)

## 1. Intent & Goals
Add a peer **Doubt Community** inside the Study tab so students can:
1. Post a doubt (title/question text, optional subject tag, optional photo).
2. Answer doubts in comments using written text and/or an image.
3. Like doubt posts (idempotent per-user toggle).
4. Mark their own doubt as **Solved** (and reopen if needed).
5. Report abusive/spam posts or comments so admins receive an instant Telegram notification and can take moderation action (**Ignore**, **Delete Post/Comment**, **Suspend from Doubts**, or **Ban User** from the app).

### Non-Goals
- No rich HTML/Markdown rendering in user posts or comments (plain escaped text only — eliminates stored XSS).
- No multi-image galleries per post/comment (max 1 image per doubt and 1 image per comment).
- No local disk persistence or raw image blobs stored in MongoDB.

## 2. Storage & Security Architecture

### 2.1 Zero-Disk, Low-MongoDB Image Storage (Telegram Storage Channel)
- **Destination channel:** Strictly uses dedicated `process.env.DOUBT_STORAGE_CHANNEL_ID` (never falls back to lecture `STORAGE_CHANNEL_ID`, keeping lecture storage and student doubt uploads completely separate). If `DOUBT_STORAGE_CHANNEL_ID` is unset, text doubts/comments/likes/reports continue working and image uploads return HTTP 503 with a clear admin-configuration message.
- **Upload flow (`POST /api/study/doubts/upload`):**
  1. **Auth & Moderation Check:** Requires verified `x-tg-init-data` (`security.getTgUser`), rejects banned users (`isBanned`) and doubt-suspended users (`doubtSuspendedUntil > now`).
  2. **Rate & Quota Limits:**
     - Rate limit: max 6 uploads per 60s per user.
     - Daily quota: max 10 image uploads per IST day per user (tracked on `StudyProfile` or `StudyDoubt` + `StudyDoubtComment` counts).
     - Raw payload limit: `2.5 MB` JSON body max on `/api/study/doubts/upload` (mounted before the global `20 KB` `/api/study` body limiter in `server.js`; all other `/api/study/*` routes stay capped at `20 KB`).
  3. **Strict Image Sanitization (`Jimp`):**
     - Strip base64 `data:image/...;base64,` prefix (allow only `image/jpeg`, `image/png`, `image/gif`, `image/bmp` MIME prefix if present; reject `image/svg+xml`, `text/html`, etc.).
     - Decode bytes (max `2 * 1024 * 1024` decoded bytes) and verify magic bytes (`FF D8 FF` JPEG, `89 50 4E 47` PNG, `47 49 46 38` GIF, `42 4D` BMP). Reject anything else with `400`.
     - Load into `Jimp.read(buf)` — rejects corrupted/polyglot non-images; resize proportionally if `width > 1200 || height > 1200` (`scaleToFit`); re-encode as clean JPEG (`quality: 82`) via `getBuffer("image/jpeg")`. This strips all EXIF metadata, comments, and embedded payloads.
  4. **Telegram Upload:**
     - Send clean JPEG buffer via `bot.sendPhoto(channelId, jpegBuf, { caption: ... })`.
     - Extract Telegram `file_id` and `message_id` (`channelMsgId`).
     - Return `{ mediaToken }` or `{ fileId, channelMsgId }`? **Security:** Never accept arbitrary client-supplied `file_id`s when creating a doubt/comment. Issue a short-lived HMAC-signed `mediaToken` binding `{ userId, fileId, channelMsgId, exp }` so a user can only attach an image they legitimately uploaded via `/doubts/upload`.

### 2.2 Authenticated/Signed Media Delivery (`GET /api/study/doubts/media/:id`)
- Browser `<img>` tags cannot send `x-tg-init-data` headers, and exposing `https://api.telegram.org/file/bot<TOKEN>/...` would leak `BOT_TOKEN`.
- When returning doubts/comments, the server generates a short-lived HMAC-signed URL:
  `/api/study/doubts/media/<fileId>?exp=<unixSec>&sig=<hmacHex>` (valid for 2 hours, signed with `HMAC-SHA256` using server secret + `timingSafeEqual`).
- The endpoint validates `exp` and `sig` (no `BOT_TOKEN` ever leaves the server), calls `bot.getFileLink(fileId)` server-side, streams/fetches the JPEG bytes, and responds with:
  - `Content-Type: image/jpeg`
  - `X-Content-Type-Options: nosniff`
  - `Content-Disposition: inline`
  - `Cache-Control: private, max-age=3600`

### 2.3 Text & Anti-Spam Hardening
- Every text input (`title`, `body`, `subject`, `comment.text`, `report.reason`) passes through `security.cleanText()`, whitespace normalization, and strict length caps (`title`: 140, `body`: 1500, `subject`: 40, `comment.text`: 1000, `report.detail`: 300).
- Daily user quotas (IST day): max **6 doubts/day**, max **25 comments/day**, max **10 image uploads/day**.
- Cooldowns: 15s between doubt posts, 5s between comments.
- User identity: only `authorName` (from `StudyProfile` / Telegram `first_name`), opaque `authorHandle` (`security.memberHandle`), and `mine: boolean` are returned to normal students — raw Telegram `userId` is exposed ONLY to Owner/Admins for moderation.

## 3. Data Models (`models/StudyDoubt.js`)
1. **`StudyDoubt`**:
   - `authorId` (String, indexed), `authorName` (String), `subject` (String, max 40, default `"General"`), `title` (String, max 140, required), `body` (String, max 1500, default `""`),
   - `image`: `{ fileId: String, channelMsgId: Number }` (nullable),
   - `likes`: `[String]` (array of `userId`s, indexed or checked via `$addToSet`/`$pull`), `likeCount` (Number, default 0), `commentCount` (Number, default 0),
   - `solved` (Boolean, default false, indexed), `solvedAt` (Date, default null),
   - `deleted` (Boolean, default false, indexed), `deletedBy` (String, default `""`),
   - `createdAt`, `updatedAt` (timestamps).
2. **`StudyDoubtComment`**:
   - `doubtId` (ObjectId, indexed), `authorId` (String, indexed), `authorName` (String),
   - `text` (String, max 1000, default `""`), `image`: `{ fileId: String, channelMsgId: Number }` (nullable),
   - `deleted` (Boolean, default false), `deletedBy` (String, default `""`),
   - `createdAt`, `updatedAt`.
3. **`StudyDoubtReport`**:
   - `targetType` (`"doubt"` | `"comment"`), `doubtId` (ObjectId, indexed), `commentId` (ObjectId, default null),
   - `targetAuthorId` (String), `targetAuthorName` (String), `targetPreview` (String, max 240), `targetFileId` (String, default `""`),
   - `reporterId` (String), `reporterName` (String),
   - `reason` (enum: `["spam", "abuse", "inappropriate", "offtopic", "other"]`), `detail` (String, max 300, default `""`),
   - `status` (enum: `["open", "ignored", "deleted", "suspended", "banned"]`, default `"open"`, indexed),
   - `resolvedBy` (String, default `""`), `resolvedAction` (String, default `""`), `resolvedAt` (Date, default null),
   - Unique compound index `{ reporterId: 1, targetType: 1, doubtId: 1, commentId: 1 }` so one user cannot report the exact same item repeatedly.
4. **`StudyProfile` additions (`models/Study.js`)**:
   - `doubtSuspendedUntil` (Date, default null)
   - `doubtSuspendReason` (String, default `""`)

## 4. Reporting & Admin Moderation
- Any non-deleted doubt or comment can be reported by any user other than its author via `POST /api/study/doubts/report`.
- On report creation:
  1. Persist `StudyDoubtReport`.
  2. Notify `OWNER_ID` (and optionally admins with `banUsers`) via Telegram Bot DM with:
     - Target type, author name + numeric ID, reporter name + ID, reason + detail, text snippet (and photo if present).
     - Inline keyboard buttons (`callback_data` <= 64 bytes):
       - `🗑️ Delete` (`dr_del_<reportId>`)
       - `⏸️ Suspend 24h` (`dr_s24_<reportId>`)
       - `⏸️ Suspend 7d` (`dr_s7d_<reportId>`)
       - `🚫 Ban User` (`dr_ban_<reportId>`)
       - `✅ Ignore` (`dr_ign_<reportId>`)
- **In-App Moderation UI (Admin/Owner only):**
  - Owner and admins (`isOwner` or `hasAdminPower('banUsers')` or `hasAdminPower('adminPanel')`) see a **Reports** filter chip with open count in the Doubts tab, showing each open report with one-tap actions: **Ignore**, **Delete**, **Suspend 24h**, **Suspend 7d**, **Ban**.
  - Owner/admins cannot be suspended or banned by sub-admins (same guard as `server.js:2487`).
  - Deleting a doubt or comment also attempts `bot.deleteMessage(storageChannelId, channelMsgId).catch(() => {})` so storage channel stays clean.

## 5. UI / Unslop Design (`public/study-doubts.js` + `public/study.css`)
- **Navigation:** Add `Doubts` (`ti-help-circle`) to `#stSeg` in `public/study.js`: `Timer | Plan | Groups | Doubts | Stats`.
- **Visual System:**
  - Uses existing Focus palette (`--bg`, `--surface`, `--surface2`, `--surface3`, `--border`, `--text`, `--text2`, `--text3`, `--accent`, `--on-accent`, `--green`, `--red`).
  - **Unslop discipline:**
    - 4px spacing scale (`gap: 8px / 12px / 16px`, card padding `16px`, inner controls `8px`/`12px` nested radius).
    - Font weights `400`, `500`, `600` (no `800`/`900` headings), sentence-case labels (no uppercase wide-tracked headers), `font-variant-numeric: tabular-nums` on like/reply counts and timestamps.
    - Tabler line icons (`16px`/`18px`) only, no emojis in UI chrome, no glowing pills or hue gradients, no exclamation marks in labels/buttons.
- **Views:**
  1. **Doubts Feed:**
     - Header row: `Doubt board` + primary `Ask doubt` button.
     - Quiet search input (`Search doubts`) + horizontal filter chips (`All`, `Open`, `Solved`, `Mine`, plus `Reports (N)` for admins).
     - Doubt cards: author avatar initial + name + relative time + subject tag + `Open` / `Solved` status chip, title + clamped body, optional clean image thumbnail (`object-fit: cover`, tap to open detail/zoom), and footer bar with Like button (count), Comments button (count), and `···` / Report / Solved / Delete actions.
  2. **Ask Doubt Sheet (`S.sheet`):**
     - Subject input/quick chips (reusing user's subjects + `General`), title input, details textarea, single image picker (`accept="image/jpeg,image/png,image/gif,image/bmp"`) with client-side preview & remove button, `Post doubt` submit button.
  3. **Doubt Detail View:**
     - Back button, full doubt text, full-width tappable image (lightbox zoom), Like button, Author-only `Mark solved` / `Reopen` toggle, `Report` button, and `Delete` (author/admin).
     - Answers/comments list (text + optional image, `Report`, `Delete` for author/admin).
     - Bottom composer: text input + image attach button (with tiny preview pill) + Send button.
  4. **Admin Reports View (when `Reports` filter active):**
     - Cards showing reported content, reason, reporter, offender, and 5 clear buttons: `Ignore`, `Delete`, `Suspend 24h`, `Suspend 7d`, `Ban`.
