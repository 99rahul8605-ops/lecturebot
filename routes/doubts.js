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
const { StudyDoubt, StudyDoubtComment, StudyDoubtReport, StudyDoubtFollow } = require("../models/StudyDoubt");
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
const MAX_FOLLOWING = 500;
const DOUBT_COOLDOWN_MS = 15 * 1000;
const COMMENT_COOLDOWN_MS = 5 * 1000;
const SOLVE_POINTS = 10;
const AVATAR_TTL_MS = 24 * 60 * 60 * 1000;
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
  isBanMod: () => false,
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

// Per-entity async mutex queues to serialize concurrent votes, accepts, solves, and point adjustments.
const _opLocks = new Map();
function withEntityLock(key, fn) {
  const prev = _opLocks.get(key) || Promise.resolve();
  const next = prev.catch(() => {}).then(fn);
  const cleanup = next.finally(() => {
    if (_opLocks.get(key) === cleanup) _opLocks.delete(key);
  });
  _opLocks.set(key, cleanup);
  return next;
}

// ── Auth & Moderation Guards ────────────────────────────────────────────────
function auth(req, res, next) {
  const u = security.getTgUser(req);
  if (!u) return res.status(401).json({ error: "Unauthorized" });
  req.uid = String(u.id);
  if (_hooks.isBanned(req.uid)) return bad(res, "Your account is banned from using this app.", 403);
  req.tgName = cleanInput(u.first_name || u.username || "Student", 30, true) || "Student";
  next();
}

const isModUser = (uid) => !!(_hooks.isOwner(uid) || _hooks.isModerator(uid));

async function ensureNotSuspended(req, res) {
  if (_hooks.isBanned(req.uid)) {
    bad(res, "Your account is banned from using this app.", 403);
    return false;
  }
  if (isModUser(req.uid)) return true;
  const prof = await StudyProfile.findOne({ userId: req.uid }).select("doubtSuspendedUntil doubtSuspendReason").lean();
  if (prof && prof.doubtSuspendedUntil && new Date(prof.doubtSuspendedUntil).getTime() > Date.now()) {
    const until = new Date(prof.doubtSuspendedUntil).toLocaleString("en-IN", {
      timeZone: "Asia/Kolkata",
      day: "numeric",
      month: "short",
      hour: "numeric",
      minute: "2-digit",
    });
    bad(res, `Doubt access is suspended until ${until}${prof.doubtSuspendReason ? ` (${prof.doubtSuspendReason})` : ""}.`, 403);
    return false;
  }
  return true;
}

