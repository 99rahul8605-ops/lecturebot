/**
 * routes/doubts.js — mounted at /api/study/doubts
 *
 * Doubt Community backend:
 * - Posts & comments (text + optional sanitized JPEG image stored in DOUBT_STORAGE_CHANNEL_ID)
 * - Idempotent likes + author solved toggle
 * - User reporting with Telegram DM alerts + inline moderation buttons
 * - Admin moderation actions: ignore, delete, suspend (24h / 7d), ban
 */
const express = require("express");
const mongoose = require("mongoose");
const security = require("../security");
const { StudyProfile } = require("../models/Study");
const { StudyDoubt, StudyDoubtComment, StudyDoubtReport } = require("../models/StudyDoubt");
const {
  sanitizeImageBuffer,
  signMediaToken,
  verifyMediaToken,
  signMediaQuery,
  verifyMediaQuery,
} = require("../lib/doubt-media");

const router = express.Router();

// ── Quotas & Cooldowns ──────────────────────────────────────────────────────
const MAX_DOUBTS_PER_DAY = 6;
const MAX_COMMENTS_PER_DAY = 25;
const MAX_UPLOADS_PER_DAY = 10;
const DOUBT_COOLDOWN_MS = 15 * 1000;
const COMMENT_COOLDOWN_MS = 5 * 1000;
const VALID_REPORT_REASONS = new Set(["spam", "abuse", "inappropriate", "offtopic", "other"]);

const IST_DAY_FMT = new Intl.DateTimeFormat("en-CA", {
  timeZone: "Asia/Kolkata",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
});
const istDayKey = (d) => IST_DAY_FMT.format(d || new Date());
const istDayStart = (d) => new Date(`${istDayKey(d)}T00:00:00+05:30`);

const isId = (v) => mongoose.isValidObjectId(v) && String(v).length === 24;
const bad = (res, msg, code = 400) => res.status(code).json({ error: msg });
const wrap = (fn) => (req, res) =>
  Promise.resolve(fn(req, res)).catch((e) => {
    console.error("[doubts]", req.method, req.path, e && e.message);
    if (!res.headersSent) res.status(e.status || 500).json({ error: e.status ? e.message : "Server error" });
  });

