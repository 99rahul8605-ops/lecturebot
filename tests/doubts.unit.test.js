const { describe, it } = require("node:test");
const assert = require("node:assert/strict");

describe("Doubt Community — Models", () => {
  it("exposes suspension fields on StudyProfile and compiles Doubt schemas", () => {
    const { StudyProfile } = require("../models/Study");
    const { StudyDoubt, StudyDoubtComment, StudyDoubtReport } = require("../models/StudyDoubt");

    assert.ok(StudyProfile.schema.path("doubtSuspendedUntil"), "StudyProfile.doubtSuspendedUntil missing");
    assert.ok(StudyProfile.schema.path("doubtSuspendReason"), "StudyProfile.doubtSuspendReason missing");

    assert.ok(StudyDoubt.schema.path("title"), "StudyDoubt.title missing");
    assert.ok(StudyDoubt.schema.path("solved"), "StudyDoubt.solved missing");
    assert.ok(StudyDoubt.schema.path("likes"), "StudyDoubt.likes missing");
    assert.ok(StudyDoubtComment.schema.path("doubtId"), "StudyDoubtComment.doubtId missing");
    assert.ok(StudyDoubtReport.schema.path("status"), "StudyDoubtReport.status missing");

    const reportIndexes = StudyDoubtReport.schema.indexes();
    assert.ok(
      reportIndexes.some(([fields, opts]) => fields.reporterId === 1 && fields.doubtId === 1 && opts && opts.unique),
      "StudyDoubtReport unique reporter+target index missing"
    );
  });
});

describe("Doubt Community — Media Security & Signing", () => {
  it("detects valid image magic bytes and rejects non-images like SVG/HTML/EXE", () => {
    const { detectImageMagic } = require("../lib/doubt-media");
    assert.equal(detectImageMagic(Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0, 0, 0, 0, 0, 0, 0])), "jpeg");
    assert.equal(detectImageMagic(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0])), "png");
    assert.equal(detectImageMagic(Buffer.from("<svg onload=alert(1)></svg>")), null);
    assert.equal(detectImageMagic(Buffer.from("<html><script>alert(1)</script></html>")), null);
    assert.equal(detectImageMagic(Buffer.from("MZ\x90\x00\x03\x00\x00\x00\x04\x00\x00\x00")), null);
  });

  it("rejects SVG data URLs and oversized uploads before Jimp decoding", async () => {
    const { decodeImageBase64, sanitizeImageBuffer } = require("../lib/doubt-media");
    const svg = "data:image/svg+xml;base64," + Buffer.from("<svg></svg>").toString("base64");
    await assert.rejects(() => sanitizeImageBuffer(svg), (e) => e.status === 400);

    const big = Buffer.alloc(2 * 1024 * 1024 + 50, 0x41);
    assert.throws(() => decodeImageBase64(big.toString("base64")), (e) => e.status === 413);
  });

  it("re-encodes valid images to JPEG via Jimp", async () => {
    const { Jimp } = require("jimp");
    const { sanitizeImageBuffer, detectImageMagic } = require("../lib/doubt-media");
    const png = await new Jimp({ width: 4, height: 4, color: 0x336699ff }).getBuffer("image/png");
    const dataUrl = "data:image/png;base64," + png.toString("base64");
    const out = await sanitizeImageBuffer(dataUrl);
    assert.equal(detectImageMagic(out), "jpeg");
  });

  it("binds upload mediaToken to userId and validates signed media URLs", () => {
    const { signMediaToken, verifyMediaToken, signMediaQuery, verifyMediaQuery } = require("../lib/doubt-media");
    const tok = signMediaToken({ userId: "1001", fileId: "AgACAgUAAxkBAAI", channelMsgId: 42 }, 600);
    assert.deepEqual(verifyMediaToken(tok, "1001"), { fileId: "AgACAgUAAxkBAAI", channelMsgId: 42 });
    assert.equal(verifyMediaToken(tok, "9999"), null);
    assert.equal(verifyMediaToken(tok + "x", "1001"), null);

    const qs = new URLSearchParams(signMediaQuery("AgACAgUAAxkBAAI", 600));
    const qs2 = new URLSearchParams(signMediaQuery("AgACAgUAAxkBAAI", 600));
    assert.equal(qs.toString(), qs2.toString(), "signMediaQuery should be stable within window");
    assert.equal(verifyMediaQuery("AgACAgUAAxkBAAI", qs.get("exp"), qs.get("sig")), true);
    assert.equal(verifyMediaQuery("OTHER_FILE_ID", qs.get("exp"), qs.get("sig")), false);
  });
});