async function ensureWriteAllowed(req, res) {
  if (_hooks.isBanned(req.uid)) {
    bad(res, "Your account is banned from using this app.", 403);
    return null;
  }
  const myHandle = security.memberHandle("doubts", req.uid);
  const prof = await StudyProfile.findOneAndUpdate(
    { userId: req.uid },
    { $setOnInsert: { userId: req.uid }, $set: { name: req.tgName, doubtHandle: myHandle } },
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
  if (!prof.avatarCheckedAt || Date.now() - new Date(prof.avatarCheckedAt).getTime() > AVATAR_TTL_MS) {
    scheduleAvatarRefresh(req.uid);
  }
  return prof;
}

// ── Profile Avatars & Solver Points ─────────────────────────────────────────
const _avatarSyncInFlight = new Set();

function scheduleAvatarRefresh(uid) {
  const s = String(uid || "");
  if (!_bot || typeof _bot.getUserProfilePhotos !== "function" || !/^\d+$/.test(s) || _avatarSyncInFlight.has(s)) return;
  _avatarSyncInFlight.add(s);
  Promise.resolve()
    .then(() => _bot.getUserProfilePhotos(Number(s), { limit: 1 }))
    .then((res) => {
      const firstSet = res && Array.isArray(res.photos) && res.photos[0];
      const pick = Array.isArray(firstSet) && firstSet.length ? firstSet[0] : null;
      const fileId = pick && pick.file_id ? String(pick.file_id) : "";
      return StudyProfile.updateOne(
        { userId: s },
        { $set: { avatarFileId: fileId, avatarCheckedAt: new Date() } }
      );
    })
    .catch(() => StudyProfile.updateOne({ userId: s }, { $set: { avatarCheckedAt: new Date() } }).catch(() => {}))
    .finally(() => { _avatarSyncInFlight.delete(s); });
}

async function loadAvatarMap(userIds) {
  const uniq = [...new Set((userIds || []).map((x) => String(x || "")).filter(Boolean))];
  const map = new Map();
  if (!uniq.length) return map;
  const rows = await StudyProfile.find({ userId: { $in: uniq } })
    .select("userId avatarFileId avatarCheckedAt doubtHandle")
    .lean();
  const byId = new Map(rows.map((r) => [String(r.userId), r]));
  const now = Date.now();
  for (const uid of uniq) {
    const r = byId.get(uid);
    if (r && r.avatarFileId) map.set(uid, mediaUrlFor({ fileId: r.avatarFileId }));
    if (r && !r.doubtHandle) {
      StudyProfile.updateOne({ userId: uid }, { $set: { doubtHandle: security.memberHandle("doubts", uid) } }).catch(() => {});
    }
    if (!r || !r.avatarCheckedAt || now - new Date(r.avatarCheckedAt).getTime() > AVATAR_TTL_MS) {
      scheduleAvatarRefresh(uid);
    }
  }
  return map;
}

async function loadFollowingSet(viewerUid, candidateAuthorIds) {
  const targets = [...new Set((candidateAuthorIds || []).map((x) => String(x || "")).filter((id) => id && id !== String(viewerUid)))];
  const set = new Set();
  if (!targets.length) return set;
  const rows = await StudyDoubtFollow.find({ followerId: String(viewerUid), targetId: { $in: targets } })
    .select("targetId")
    .lean();
  for (const r of rows) set.add(String(r.targetId));
  return set;
}

const followRateLimiter = security.rateLimit({
  name: "doubt-follow",
  windowMs: 60 * 1000,
  max: 30,
  message: "Too many follow requests. Please wait a minute.",
});

const dmRateLimiter = security.rateLimit({
  name: "doubt-dm",
  windowMs: 60 * 1000,
  max: 12,
  message: "Too many DM downloads. Please wait a minute.",
});

async function resolveUserByHandle(handle) {
  const h = String(handle || "").trim().toLowerCase();
  if (!/^[a-f0-9]{16}$/.test(h)) return null;
  let prof = await StudyProfile.findOne({ doubtHandle: h }).lean();
  if (prof) return prof;
  // Backfill fallback for older profiles that haven't logged in since doubtHandle was added
  const recentDoubt = await StudyDoubt.findOne({ deleted: false }).sort({ createdAt: -1 }).select("authorId").lean();
  if (recentDoubt && security.memberHandle("doubts", recentDoubt.authorId) === h) {
    prof = await StudyProfile.findOneAndUpdate(
      { userId: String(recentDoubt.authorId) },
      { $setOnInsert: { userId: String(recentDoubt.authorId) }, $set: { doubtHandle: h } },
      { upsert: true, new: true }
    ).lean();
    return prof;
  }
  return null;
}

async function toggleFollowUser(followerId, targetId) {
  const fId = String(followerId || "");
  const tId = String(targetId || "");
  if (!fId || !tId) throw Object.assign(new Error("Invalid user"), { status: 400 });
  if (fId === tId) throw Object.assign(new Error("You cannot follow yourself"), { status: 400 });

  const existing = await StudyDoubtFollow.findOne({ followerId: fId, targetId: tId }).lean();
  let following = false;
  if (existing) {
    const del = await StudyDoubtFollow.deleteOne({ _id: existing._id });
    if (del && del.deletedCount > 0) {
      await Promise.all([
        StudyProfile.updateOne({ userId: tId, followerCount: { $gt: 0 } }, { $inc: { followerCount: -1 } }),
        StudyProfile.updateOne({ userId: fId, followingCount: { $gt: 0 } }, { $inc: { followingCount: -1 } }),
      ]);
    }
    following = false;
  } else {
    const count = await StudyDoubtFollow.countDocuments({ followerId: fId });
    if (count >= MAX_FOLLOWING) {
      throw Object.assign(new Error(`Following limit (${MAX_FOLLOWING}) reached`), { status: 400 });
    }
    try {
      await StudyDoubtFollow.create({ followerId: fId, targetId: tId });
      await Promise.all([
        StudyProfile.updateOne({ userId: tId }, { $setOnInsert: { userId: tId }, $inc: { followerCount: 1 } }, { upsert: true }),
        StudyProfile.updateOne({ userId: fId }, { $setOnInsert: { userId: fId }, $inc: { followingCount: 1 } }, { upsert: true }),
      ]);
    } catch (err) {
      if (!err || err.code !== 11000) throw err;
    }
    following = true;
  }
  const targetProf = await StudyProfile.findOne({ userId: tId }).select("followerCount").lean();
  return { following, followerCount: Number((targetProf && targetProf.followerCount) || 0) };
}

async function adjustSolverPoints(userId, pointsDelta, solvedDelta) {
  if (!userId || (!pointsDelta && !solvedDelta)) return;
  return withEntityLock(`solver:${String(userId)}`, async () => {
    const prof = await StudyProfile.findOneAndUpdate(
      { userId: String(userId) },
      {
        $setOnInsert: { userId: String(userId) },
        $inc: { doubtPoints: pointsDelta, doubtsSolvedCount: solvedDelta },
      },
      { upsert: true, new: true }
    );
    if (prof && (prof.doubtPoints < 0 || prof.doubtsSolvedCount < 0)) {
      await StudyProfile.updateOne(
        { _id: prof._id },
        {
          $set: {
            doubtPoints: Math.max(0, prof.doubtPoints || 0),
            doubtsSolvedCount: Math.max(0, prof.doubtsSolvedCount || 0),
          },
        }
      );
    }
  });
}

async function revokeDoubtSolutionReward(doubt) {
  if (!doubt) return;
  const prevUid = doubt.rewardedUserId ? String(doubt.rewardedUserId) : "";
  if (prevUid) {
    await adjustSolverPoints(prevUid, -SOLVE_POINTS, -1);
    doubt.rewardedUserId = "";
  }
  if (doubt.acceptedCommentId) {
    doubt.acceptedCommentId = null;
    await StudyDoubtComment.updateMany({ doubtId: doubt._id, isSolution: true }, { $set: { isSolution: false } });
  }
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

function doubtView(d, viewerUid, isMod, avatarMap, followingSet) {
  const likes = Array.isArray(d.likes) ? d.likes : [];
  const authorStr = String(d.authorId);
  const viewerStr = String(viewerUid);
  const postType = d.postType || "doubt";
  const rawOpts = postType === "poll" && Array.isArray(d.pollOptions) ? d.pollOptions : [];
  let myVote = null;
  let totalVotes = 0;
  const pollOptions = rawOpts.map((o, idx) => {
    const votes = Array.isArray(o.votes) ? o.votes : [];
    const voted = votes.includes(viewerStr);
    if (voted) myVote = idx;
    const count = votes.length || Number(o.voteCount || 0);
    totalVotes += count;
    return { index: idx, text: o.text || "", voteCount: count, voted };
  });
  return {
    id: String(d._id),
    postType,
    authorName: d.authorName || "Student",
    authorHandle: security.memberHandle("doubts", d.authorId),
    authorAvatarUrl: avatarMap ? avatarMap.get(authorStr) || null : null,
    following: followingSet ? followingSet.has(authorStr) : false,
    mine: authorStr === viewerStr,
    ...(isMod ? { authorId: authorStr } : {}),
    subject: d.subject || "General",
    title: d.title || "",
    body: d.body || "",
    imageUrl: mediaUrlFor(d.image),
    pollOptions,
    totalVotes,
    myVote,
    likeCount: Number(d.likeCount || likes.length || 0),
    liked: likes.includes(viewerStr),
    commentCount: Number(d.commentCount || 0),
    solved: postType === "doubt" ? !!d.solved : false,
    solvedAt: d.solvedAt || null,
    acceptedCommentId: d.acceptedCommentId ? String(d.acceptedCommentId) : null,
    createdAt: d.createdAt,
  };
}

function commentView(c, viewerUid, isMod, avatarMap, followingSet) {
  const authorStr = String(c.authorId);
  const hasReply = c.replyTo && c.replyTo.commentId;
  return {
    id: String(c._id),
    doubtId: String(c.doubtId),
    authorName: c.authorName || "Student",
    authorHandle: security.memberHandle("doubts", c.authorId),
    authorAvatarUrl: avatarMap ? avatarMap.get(authorStr) || null : null,
    following: followingSet ? followingSet.has(authorStr) : false,
    mine: authorStr === String(viewerUid),
    ...(isMod ? { authorId: authorStr } : {}),
    text: c.text || "",
    imageUrl: mediaUrlFor(c.image),
    replyTo: hasReply
      ? {
          commentId: String(c.replyTo.commentId),
          authorName: c.replyTo.authorName || "Student",
          authorHandle: c.replyTo.authorHandle || "",
          text: c.replyTo.text || "",
        }
      : null,
    isSolution: !!c.isSolution,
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
  if (action === "ban" && !actorIsOwner && !_hooks.isBanMod(actorId)) {
    throw Object.assign(new Error("Ban permission is required to permanently ban users"), { status: 403 });
  }
  const needsUserPenalty = action === "suspend24h" || action === "suspend7d" || action === "ban";
  if (needsUserPenalty && !actorIsOwner && _hooks.canProtectAdmin(targetUid)) {
    throw Object.assign(new Error("Admin accounts can only be moderated by the owner"), { status: 403 });
  }
  if (needsUserPenalty && _hooks.isOwner(targetUid)) {
    throw Object.assign(new Error("Owner account cannot be suspended or banned"), { status: 403 });
  }

  let deletedTarget = false;
  if (action !== "ignore") {
    await withEntityLock(`doubt:${String(report.doubtId)}`, async () => {
      if (report.targetType === "doubt") {
        const doubt = await StudyDoubt.findById(report.doubtId);
        if (doubt && !doubt.deleted) {
          await revokeDoubtSolutionReward(doubt);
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
          if (comment.isSolution) {
            const parentDoubt = await StudyDoubt.findById(comment.doubtId);
            if (parentDoubt && String(parentDoubt.acceptedCommentId || "") === String(comment._id)) {
              await revokeDoubtSolutionReward(parentDoubt);
              parentDoubt.solved = false;
              parentDoubt.solvedAt = null;
              await parentDoubt.save();
            }
            comment.isSolution = false;
          }
          comment.deleted = true;
          comment.deletedBy = String(actorId);
          await comment.save();
          deletedTarget = true;
          deleteChannelPhoto(comment.image).catch(() => {});
          await StudyDoubt.updateOne({ _id: comment.doubtId, commentCount: { $gt: 0 } }, { $inc: { commentCount: -1 } });
        }
      }
    });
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
        const baseCaption = escHtml(String(query.message.caption || "").slice(0, 860));
        await _bot
          .editMessageCaption(`${baseCaption}${suffix}`, {
            chat_id: chatId,
            message_id: msgId,
            parse_mode: "HTML",
            reply_markup: { inline_keyboard: [] },
          })
          .catch(() => {});
      } else {
        const baseText = escHtml(String(query.message.text || "").slice(0, 3600));
        await _bot
          .editMessageText(`${baseText}${suffix}`, {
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
  const rawDetail = String(report.detail || "").slice(0, 150);
  const rawPreview = String(report.targetPreview || "[image only]").slice(0, 320);
  const text =
    `🚩 <b>Doubt Community Report</b>\n` +
    `• Type: <b>${escHtml(report.targetType)}</b>\n` +
    `• Reason: <b>${escHtml(report.reason)}</b>${rawDetail ? ` — ${escHtml(rawDetail)}` : ""}\n` +
    `• Author: ${escHtml(String(report.targetAuthorName || "").slice(0, 40))} (<code>${escHtml(report.targetAuthorId)}</code>)\n` +
    `• Reporter: ${escHtml(String(report.reporterName || "").slice(0, 40))} (<code>${escHtml(report.reporterId)}</code>)\n` +
    `• Content: ${escHtml(rawPreview)}`;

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
        caption: text,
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

  const [deletedDoubt, deletedComment] = await Promise.all([
    StudyDoubt.exists({ "image.fileId": fileId, deleted: true }),
    StudyDoubtComment.exists({ "image.fileId": fileId, deleted: true }),
  ]);
  if (deletedDoubt || deletedComment) return bad(res, "Media unavailable", 404);

  const tgUrl = await _bot.getFileLink(fileId);
  const upstream = await fetch(tgUrl, { signal: AbortSignal.timeout(10000) });
  if (!upstream.ok) return bad(res, "Media unavailable", 404);
  const arrBuf = await upstream.arrayBuffer();
  if (arrBuf.byteLength > 5 * 1024 * 1024) return bad(res, "Media too large", 502);

  res.set({
    "Content-Type": "image/jpeg",
    "Content-Disposition": "inline",
    "X-Content-Type-Options": "nosniff",
    "Cache-Control": "private, max-age=300",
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
  const andClauses = [];
  const legacyDoubtFilter = { $or: [{ postType: "doubt" }, { postType: { $exists: false } }, { postType: null }] };
  if (filter === "open") {
    andClauses.push(legacyDoubtFilter);
    query.solved = false;
  } else if (filter === "solved") {
    andClauses.push(legacyDoubtFilter);
    query.solved = true;
  } else if (filter === "doubts") {
    andClauses.push(legacyDoubtFilter);
  } else if (filter === "polls") {
    query.postType = "poll";
  } else if (filter === "posts") {
    query.postType = "post";
  } else if (filter === "mine") {
    query.authorId = req.uid;
  } else if (filter === "following") {
    const follows = await StudyDoubtFollow.find({ followerId: req.uid }).select("targetId").lean();
    const targetIds = follows.map((f) => String(f.targetId));
    if (!targetIds.length) {
      return res.json({
        items: [],
        hasMore: false,
        isModerator: mod,
        openReportCount: mod ? await StudyDoubtReport.countDocuments({ status: "open" }) : 0,
        suspendedUntil: null,
        suspendReason: "",
        imageUploadsEnabled: !!(_bot && _hooks.storageChannelId),
        myQuota: { doubtsToday: 0, maxDoubts: MAX_DOUBTS_PER_DAY, uploadsToday: getUploadCountToday(req.uid), maxUploads: MAX_UPLOADS_PER_DAY },
      });
    }
    query.authorId = { $in: targetIds };
  }
  if (subject && subject.toLowerCase() !== "all") query.subject = subject;
  if (q) {
    const rx = new RegExp(escRegex(q), "i");
    andClauses.push({ $or: [{ title: rx }, { body: rx }, { subject: rx }] });
  }
  if (andClauses.length) query.$and = andClauses;
  if (before && !Number.isNaN(before.getTime())) query.createdAt = { $lt: before };

  const dayStart = istDayStart();
  const [rows, prof, doubtsToday, openReportCount] = await Promise.all([
    StudyDoubt.find(query).sort({ createdAt: -1 }).limit(21).lean(),
    StudyProfile.findOne({ userId: req.uid }).lean(),
    StudyDoubt.countDocuments({ authorId: req.uid, createdAt: { $gte: dayStart } }),
    mod ? StudyDoubtReport.countDocuments({ status: "open" }) : Promise.resolve(0),
  ]);

  const pageRows = rows.slice(0, 20);
  const authorIds = pageRows.map((d) => d.authorId);
  const [avatarMap, followingSet] = await Promise.all([
    loadAvatarMap(authorIds),
    loadFollowingSet(req.uid, authorIds),
  ]);
  const hasMore = rows.length > 20;
  const items = pageRows.map((d) => doubtView(d, req.uid, mod, avatarMap, followingSet));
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

// Create a community entry (doubt, general post, or poll)
router.post("/", auth, wrap(async (req, res) => {
  const prof = await ensureWriteAllowed(req, res);
  if (!prof) return;

  const rawType = String((req.body && req.body.postType) || "doubt").toLowerCase();
  const postType = ["doubt", "post", "poll"].includes(rawType) ? rawType : "doubt";
  const title = cleanInput(req.body && req.body.title, 140, true);
  const body = cleanInput(req.body && req.body.body, 1500, false);
  const subject = cleanInput((req.body && req.body.subject) || "General", 40, true) || "General";
  const mediaToken = req.body && req.body.mediaToken ? String(req.body.mediaToken) : "";

  if (title.length < 3) return bad(res, "Please enter a clear title (at least 3 characters)");

  let pollOptions = [];
  if (postType === "poll") {
    const rawOpts = Array.isArray(req.body && req.body.pollOptions) ? req.body.pollOptions : [];
    const seen = new Set();
    for (const rawOpt of rawOpts) {
      const optText = cleanInput(rawOpt, 80, true);
      if (optText && !seen.has(optText.toLowerCase())) {
        seen.add(optText.toLowerCase());
        pollOptions.push({ text: optText, votes: [], voteCount: 0 });
      }
      if (pollOptions.length >= 5) break;
    }
    if (pollOptions.length < 2) return bad(res, "Please add at least 2 distinct poll options");
  }

  let image = null;
  if (mediaToken) {
    const verified = verifyMediaToken(mediaToken, req.uid);
    if (!verified) return bad(res, "Invalid or expired image upload. Please re-attach the image.");
    image = verified;
  }

  if (!isModUser(req.uid)) {
    const wait = checkCooldown(_lastDoubtAt, req.uid, DOUBT_COOLDOWN_MS);
    if (wait > 0) return bad(res, `Please wait ${Math.ceil(wait / 1000)}s before posting again.`, 429);

    const todayCount = await StudyDoubt.countDocuments({ authorId: req.uid, createdAt: { $gte: istDayStart() } });
    if (todayCount >= MAX_DOUBTS_PER_DAY) {
      return bad(res, `Daily limit of ${MAX_DOUBTS_PER_DAY} posts reached. Try again tomorrow.`, 429);
    }
  }

  const created = await StudyDoubt.create({
    authorId: req.uid,
    authorName: prof.name || req.tgName,
    postType,
    subject,
    title,
    body,
    image,
    pollOptions,
  });

  const avatarMap = await loadAvatarMap([req.uid]);
  res.status(201).json({ doubt: doubtView(created.toObject(), req.uid, isModUser(req.uid), avatarMap) });
}));

// Solver Rank Board (placed BEFORE /:id)
router.get("/leaderboard", auth, wrap(async (req, res) => {
  const [topRows, myProf] = await Promise.all([
    StudyProfile.find({ doubtPoints: { $gt: 0 } })
      .sort({ doubtPoints: -1, doubtsSolvedCount: -1, updatedAt: 1 })
      .limit(25)
      .select("userId name avatarFileId doubtPoints doubtsSolvedCount")
      .lean(),
    StudyProfile.findOneAndUpdate(
      { userId: req.uid },
      { $setOnInsert: { userId: req.uid }, $set: { name: req.tgName } },
      { upsert: true, new: true }
    ).lean(),
  ]);

  const allUserIds = topRows.map((r) => r.userId).concat([req.uid]);
  const [avatarMap, followingSet] = await Promise.all([
    loadAvatarMap(allUserIds),
    loadFollowingSet(req.uid, topRows.map((r) => r.userId)),
  ]);
  const items = topRows.map((r, i) => ({
    rank: i + 1,
    handle: security.memberHandle("doubts", r.userId),
    name: r.name || "Student",
    avatarUrl: avatarMap.get(String(r.userId)) || null,
    points: Number(r.doubtPoints || 0),
    solvedCount: Number(r.doubtsSolvedCount || 0),
    following: followingSet.has(String(r.userId)),
    mine: String(r.userId) === req.uid,
  }));

  const myPts = Number((myProf && myProf.doubtPoints) || 0);
  const mySolved = Number((myProf && myProf.doubtsSolvedCount) || 0);
  let myRank = null;
  if (myPts > 0) {
    const ahead = await StudyProfile.countDocuments({
      $or: [
        { doubtPoints: { $gt: myPts } },
        { doubtPoints: myPts, doubtsSolvedCount: { $gt: mySolved } },
      ],
    });
    myRank = ahead + 1;
  }

  res.json({
    pointsPerSolve: SOLVE_POINTS,
    items,
    me: {
      rank: myRank,
      handle: security.memberHandle("doubts", req.uid),
      name: (myProf && myProf.name) || req.tgName,
      avatarUrl: avatarMap.get(req.uid) || null,
      points: myPts,
      solvedCount: mySolved,
      followerCount: Number((myProf && myProf.followerCount) || 0),
      followingCount: Number((myProf && myProf.followingCount) || 0),
    },
  });
}));

// Student mini profile (by opaque handle — never exposes raw Telegram ID)
router.get("/users/:handle", auth, wrap(async (req, res) => {
  const target = await resolveUserByHandle(req.params.handle);
  if (!target) return bad(res, "Student profile not found", 404);
  const tid = String(target.userId);
  const [avatarMap, followingSet, recent] = await Promise.all([
    loadAvatarMap([tid]),
    loadFollowingSet(req.uid, [tid]),
    StudyDoubt.find({ authorId: tid, deleted: false }).sort({ createdAt: -1 }).limit(5).lean(),
  ]);
  res.json({
    handle: target.doubtHandle || security.memberHandle("doubts", tid),
    name: target.name || "Student",
    avatarUrl: avatarMap.get(tid) || null,
    points: Number(target.doubtPoints || 0),
    solvedCount: Number(target.doubtsSolvedCount || 0),
    followerCount: Number(target.followerCount || 0),
    followingCount: Number(target.followingCount || 0),
    following: followingSet.has(tid),
    mine: tid === req.uid,
    recentDoubts: recent.map((d) => doubtView(d, req.uid, isModUser(req.uid), avatarMap, followingSet)),
  });
}));

// Follow / Unfollow toggle
router.post("/users/:handle/follow", auth, followRateLimiter, wrap(async (req, res) => {
  const prof = await ensureWriteAllowed(req, res);
  if (!prof) return;
  const target = await resolveUserByHandle(req.params.handle);
  if (!target) return bad(res, "Student profile not found", 404);
  const result = await toggleFollowUser(req.uid, target.userId);
  res.json(result);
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

  const allAuthors = [doubt.authorId].concat(comments.map((c) => c.authorId));
  const [avatarMap, followingSet] = await Promise.all([
    loadAvatarMap(allAuthors),
    loadFollowingSet(req.uid, allAuthors),
  ]);
  res.json({
    doubt: doubtView(doubt, req.uid, mod, avatarMap, followingSet),
    comments: comments.map((c) => commentView(c, req.uid, mod, avatarMap, followingSet)),
  });
}));

// Deliver doubt or answer photo to the requesting user's Telegram DM with caption
router.post("/:id/send-dm", auth, dmRateLimiter, wrap(async (req, res) => {
  if (!isId(req.params.id)) return bad(res, "Invalid doubt id");
  if (!(await ensureNotSuspended(req, res))) return;
  if (!_bot || typeof _bot.sendPhoto !== "function") return bad(res, "Bot delivery is unavailable", 503);

  const doubt = await StudyDoubt.findOne({ _id: req.params.id, deleted: false }).lean();
  if (!doubt) return bad(res, "Doubt not found", 404);

  const commentId = req.body && req.body.commentId ? String(req.body.commentId) : "";
  let fileId = "";
  let caption = "";
  const rawTitle = String(doubt.title || "").slice(0, 140);
  const rawSubj = String(doubt.subject || "General").slice(0, 40);

  if (commentId) {
    if (!isId(commentId)) return bad(res, "Invalid comment id");
    const comment = await StudyDoubtComment.findOne({ _id: commentId, doubtId: doubt._id, deleted: false }).lean();
    if (!comment || !comment.image || !comment.image.fileId) return bad(res, "No image found on this answer", 404);
    fileId = comment.image.fileId;
    const rawBody = String(comment.text || "").slice(0, 320);
    const bodySnippet = rawBody ? `\n\n${escHtml(rawBody)}` : "";
    caption = `💡 <b>Answer to:</b> ${escHtml(rawTitle)}\nBy ${escHtml(String(comment.authorName || "Student").slice(0, 40))} · ${escHtml(rawSubj)}${bodySnippet}`;
  } else {
    if (!doubt.image || !doubt.image.fileId) return bad(res, "No image found on this post", 404);
    fileId = doubt.image.fileId;
    const rawBody = String(doubt.body || "").slice(0, 320);
    const bodySnippet = rawBody ? `\n\n${escHtml(rawBody)}` : "";
    caption = `📚 <b>${escHtml(rawTitle)}</b>\nSubject: ${escHtml(rawSubj)} · By ${escHtml(String(doubt.authorName || "Student").slice(0, 40))}${bodySnippet}`;
  }

  try {
    await _bot.sendPhoto(Number(req.uid), fileId, { caption, parse_mode: "HTML" });
    res.json({ ok: true, message: "Post delivered to your DM" });
  } catch (err) {
    const msg = String((err && err.message) || "");
    if (/403|blocked|initiate|chat not found/i.test(msg)) {
      return bad(res, "Open the bot chat and press Start first, then tap Download again.", 400);
    }
    return bad(res, "Could not deliver photo to your DM right now.", 502);
  }
}));

// Like / Unlike toggle
router.post("/:id/like", auth, wrap(async (req, res) => {
  if (!isId(req.params.id)) return bad(res, "Invalid doubt id");
  if (!(await ensureNotSuspended(req, res))) return;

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

// Vote on a poll (single choice; tapping same option again withdraws vote)
router.post("/:id/vote", auth, wrap(async (req, res) => {
  if (!isId(req.params.id)) return bad(res, "Invalid post id");
  if (!(await ensureNotSuspended(req, res))) return;

  const optionIndex = Number(req.body && req.body.optionIndex);
  const result = await withEntityLock(`poll:${req.params.id}`, async () => {
    const doubt = await StudyDoubt.findOne({ _id: req.params.id, deleted: false });
    if (!doubt) return { error: ["Post not found", 404] };
    if ((doubt.postType || "doubt") !== "poll") return { error: ["This post is not a poll", 400] };
    if (!Number.isInteger(optionIndex) || optionIndex < 0 || optionIndex >= doubt.pollOptions.length) {
      return { error: ["Invalid poll option", 400] };
    }

    const alreadyOnTarget = Array.isArray(doubt.pollOptions[optionIndex].votes) && doubt.pollOptions[optionIndex].votes.includes(req.uid);
    await StudyDoubt.updateOne(
      { _id: doubt._id },
      { $pull: { "pollOptions.$[].votes": req.uid } }
    );
    if (!alreadyOnTarget) {
      await StudyDoubt.updateOne(
        { _id: doubt._id },
        { $addToSet: { [`pollOptions.${optionIndex}.votes`]: req.uid } }
      );
    }
    const refreshed = await StudyDoubt.findById(doubt._id);
    if (refreshed && Array.isArray(refreshed.pollOptions)) {
      let dirty = false;
      for (const opt of refreshed.pollOptions) {
        const c = Array.isArray(opt.votes) ? opt.votes.length : 0;
        if (opt.voteCount !== c) { opt.voteCount = c; dirty = true; }
      }
      if (dirty) await refreshed.save();
    }
    const view = doubtView((refreshed || doubt).toObject(), req.uid, isModUser(req.uid));
    return { pollOptions: view.pollOptions, totalVotes: view.totalVotes, myVote: view.myVote };
  });
  if (result.error) return bad(res, result.error[0], result.error[1]);
  res.json(result);
}));

// Mark solved / reopen (author only, doubts only)
router.post("/:id/solve", auth, wrap(async (req, res) => {
  if (!isId(req.params.id)) return bad(res, "Invalid doubt id");
  if (!(await ensureNotSuspended(req, res))) return;

  const out = await withEntityLock(`doubt:${req.params.id}`, async () => {
    const doubt = await StudyDoubt.findOne({ _id: req.params.id, deleted: false });
    if (!doubt) return { error: ["Doubt not found", 404] };
    if ((doubt.postType || "doubt") !== "doubt") return { error: ["Only doubts can be marked solved", 400] };
    if (String(doubt.authorId) !== req.uid) return { error: ["Only the doubt author can mark this solved", 403] };

    doubt.solved = !doubt.solved;
    doubt.solvedAt = doubt.solved ? new Date() : null;
    if (!doubt.solved) await revokeDoubtSolutionReward(doubt);
    await doubt.save();
    return {
      solved: doubt.solved,
      solvedAt: doubt.solvedAt,
      acceptedCommentId: doubt.acceptedCommentId ? String(doubt.acceptedCommentId) : null,
    };
  });
  if (out.error) return bad(res, out.error[0], out.error[1]);
  res.json(out);
}));

// Accept (or un-accept) an answer as the solution & award solver points (author only, doubts only)
router.post("/:id/comments/:cid/accept", auth, wrap(async (req, res) => {
  if (!isId(req.params.id) || !isId(req.params.cid)) return bad(res, "Invalid id");
  if (!(await ensureNotSuspended(req, res))) return;

  const out = await withEntityLock(`doubt:${req.params.id}`, async () => {
    const doubt = await StudyDoubt.findOne({ _id: req.params.id, deleted: false });
    if (!doubt) return { error: ["Doubt not found", 404] };
    if ((doubt.postType || "doubt") !== "doubt") return { error: ["Only doubts support accepted solutions", 400] };
    if (String(doubt.authorId) !== req.uid) return { error: ["Only the doubt author can accept a solution", 403] };

    const comment = await StudyDoubtComment.findOne({ _id: req.params.cid, doubtId: doubt._id, deleted: false });
    if (!comment) return { error: ["Answer not found", 404] };
    if (String(comment.authorId) === req.uid) return { error: ["You cannot accept your own answer for points", 400] };

    const alreadyAccepted = String(doubt.acceptedCommentId || "") === String(comment._id);
    if (alreadyAccepted) {
      await revokeDoubtSolutionReward(doubt);
      doubt.solved = false;
      doubt.solvedAt = null;
      await doubt.save();
      return { solved: false, acceptedCommentId: null, pointsAwarded: 0 };
    }

    // Revoke previous solver's reward if switching accepted answer on the same doubt
    await revokeDoubtSolutionReward(doubt);

    comment.isSolution = true;
    await comment.save();

    doubt.acceptedCommentId = comment._id;
    doubt.rewardedUserId = String(comment.authorId);
    doubt.solved = true;
    doubt.solvedAt = new Date();
    await doubt.save();

    await adjustSolverPoints(comment.authorId, SOLVE_POINTS, 1);
    return {
      solved: true,
      acceptedCommentId: String(comment._id),
      pointsAwarded: SOLVE_POINTS,
      solverName: comment.authorName || "Student",
    };
  });
  if (out.error) return bad(res, out.error[0], out.error[1]);
  res.json(out);
}));

// Delete doubt (author or moderator)
router.delete("/:id", auth, wrap(async (req, res) => {
  if (!isId(req.params.id)) return bad(res, "Invalid doubt id");
  if (!(await ensureNotSuspended(req, res))) return;

  const out = await withEntityLock(`doubt:${req.params.id}`, async () => {
    const doubt = await StudyDoubt.findOne({ _id: req.params.id, deleted: false });
    if (!doubt) return { error: ["Doubt not found", 404] };

    const mod = isModUser(req.uid);
    if (String(doubt.authorId) !== req.uid && !mod) return { error: ["Not allowed", 403] };

    await revokeDoubtSolutionReward(doubt);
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
    return { ok: true };
  });
  if (out.error) return bad(res, out.error[0], out.error[1]);
  res.json(out);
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
  const replyToId = req.body && req.body.replyToId ? String(req.body.replyToId) : "";

  let image = null;
  if (mediaToken) {
    const verified = verifyMediaToken(mediaToken, req.uid);
    if (!verified) return bad(res, "Invalid or expired image upload. Please re-attach the image.");
    image = verified;
  }
  if (!text && !image) return bad(res, "Write a comment or attach an image");

  let replyTo = null;
  if (replyToId) {
    if (!isId(replyToId)) return bad(res, "Invalid reply target");
    const targetComment = await StudyDoubtComment.findOne({ _id: replyToId, doubtId: doubt._id, deleted: false }).lean();
    if (!targetComment) return bad(res, "Reply target not found", 404);
    replyTo = {
      commentId: targetComment._id,
      authorName: targetComment.authorName || "Student",
      authorHandle: security.memberHandle("doubts", targetComment.authorId),
      text: (targetComment.text || (targetComment.image ? "Photo attachment" : "")).slice(0, 120),
    };
  }

  if (!isModUser(req.uid)) {
    const wait = checkCooldown(_lastCommentAt, req.uid, COMMENT_COOLDOWN_MS);
    if (wait > 0) return bad(res, `Please wait ${Math.ceil(wait / 1000)}s before commenting again.`, 429);

    const todayComments = await StudyDoubtComment.countDocuments({ authorId: req.uid, createdAt: { $gte: istDayStart() } });
    if (todayComments >= MAX_COMMENTS_PER_DAY) {
      return bad(res, `Daily limit of ${MAX_COMMENTS_PER_DAY} comments reached.`, 429);
    }
  }

  const created = await StudyDoubtComment.create({
    doubtId: doubt._id,
    authorId: req.uid,
    authorName: prof.name || req.tgName,
    text,
    image,
    ...(replyTo ? { replyTo } : {}),
  });
  await StudyDoubt.updateOne({ _id: doubt._id }, { $inc: { commentCount: 1 } });

  const avatarMap = await loadAvatarMap([req.uid]);
  res.status(201).json({ comment: commentView(created.toObject(), req.uid, isModUser(req.uid), avatarMap) });
}));

// Delete comment (author or moderator)
router.delete("/:id/comments/:cid", auth, wrap(async (req, res) => {
  if (!isId(req.params.id) || !isId(req.params.cid)) return bad(res, "Invalid id");
  if (!(await ensureNotSuspended(req, res))) return;

  const out = await withEntityLock(`doubt:${req.params.id}`, async () => {
    const comment = await StudyDoubtComment.findOne({ _id: req.params.cid, doubtId: req.params.id, deleted: false });
    if (!comment) return { error: ["Comment not found", 404] };

    const mod = isModUser(req.uid);
    if (String(comment.authorId) !== req.uid && !mod) return { error: ["Not allowed", 403] };

    if (comment.isSolution) {
      const parentDoubt = await StudyDoubt.findById(comment.doubtId);
      if (parentDoubt && String(parentDoubt.acceptedCommentId || "") === String(comment._id)) {
        await revokeDoubtSolutionReward(parentDoubt);
        parentDoubt.solved = false;
        parentDoubt.solvedAt = null;
        await parentDoubt.save();
      }
      comment.isSolution = false;
    }
    comment.deleted = true;
    comment.deletedBy = req.uid;
    await comment.save();
    deleteChannelPhoto(comment.image).catch(() => {});

    await StudyDoubt.updateOne({ _id: comment.doubtId, commentCount: { $gt: 0 } }, { $inc: { commentCount: -1 } });
    await StudyDoubtReport.updateMany(
      { doubtId: comment.doubtId, commentId: String(comment._id), status: "open" },
      { $set: { status: "deleted", resolvedBy: req.uid, resolvedAction: "deleted by author/mod", resolvedAt: new Date() } }
    );
    return { ok: true };
  });
  if (out.error) return bad(res, out.error[0], out.error[1]);
  res.json(out);
}));

module.exports = router;
module.exports.setBot = setBot;
module.exports.setDoubtHooks = setDoubtHooks;
module.exports.handleReportCallback = handleReportCallback;
module.exports._test = { applyModerationAction, cleanInput, istDayKey, adjustSolverPoints, revokeDoubtSolutionReward, toggleFollowUser, doubtView, commentView, SOLVE_POINTS };