const escHtml = (s) =>
  String(s || "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
const escRegex = (s) => String(s || "").replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

function cleanInput(s, maxLen, singleLine = false) {
  let out = security.cleanText(String(s == null ? "" : s)).replace(/\r/g, "");
  out = singleLine ? out.replace(/\s+/g, " ") : out.replace(/\n{3,}/g, "\n\n");
  return out.trim().slice(0, maxLen);
}

// ── External hooks injected from server.js via routes/study.js ──────────────
let _bot = null;
let _hooks = {
  ownerId: 0,
  storageChannelId: null, // strictly DOUBT_STORAGE_CHANNEL_ID (never lecture STORAGE_CHANNEL_ID)
  webUrl: "",
  isOwner: () => false,
  isModerator: () => false,
  canProtectAdmin: () => false,
  isBanned: () => false,
  banUser: () => {},
};

function setBot(bot) {
  _bot = bot || null;
}
function setDoubtHooks(hooks) {
  _hooks = Object.assign({}, _hooks, hooks || {});
}

// In-memory cooldown & upload anti-flood maps (capped to prevent unbounded growth)
const _lastDoubtAt = new Map();
const _lastCommentAt = new Map();
const _dailyUploads = new Map(); // `${day}:${uid}` -> count

function checkCooldown(map, uid, waitMs) {
  const now = Date.now();
  const prev = map.get(uid) || 0;
  const rem = prev + waitMs - now;
  if (rem > 0) return rem;
  map.set(uid, now);
  if (map.size > 5000) {
    for (const [k, t] of map) if (now - t > 600000) map.delete(k);
  }
  return 0;
}

function getUploadCountToday(uid) {
  return _dailyUploads.get(`${istDayKey()}:${uid}`) || 0;
}
function bumpUploadCountToday(uid) {
  const day = istDayKey();
  const key = `${day}:${uid}`;
  _dailyUploads.set(key, (_dailyUploads.get(key) || 0) + 1);
  if (_dailyUploads.size > 5000) {
    for (const k of _dailyUploads.keys()) if (!k.startsWith(day + ":")) _dailyUploads.delete(k);
  }
}

// ── Auth & Moderation Guards ────────────────────────────────────────────────
function auth(req, res, next) {
  const u = security.getTgUser(req);
  if (!u) return res.status(401).json({ error: "Unauthorized" });
  req.uid = String(u.id);
  req.tgName = cleanInput(u.first_name || u.username || "Student", 30, true) || "Student";
  next();
}

const isModUser = (uid) => !!(_hooks.isOwner(uid) || _hooks.isModerator(uid));

async function ensureWriteAllowed(req, res) {
  if (_hooks.isBanned(req.uid)) {
    bad(res, "Your account is banned from using this app.", 403);
    return null;
  }
  const prof = await StudyProfile.findOneAndUpdate(
    { userId: req.uid },
    { $setOnInsert: { userId: req.uid }, $set: { name: req.tgName } },
    { upsert: true, new: true }
  ).lean();

  if (prof && prof.doubtSuspendedUntil && new Date(prof.doubtSuspendedUntil).getTime() > Date.now() && !isModUser(req.uid)) {
    const until = new Date(prof.doubtSuspendedUntil).toLocaleString("en-IN", {
      timeZone: "Asia/Kolkata",
      day: "numeric",
      month: "short",
      hour: "numeric",
      minute: "2-digit",
    });
    bad(res, `Doubt posting is suspended until ${until}${prof.doubtSuspendReason ? ` (${prof.doubtSuspendReason})` : ""}.`, 403);
    return null;
  }
  return prof;
}

const uploadRateLimiter = security.rateLimit({
  name: "doubt-upload",
  windowMs: 60 * 1000,
  max: 6,
  message: "Too many image uploads. Please wait a minute.",
});

// ── Media & Channel Helpers ─────────────────────────────────────────────────
function mediaUrlFor(img) {
  if (!img || !img.fileId) return null;
  return `/api/study/doubts/media/${encodeURIComponent(img.fileId)}?${signMediaQuery(img.fileId)}`;
}

async function deleteChannelPhoto(img) {
  if (!img || !img.channelMsgId || !_bot || !_hooks.storageChannelId) return;
  try {
    await _bot.deleteMessage(_hooks.storageChannelId, img.channelMsgId);
  } catch (_) {}
}

function doubtView(d, viewerUid, isMod) {
  const likes = Array.isArray(d.likes) ? d.likes : [];
  return {
    id: String(d._id),
    authorName: d.authorName || "Student",
    authorHandle: security.memberHandle("doubts", d.authorId),
    mine: String(d.authorId) === String(viewerUid),
    ...(isMod ? { authorId: String(d.authorId) } : {}),
    subject: d.subject || "General",
    title: d.title || "",
    body: d.body || "",
    imageUrl: mediaUrlFor(d.image),
    likeCount: Number(d.likeCount || likes.length || 0),
    liked: likes.includes(String(viewerUid)),
    commentCount: Number(d.commentCount || 0),
    solved: !!d.solved,
    solvedAt: d.solvedAt || null,
    createdAt: d.createdAt,
  };
}

function commentView(c, viewerUid, isMod) {
  return {
    id: String(c._id),
    doubtId: String(c.doubtId),
    authorName: c.authorName || "Student",
    authorHandle: security.memberHandle("doubts", c.authorId),
    mine: String(c.authorId) === String(viewerUid),
    ...(isMod ? { authorId: String(c.authorId) } : {}),
    text: c.text || "",
    imageUrl: mediaUrlFor(c.image),
    createdAt: c.createdAt,
  };
}

// ── Moderation Action (shared by Web Admin UI & Telegram Inline Callback) ───
async function applyModerationAction({ reportId, action, actorId, actorName }) {
  if (!isId(reportId)) throw Object.assign(new Error("Invalid report id"), { status: 400 });
  if (!["ignore", "delete", "suspend24h", "suspend7d", "ban"].includes(action)) {
    throw Object.assign(new Error("Invalid moderation action"), { status: 400 });
  }

  const report = await StudyDoubtReport.findById(reportId);
  if (!report) throw Object.assign(new Error("Report not found"), { status: 404 });

  const targetUid = String(report.targetAuthorId);
  const actorIsOwner = _hooks.isOwner(actorId);
  const needsUserPenalty = action === "suspend24h" || action === "suspend7d" || action === "ban";
  if (needsUserPenalty && !actorIsOwner && _hooks.canProtectAdmin(targetUid)) {
    throw Object.assign(new Error("Admin accounts can only be moderated by the owner"), { status: 403 });
  }
  if (needsUserPenalty && _hooks.isOwner(targetUid)) {
    throw Object.assign(new Error("Owner account cannot be suspended or banned"), { status: 403 });
  }

  let deletedTarget = false;
  if (action !== "ignore") {
    if (report.targetType === "doubt") {
      const doubt = await StudyDoubt.findById(report.doubtId);
      if (doubt && !doubt.deleted) {
        doubt.deleted = true;
        doubt.deletedBy = String(actorId);
        await doubt.save();
        deletedTarget = true;
        deleteChannelPhoto(doubt.image).catch(() => {});
        const comments = await StudyDoubtComment.find({ doubtId: doubt._id, deleted: false }).lean();
        if (comments.length) {
          await StudyDoubtComment.updateMany({ doubtId: doubt._id, deleted: false }, { $set: { deleted: true, deletedBy: String(actorId) } });
          for (const c of comments) deleteChannelPhoto(c.image).catch(() => {});
        }
      }
    } else if (report.targetType === "comment" && isId(report.commentId)) {
      const comment = await StudyDoubtComment.findById(report.commentId);
      if (comment && !comment.deleted) {
        comment.deleted = true;
        comment.deletedBy = String(actorId);
        await comment.save();
        deletedTarget = true;
        deleteChannelPhoto(comment.image).catch(() => {});
        await StudyDoubt.updateOne({ _id: comment.doubtId, commentCount: { $gt: 0 } }, { $inc: { commentCount: -1 } });
      }
    }
  }

  let status = "ignored";
  let label = "Ignored";
  if (action === "delete") {
    status = "deleted";
    label = deletedTarget ? "Post deleted" : "Already deleted";
  } else if (action === "suspend24h" || action === "suspend7d") {
    const hours = action === "suspend24h" ? 24 : 24 * 7;
    const until = new Date(Date.now() + hours * 3600 * 1000);
    await StudyProfile.findOneAndUpdate(
      { userId: targetUid },
      {
        $setOnInsert: { userId: targetUid },
        $set: {
          doubtSuspendedUntil: until,
          doubtSuspendReason: `Community moderation (${report.reason})`,
        },
      },
      { upsert: true }
    );
    status = "suspended";
    label = hours === 24 ? "Suspended 24h + content removed" : "Suspended 7 days + content removed";
    if (_bot && /^\d+$/.test(targetUid)) {
      _bot
        .sendMessage(
          Number(targetUid),
          `⚠️ Your Doubt Community access has been suspended for ${hours === 24 ? "24 hours" : "7 days"} due to a ${report.reason} report.`
        )
        .catch(() => {});
    }
  } else if (action === "ban") {
    _hooks.banUser(targetUid, `Doubt Community moderation (${report.reason})`, String(actorId));
    status = "banned";
    label = "User banned + content removed";
    if (_bot && /^\d+$/.test(targetUid)) {
      _bot
        .sendMessage(Number(targetUid), "🚫 You have been banned from using this bot due to a community violation.")
        .catch(() => {});
    }
  }

  const now = new Date();
  report.status = status;
  report.resolvedBy = String(actorId);
  report.resolvedAction = `${action} by ${actorName || actorId}`;
  report.resolvedAt = now;
  await report.save();

  // Close any sibling open reports on the exact same deleted target
  if (action !== "ignore") {
    await StudyDoubtReport.updateMany(
      {
        _id: { $ne: report._id },
        status: "open",
        targetType: report.targetType,
        doubtId: report.doubtId,
        commentId: report.commentId || "",
      },
      {
        $set: {
          status,
          resolvedBy: String(actorId),
          resolvedAction: `${action} (resolved via sibling report)`,
          resolvedAt: now,
        },
      }
    );
  }

  return { ok: true, status, label, reportId: String(report._id) };
}

async function handleReportCallback(query) {
  if (!_bot) return false;
  const data = String(query && query.data ? query.data : "");
  const m = /^dr_(ign|del|s24|s7d|ban)_([a-f0-9]{24})$/.exec(data);
  if (!m) return false;

  const actorId = String(query.from && query.from.id ? query.from.id : "");
  const actorName = cleanInput((query.from && (query.from.first_name || query.from.username)) || "Admin", 30, true);
  if (!isModUser(actorId)) {
    await _bot.answerCallbackQuery(query.id, { text: "Not authorized" }).catch(() => {});
    return true;
  }

  const actionMap = { ign: "ignore", del: "delete", s24: "suspend24h", s7d: "suspend7d", ban: "ban" };
  const action = actionMap[m[1]];
  const reportId = m[2];
  const chatId = query.message && query.message.chat && query.message.chat.id;
  const msgId = query.message && query.message.message_id;

  try {
    const res = await applyModerationAction({ reportId, action, actorId, actorName });
    const suffix = `\n\n✅ <b>${escHtml(res.label)}</b> by ${escHtml(actorName)}`;
    if (chatId && msgId) {
      if (query.message.caption != null) {
        await _bot
          .editMessageCaption(`${query.message.caption}${suffix}`, {
            chat_id: chatId,
            message_id: msgId,
            parse_mode: "HTML",
            reply_markup: { inline_keyboard: [] },
          })
          .catch(() => {});
      } else {
        await _bot
          .editMessageText(`${query.message.text || ""}${suffix}`, {
            chat_id: chatId,
            message_id: msgId,
            parse_mode: "HTML",
            reply_markup: { inline_keyboard: [] },
          })
          .catch(() => {});
      }
    }
    await _bot.answerCallbackQuery(query.id, { text: res.label }).catch(() => {});
  } catch (err) {
    await _bot.answerCallbackQuery(query.id, { text: err.message || "Action failed" }).catch(() => {});
  }
  return true;
}

async function notifyAdminsOfReport(report, targetImage) {
  if (!_bot || !_hooks.ownerId) return;
  const rid = String(report._id);
  const text =
    `🚩 <b>Doubt Community Report</b>\n` +
    `• Type: <b>${escHtml(report.targetType)}</b>\n` +
    `• Reason: <b>${escHtml(report.reason)}</b>${report.detail ? ` — ${escHtml(report.detail)}` : ""}\n` +
    `• Author: ${escHtml(report.targetAuthorName)} (<code>${escHtml(report.targetAuthorId)}</code>)\n` +
    `• Reporter: ${escHtml(report.reporterName)} (<code>${escHtml(report.reporterId)}</code>)\n` +
    `• Content: ${escHtml(report.targetPreview || "[image only]")}`;

  const keyboard = {
    inline_keyboard: [
      [
        { text: "🗑️ Delete", callback_data: `dr_del_${rid}` },
        { text: "⏸️ Suspend 24h", callback_data: `dr_s24_${rid}` },
      ],
      [
        { text: "⏸️ Suspend 7d", callback_data: `dr_s7d_${rid}` },
        { text: "🚫 Ban User", callback_data: `dr_ban_${rid}` },
      ],
      [{ text: "✅ Ignore", callback_data: `dr_ign_${rid}` }],
    ],
  };

  try {
    if (targetImage && targetImage.fileId) {
      await _bot.sendPhoto(_hooks.ownerId, targetImage.fileId, {
        caption: text.slice(0, 1020),
        parse_mode: "HTML",
        reply_markup: keyboard,
      });
    } else {
      await _bot.sendMessage(_hooks.ownerId, text, {
        parse_mode: "HTML",
        reply_markup: keyboard,
      });
    }
  } catch (e) {
    console.error("[doubts] admin report DM failed:", e && e.message);
  }
}

// ═══════════════════════════════════════════════════════════════════════════
// ROUTES
// ═══════════════════════════════════════════════════════════════════════════

// Signed image stream (never exposes BOT_TOKEN to browser)
router.get("/media/:fileId", wrap(async (req, res) => {
  const fileId = String(req.params.fileId || "");
  if (!/^[A-Za-z0-9_-]{10,200}$/.test(fileId)) return bad(res, "Invalid media id");
  if (!verifyMediaQuery(fileId, req.query.exp, req.query.sig)) return bad(res, "Media link expired or invalid", 403);
  if (!_bot || typeof _bot.getFileLink !== "function") return bad(res, "Media service unavailable", 503);

  const tgUrl = await _bot.getFileLink(fileId);
  const upstream = await fetch(tgUrl);
  if (!upstream.ok) return bad(res, "Media unavailable", 404);
  const arrBuf = await upstream.arrayBuffer();

  res.set({
    "Content-Type": "image/jpeg",
    "Content-Disposition": "inline",
    "X-Content-Type-Options": "nosniff",
    "Cache-Control": "private, max-age=3600",
  });
  res.send(Buffer.from(arrBuf));
}));

// Sanitize & store image in dedicated DOUBT_STORAGE_CHANNEL_ID
router.post("/upload", auth, uploadRateLimiter, wrap(async (req, res) => {
  const prof = await ensureWriteAllowed(req, res);
  if (!prof) return;

  if (!_bot || !_hooks.storageChannelId) {
    return bad(res, "Doubt image channel is not configured (DOUBT_STORAGE_CHANNEL_ID).", 503);
  }
  if (!isModUser(req.uid) && getUploadCountToday(req.uid) >= MAX_UPLOADS_PER_DAY) {
    return bad(res, `Daily image upload limit (${MAX_UPLOADS_PER_DAY}) reached. Try again tomorrow.`, 429);
  }

  const rawImage = req.body && req.body.image;
  if (!rawImage) return bad(res, "No image provided");

  const jpegBuf = await sanitizeImageBuffer(rawImage);
  const sent = await _bot.sendPhoto(
    _hooks.storageChannelId,
    jpegBuf,
    { caption: `Doubt media • user ${req.uid}` },
    { filename: "doubt.jpg", contentType: "image/jpeg" }
  );
  const photos = Array.isArray(sent && sent.photo) ? sent.photo : [];
  const best = photos[photos.length - 1];
  if (!best || !best.file_id) return bad(res, "Could not store image", 502);

  bumpUploadCountToday(req.uid);
  const mediaToken = signMediaToken({
    userId: req.uid,
    fileId: best.file_id,
    channelMsgId: sent.message_id || null,
  });
  res.json({
    mediaToken,
    previewUrl: mediaUrlFor({ fileId: best.file_id }),
  });
}));

// List doubts
router.get("/", auth, wrap(async (req, res) => {
  const mod = isModUser(req.uid);
  const filter = String(req.query.filter || "all");
  const subject = cleanInput(req.query.subject || "", 40, true);
  const q = cleanInput(req.query.q || "", 80, true);
  const before = req.query.before ? new Date(String(req.query.before)) : null;

  const query = { deleted: false };
  if (filter === "open") query.solved = false;
  else if (filter === "solved") query.solved = true;
  else if (filter === "mine") query.authorId = req.uid;
  if (subject && subject.toLowerCase() !== "all") query.subject = subject;
  if (q) {
    const rx = new RegExp(escRegex(q), "i");
    query.$or = [{ title: rx }, { body: rx }, { subject: rx }];
  }
  if (before && !Number.isNaN(before.getTime())) query.createdAt = { $lt: before };

  const dayStart = istDayStart();
  const [rows, prof, doubtsToday, openReportCount] = await Promise.all([
    StudyDoubt.find(query).sort({ createdAt: -1 }).limit(21).lean(),
    StudyProfile.findOne({ userId: req.uid }).lean(),
    StudyDoubt.countDocuments({ authorId: req.uid, createdAt: { $gte: dayStart } }),
    mod ? StudyDoubtReport.countDocuments({ status: "open" }) : Promise.resolve(0),
  ]);

  const hasMore = rows.length > 20;
  const items = rows.slice(0, 20).map((d) => doubtView(d, req.uid, mod));
  const suspendedUntil =
    prof && prof.doubtSuspendedUntil && new Date(prof.doubtSuspendedUntil).getTime() > Date.now()
      ? prof.doubtSuspendedUntil
      : null;

  res.json({
    items,
    hasMore,
    isModerator: mod,
    openReportCount,
    suspendedUntil,
    suspendReason: suspendedUntil ? prof.doubtSuspendReason || "" : "",
    imageUploadsEnabled: !!(_bot && _hooks.storageChannelId),
    myQuota: {
      doubtsToday,
      maxDoubts: MAX_DOUBTS_PER_DAY,
      uploadsToday: getUploadCountToday(req.uid),
      maxUploads: MAX_UPLOADS_PER_DAY,
    },
  });
}));

// Create a doubt
router.post("/", auth, wrap(async (req, res) => {
  const prof = await ensureWriteAllowed(req, res);
  if (!prof) return;

  const title = cleanInput(req.body && req.body.title, 140, true);
  const body = cleanInput(req.body && req.body.body, 1500, false);
  const subject = cleanInput((req.body && req.body.subject) || "General", 40, true) || "General";
  const mediaToken = req.body && req.body.mediaToken ? String(req.body.mediaToken) : "";

  if (title.length < 3) return bad(res, "Please enter a clear doubt title (at least 3 characters)");

  let image = null;
  if (mediaToken) {
    const verified = verifyMediaToken(mediaToken, req.uid);
    if (!verified) return bad(res, "Invalid or expired image upload. Please re-attach the image.");
    image = verified;
  }

  if (!isModUser(req.uid)) {
    const wait = checkCooldown(_lastDoubtAt, req.uid, DOUBT_COOLDOWN_MS);
    if (wait > 0) return bad(res, `Please wait ${Math.ceil(wait / 1000)}s before posting another doubt.`, 429);

    const todayCount = await StudyDoubt.countDocuments({ authorId: req.uid, createdAt: { $gte: istDayStart() } });
    if (todayCount >= MAX_DOUBTS_PER_DAY) {
      return bad(res, `Daily limit of ${MAX_DOUBTS_PER_DAY} doubts reached. Try again tomorrow.`, 429);
    }
  }

  const created = await StudyDoubt.create({
    authorId: req.uid,
    authorName: prof.name || req.tgName,
    subject,
    title,
    body,
    image,
  });

  res.status(201).json({ doubt: doubtView(created.toObject(), req.uid, isModUser(req.uid)) });
}));

// Admin moderation queue (placed BEFORE /:id so "admin" is never treated as an id)
router.get("/admin/reports", auth, wrap(async (req, res) => {
  if (!isModUser(req.uid)) return bad(res, "Moderators only", 403);
  const status = String(req.query.status || "open");
  const filter = status === "all" ? {} : { status: "open" };
  const rows = await StudyDoubtReport.find(filter).sort({ createdAt: -1 }).limit(50).lean();
  res.json({
    items: rows.map((r) => ({
      id: String(r._id),
      targetType: r.targetType,
      doubtId: String(r.doubtId),
      commentId: r.commentId || "",
      targetAuthorId: r.targetAuthorId,
      targetAuthorName: r.targetAuthorName,
      targetPreview: r.targetPreview,
      targetImageUrl: r.targetFileId ? mediaUrlFor({ fileId: r.targetFileId }) : null,
      reporterId: r.reporterId,
      reporterName: r.reporterName,
      reason: r.reason,
      detail: r.detail,
      status: r.status,
      resolvedAction: r.resolvedAction || "",
      createdAt: r.createdAt,
    })),
  });
}));

router.post("/admin/reports/:rid/action", auth, wrap(async (req, res) => {
  if (!isModUser(req.uid)) return bad(res, "Moderators only", 403);
  const action = String((req.body && req.body.action) || "");
  const result = await applyModerationAction({
    reportId: req.params.rid,
    action,
    actorId: req.uid,
    actorName: req.tgName,
  });
  res.json(result);
}));

// Report a doubt or comment
router.post("/report", auth, wrap(async (req, res) => {
  const prof = await ensureWriteAllowed(req, res);
  if (!prof) return;

  const targetType = String((req.body && req.body.targetType) || "");
  const doubtId = String((req.body && req.body.doubtId) || "");
  const commentId = req.body && req.body.commentId ? String(req.body.commentId) : "";
  const reason = VALID_REPORT_REASONS.has(String(req.body && req.body.reason))
    ? String(req.body.reason)
    : "other";
  const detail = cleanInput(req.body && req.body.detail, 300, true);

  if (!["doubt", "comment"].includes(targetType) || !isId(doubtId)) return bad(res, "Invalid report target");
  if (targetType === "comment" && !isId(commentId)) return bad(res, "Invalid comment id");

  let targetAuthorId = "";
  let targetAuthorName = "Student";
  let targetPreview = "";
  let targetImage = null;

  if (targetType === "doubt") {
    const doubt = await StudyDoubt.findOne({ _id: doubtId, deleted: false }).lean();
    if (!doubt) return bad(res, "Doubt not found", 404);
    targetAuthorId = String(doubt.authorId);
    targetAuthorName = doubt.authorName || "Student";
    targetPreview = `${doubt.title}${doubt.body ? " — " + doubt.body : ""}`.slice(0, 240);
    targetImage = doubt.image || null;
  } else {
    const comment = await StudyDoubtComment.findOne({ _id: commentId, doubtId, deleted: false }).lean();
    if (!comment) return bad(res, "Comment not found", 404);
    targetAuthorId = String(comment.authorId);
    targetAuthorName = comment.authorName || "Student";
    targetPreview = (comment.text || "").slice(0, 240);
    targetImage = comment.image || null;
  }

  if (targetAuthorId === req.uid) return bad(res, "You cannot report your own post");

  let report;
  try {
    report = await StudyDoubtReport.create({
      targetType,
      doubtId,
      commentId: targetType === "comment" ? commentId : "",
      targetAuthorId,
      targetAuthorName,
      targetPreview,
      targetFileId: targetImage && targetImage.fileId ? targetImage.fileId : "",
      reporterId: req.uid,
      reporterName: prof.name || req.tgName,
      reason,
      detail,
    });
  } catch (err) {
    if (err && err.code === 11000) return bad(res, "You have already reported this item", 409);
    throw err;
  }

  notifyAdminsOfReport(report, targetImage).catch(() => {});
  res.status(201).json({ ok: true, reportId: String(report._id) });
}));

// Single doubt + comments
router.get("/:id", auth, wrap(async (req, res) => {
  if (!isId(req.params.id)) return bad(res, "Invalid doubt id");
  const mod = isModUser(req.uid);
  const doubt = await StudyDoubt.findOne({ _id: req.params.id, deleted: false }).lean();
  if (!doubt) return bad(res, "Doubt not found", 404);

  const comments = await StudyDoubtComment.find({ doubtId: doubt._id, deleted: false })
    .sort({ createdAt: 1 })
    .limit(100)
    .lean();

  res.json({
    doubt: doubtView(doubt, req.uid, mod),
    comments: comments.map((c) => commentView(c, req.uid, mod)),
  });
}));

// Like / Unlike toggle
router.post("/:id/like", auth, wrap(async (req, res) => {
  if (!isId(req.params.id)) return bad(res, "Invalid doubt id");
  if (_hooks.isBanned(req.uid)) return bad(res, "Account banned", 403);

  const existing = await StudyDoubt.findOne({ _id: req.params.id, deleted: false }).select("likes").lean();
  if (!existing) return bad(res, "Doubt not found", 404);

  const alreadyLiked = Array.isArray(existing.likes) && existing.likes.includes(req.uid);
  let updated;
  if (alreadyLiked) {
    updated = await StudyDoubt.findOneAndUpdate(
      { _id: req.params.id, deleted: false, likes: req.uid },
      { $pull: { likes: req.uid }, $inc: { likeCount: -1 } },
      { new: true }
    ).lean();
  } else {
    updated = await StudyDoubt.findOneAndUpdate(
      { _id: req.params.id, deleted: false, likes: { $ne: req.uid } },
      { $addToSet: { likes: req.uid }, $inc: { likeCount: 1 } },
      { new: true }
    ).lean();
  }
  const finalDoc = updated || (await StudyDoubt.findById(req.params.id).lean());
  const likes = Array.isArray(finalDoc && finalDoc.likes) ? finalDoc.likes : [];
  if (finalDoc && finalDoc.likeCount !== likes.length) {
    await StudyDoubt.updateOne({ _id: finalDoc._id }, { $set: { likeCount: likes.length } });
  }
  res.json({ liked: likes.includes(req.uid), likeCount: likes.length });
}));

// Mark solved / reopen (author only)
router.post("/:id/solve", auth, wrap(async (req, res) => {
  if (!isId(req.params.id)) return bad(res, "Invalid doubt id");
  const doubt = await StudyDoubt.findOne({ _id: req.params.id, deleted: false });
  if (!doubt) return bad(res, "Doubt not found", 404);
  if (String(doubt.authorId) !== req.uid) return bad(res, "Only the doubt author can mark this solved", 403);

  doubt.solved = !doubt.solved;
  doubt.solvedAt = doubt.solved ? new Date() : null;
  await doubt.save();
  res.json({ solved: doubt.solved, solvedAt: doubt.solvedAt });
}));

// Delete doubt (author or moderator)
router.delete("/:id", auth, wrap(async (req, res) => {
  if (!isId(req.params.id)) return bad(res, "Invalid doubt id");
  const doubt = await StudyDoubt.findOne({ _id: req.params.id, deleted: false });
  if (!doubt) return bad(res, "Doubt not found", 404);

  const mod = isModUser(req.uid);
  if (String(doubt.authorId) !== req.uid && !mod) return bad(res, "Not allowed", 403);

  doubt.deleted = true;
  doubt.deletedBy = req.uid;
  await doubt.save();
  deleteChannelPhoto(doubt.image).catch(() => {});

  const comments = await StudyDoubtComment.find({ doubtId: doubt._id, deleted: false }).lean();
  if (comments.length) {
    await StudyDoubtComment.updateMany({ doubtId: doubt._id, deleted: false }, { $set: { deleted: true, deletedBy: req.uid } });
    for (const c of comments) deleteChannelPhoto(c.image).catch(() => {});
  }
  await StudyDoubtReport.updateMany(
    { doubtId: doubt._id, status: "open" },
    { $set: { status: "deleted", resolvedBy: req.uid, resolvedAction: "deleted by author/mod", resolvedAt: new Date() } }
  );
  res.json({ ok: true });
}));

// Add comment (written text and/or sanitized image)
router.post("/:id/comments", auth, wrap(async (req, res) => {
  if (!isId(req.params.id)) return bad(res, "Invalid doubt id");
  const prof = await ensureWriteAllowed(req, res);
  if (!prof) return;

  const doubt = await StudyDoubt.findOne({ _id: req.params.id, deleted: false }).lean();
  if (!doubt) return bad(res, "Doubt not found", 404);

  const text = cleanInput(req.body && req.body.text, 1000, false);
  const mediaToken = req.body && req.body.mediaToken ? String(req.body.mediaToken) : "";

  let image = null;
  if (mediaToken) {
    const verified = verifyMediaToken(mediaToken, req.uid);
    if (!verified) return bad(res, "Invalid or expired image upload. Please re-attach the image.");
    image = verified;
  }
  if (!text && !image) return bad(res, "Write an answer or attach an image");

  if (!isModUser(req.uid)) {
    const wait = checkCooldown(_lastCommentAt, req.uid, COMMENT_COOLDOWN_MS);
    if (wait > 0) return bad(res, `Please wait ${Math.ceil(wait / 1000)}s before commenting again.`, 429);

    const todayComments = await StudyDoubtComment.countDocuments({ authorId: req.uid, createdAt: { $gte: istDayStart() } });
    if (todayComments >= MAX_COMMENTS_PER_DAY) {
      return bad(res, `Daily limit of ${MAX_COMMENTS_PER_DAY} answers reached.`, 429);
    }
  }

  const created = await StudyDoubtComment.create({
    doubtId: doubt._id,
    authorId: req.uid,
    authorName: prof.name || req.tgName,
    text,
    image,
  });
  await StudyDoubt.updateOne({ _id: doubt._id }, { $inc: { commentCount: 1 } });

  res.status(201).json({ comment: commentView(created.toObject(), req.uid, isModUser(req.uid)) });
}));

// Delete comment (author or moderator)
router.delete("/:id/comments/:cid", auth, wrap(async (req, res) => {
  if (!isId(req.params.id) || !isId(req.params.cid)) return bad(res, "Invalid id");
  const comment = await StudyDoubtComment.findOne({ _id: req.params.cid, doubtId: req.params.id, deleted: false });
  if (!comment) return bad(res, "Comment not found", 404);

  const mod = isModUser(req.uid);
  if (String(comment.authorId) !== req.uid && !mod) return bad(res, "Not allowed", 403);

  comment.deleted = true;
  comment.deletedBy = req.uid;
  await comment.save();
  deleteChannelPhoto(comment.image).catch(() => {});

  await StudyDoubt.updateOne({ _id: comment.doubtId, commentCount: { $gt: 0 } }, { $inc: { commentCount: -1 } });
  await StudyDoubtReport.updateMany(
    { doubtId: comment.doubtId, commentId: String(comment._id), status: "open" },
    { $set: { status: "deleted", resolvedBy: req.uid, resolvedAction: "deleted by author/mod", resolvedAt: new Date() } }
  );
  res.json({ ok: true });
}));

module.exports = router;
module.exports.setBot = setBot;
module.exports.setDoubtHooks = setDoubtHooks;
module.exports.handleReportCallback = handleReportCallback;
module.exports._test = { applyModerationAction, cleanInput, istDayKey };