describe("Doubt Community — Moderation & Input Hardening", () => {
  it("strips control/bidi characters and caps input length", () => {
    const { cleanInput } = require("../routes/doubts")._test;
    const dirty = "Help\u202E\u200B  with\n\n\n\naccounting";
    assert.equal(cleanInput(dirty, 50, true), "Help with accounting");
    assert.equal(cleanInput("a\n\n\n\nb", 50, false), "a\n\nb");
  });

  it("prevents sub-admin from banning/suspending owner or protected admin accounts", async () => {
    const doubtsRouter = require("../routes/doubts");
    const { StudyDoubtReport } = require("../models/StudyDoubt");
    const origFindById = StudyDoubtReport.findById;
    StudyDoubtReport.findById = async () => ({
      _id: "507f1f77bcf86cd799439011",
      targetType: "doubt",
      doubtId: "507f1f77bcf86cd799439012",
      commentId: "",
      targetAuthorId: "999",
      reason: "spam",
    });
    doubtsRouter.setDoubtHooks({
      isOwner: (uid) => String(uid) === "1",
      canProtectAdmin: (uid) => String(uid) === "999",
    });
    try {
      await assert.rejects(
        () =>
          doubtsRouter._test.applyModerationAction({
            reportId: "507f1f77bcf86cd799439011",
            action: "ban",
            actorId: "2",
            actorName: "SubAdmin",
          }),
        (e) => e.status === 403
      );
    } finally {
      StudyDoubtReport.findById = origFindById;
    }
  });

  it("clamps solver points at zero and revokes points when un-solving", async () => {
    const doubtsRouter = require("../routes/doubts");
    const { StudyProfile } = require("../models/Study");
    const { StudyDoubtComment } = require("../models/StudyDoubt");
    const origFindOneAndUpdate = StudyProfile.findOneAndUpdate;
    const origUpdateOne = StudyProfile.updateOne;
    const origCommentUpdateMany = StudyDoubtComment.updateMany;

    const updates = [];
    StudyProfile.findOneAndUpdate = async (filter, update) => {
      updates.push({ filter, inc: update.$inc });
      return { _id: "p1", doubtPoints: -10, doubtsSolvedCount: -1 };
    };
    let clampedTo = null;
    StudyProfile.updateOne = async (_f, update) => { clampedTo = update.$set; };
    StudyDoubtComment.updateMany = async () => ({ modifiedCount: 1 });

    try {
      const doubt = { _id: "d1", rewardedUserId: "solver_1", acceptedCommentId: "c1" };
      await doubtsRouter._test.revokeDoubtSolutionReward(doubt);
      assert.equal(doubt.rewardedUserId, "");
      assert.equal(doubt.acceptedCommentId, null);
      assert.deepEqual(updates[0].inc, { doubtPoints: -10, doubtsSolvedCount: -1 });
      assert.deepEqual(clampedTo, { doubtPoints: 0, doubtsSolvedCount: 0 });
    } finally {
      StudyProfile.findOneAndUpdate = origFindOneAndUpdate;
      StudyProfile.updateOne = origUpdateOne;
      StudyDoubtComment.updateMany = origCommentUpdateMany;
    }
  });

  it("blocks self-follow and toggles follow/unfollow cleanly", async () => {
    const doubtsRouter = require("../routes/doubts");
    const { StudyDoubtFollow } = require("../models/StudyDoubt");
    const { StudyProfile } = require("../models/Study");

    await assert.rejects(
      () => doubtsRouter._test.toggleFollowUser("101", "101"),
      (e) => e.status === 400
    );

    const origFindOne = StudyDoubtFollow.findOne;
    const origCount = StudyDoubtFollow.countDocuments;
    const origCreate = StudyDoubtFollow.create;
    const origDeleteOne = StudyDoubtFollow.deleteOne;
    const origProfUpdate = StudyProfile.updateOne;
    const origProfFindOne = StudyProfile.findOne;

    let stored = null;
    let followers = 0;
    StudyDoubtFollow.findOne = () => ({ lean: async () => stored });
    StudyDoubtFollow.countDocuments = async () => 0;
    StudyDoubtFollow.create = async (doc) => { stored = { _id: "f1", ...doc }; followers++; return stored; };
    StudyDoubtFollow.deleteOne = async () => { stored = null; followers = Math.max(0, followers - 1); return { deletedCount: 1 }; };
    StudyProfile.updateOne = async () => ({});
    StudyProfile.findOne = () => ({ select: () => ({ lean: async () => ({ followerCount: followers }) }) });

    try {
      const r1 = await doubtsRouter._test.toggleFollowUser("101", "202");
      assert.deepEqual(r1, { following: true, followerCount: 1 });
      const r2 = await doubtsRouter._test.toggleFollowUser("101", "202");
      assert.deepEqual(r2, { following: false, followerCount: 0 });
    } finally {
      StudyDoubtFollow.findOne = origFindOne;
      StudyDoubtFollow.countDocuments = origCount;
      StudyDoubtFollow.create = origCreate;
      StudyDoubtFollow.deleteOne = origDeleteOne;
      StudyProfile.updateOne = origProfUpdate;
      StudyProfile.findOne = origProfFindOne;
    }
  });

  it("serializes poll vote counts and comment reply snapshots safely", () => {
    const { doubtView, commentView } = require("../routes/doubts")._test;
    const { StudyDoubt, StudyDoubtComment } = require("../models/StudyDoubt");
    assert.ok(StudyDoubt.schema.path("postType"), "StudyDoubt.postType missing");
    assert.ok(StudyDoubt.schema.path("pollOptions"), "StudyDoubt.pollOptions missing");
    assert.ok(StudyDoubtComment.schema.path("replyTo.commentId"), "StudyDoubtComment.replyTo.commentId missing");

    const pollView = doubtView({
      _id: "507f1f77bcf86cd799439020",
      authorId: "100",
      authorName: "Riya",
      postType: "poll",
      title: "Which mock series?",
      pollOptions: [
        { text: "ICAI RTP", votes: ["100", "200"], voteCount: 2 },
        { text: "MTP", votes: ["300"], voteCount: 1 },
      ],
      likes: ["200"],
      likeCount: 1,
      commentCount: 1,
      createdAt: new Date(),
    }, "200", false);

    assert.equal(pollView.postType, "poll");
    assert.equal(pollView.totalVotes, 3);
    assert.equal(pollView.myVote, 0);
    assert.equal(pollView.pollOptions[0].voted, true);
    assert.equal(pollView.pollOptions[1].voted, false);

    const cView = commentView({
      _id: "507f1f77bcf86cd799439021",
      doubtId: "507f1f77bcf86cd799439020",
      authorId: "300",
      authorName: "Aman",
      text: "Try RTP first",
      replyTo: {
        commentId: "507f1f77bcf86cd799439019",
        authorName: "Riya",
        authorHandle: "abcd1234abcd1234",
        text: "Should I do MTP or RTP?",
      },
      createdAt: new Date(),
    }, "200", false);

    assert.equal(cView.replyTo.authorName, "Riya");
    assert.equal(cView.replyTo.text, "Should I do MTP or RTP?");
    assert.equal(cView.authorId, undefined);
  });
});
