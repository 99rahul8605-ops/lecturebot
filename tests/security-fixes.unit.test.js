const { describe, it } = require("node:test");
const assert = require("node:assert/strict");

describe("Root Security Fixes — Crypto, Auth & Error Middleware", () => {
  it("uses distinct keys across domains and fails closed on unsealed messages by default", () => {
    const security = require("../security");
    const kChat = security.deriveKey("chat-aes-v1");
    const kHandle = security.deriveKey("member-handle-v1");
    assert.ok(Buffer.isBuffer(kChat) && kChat.length === 32);
    assert.ok(!kChat.equals(kHandle), "chat key and handle key must not match");

    const sealed = security.seal("secret study chat");
    assert.equal(security.isSealed(sealed), true);
    assert.equal(security.open(sealed), "secret study chat");

    assert.equal(security.isSealed("legacy plaintext"), false);
    assert.equal(security.open("legacy plaintext"), "[message unavailable]");
    assert.equal(security.open("legacy plaintext", { allowLegacyPlaintext: true }), "legacy plaintext");
  });

  it("masks 5xx string and object errors via hideServerErrors and expressErrorHandler", () => {
    const security = require("../security");
    const mw = security.hideServerErrors;
    let payload = null;
    const fakeRes = {
      statusCode: 500,
      json(body) { payload = body; return this; },
    };
    mw({}, fakeRes, () => {});
    fakeRes.json({ error: "MongoTimeoutError: internal URI" });
    assert.equal(payload.error, "Server error. Please try again.");

    fakeRes.json({ error: { code: "DB_DOWN", message: "stack leak" } });
    assert.equal(payload.error.code, "DB_DOWN");
    assert.equal(payload.error.message, "Server error. Please try again.");

    let errStatus = 0;
    let errBody = null;
    const errRes = {
      headersSent: false,
      status(code) { errStatus = code; return this; },
      json(body) { errBody = body; return this; },
    };
    security.expressErrorHandler({ type: "entity.parse.failed" }, {}, errRes, () => {});
    assert.equal(errStatus, 400);
    assert.equal(errBody.error, "Invalid request payload");

    security.expressErrorHandler({ status: 413, message: "entity too large" }, {}, errRes, () => {});
    assert.equal(errStatus, 413);
    assert.equal(errBody.error, "Request too large");
  });
});

describe("Root Security Fixes — Media Header Bomb Protection", () => {
  it("rejects absurd PNG/GIF/JPEG header dimensions before Jimp decoding", async () => {
    const { sanitizeImageBuffer, inspectImageDimensions } = require("../lib/doubt-media");
    // Minimal 10000x10000 PNG IHDR header (exceeds MAX_INPUT_PIXEL_SIDE=8000)
    const pngBomb = Buffer.alloc(32);
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(pngBomb, 0);
    pngBomb.writeUInt32BE(13, 8);
    pngBomb.write("IHDR", 12, "ascii");
    pngBomb.writeUInt32BE(10000, 16);
    pngBomb.writeUInt32BE(10000, 20);

    assert.deepEqual(inspectImageDimensions(pngBomb, "png"), { width: 10000, height: 10000 });
    let jimpCalled = false;
    const mockJimp = { read: async () => { jimpCalled = true; throw new Error("should not reach Jimp"); } };
    await assert.rejects(() => sanitizeImageBuffer(pngBomb, undefined, mockJimp), (e) => e.status === 400);
    assert.equal(jimpCalled, false, "Jimp.read must never run on oversized image headers");
  });
});

describe("Root Security Fixes — Models, Study Isolation & Moderation", () => {
  it("enforces non-negative prices/costs on Batch and ciphertext/moderation fields on Study", () => {
    const Batch = require("../models/Course");
    const { StudyGroup, StudyMessage } = require("../models/Study");
    assert.deepEqual(Batch.schema.path("price").options.min, 0);
    assert.deepEqual(Batch.schema.path("redeemCost24h").options.min, 1);
    assert.deepEqual(Batch.schema.path("redeemCost7d").options.min, 1);
    assert.ok(StudyGroup.schema.path("kickedUsers"), "kickedUsers missing");
    assert.ok(StudyGroup.schema.path("mutedUsers"), "mutedUsers missing");
    assert.ok(StudyMessage.schema.path("text").options.maxlength >= 2000);
  });

  it("requires active membership in roleOf and resolves members via opaque handles", () => {
    const study = require("../routes/study")._test;
    const g = {
      _id: "507f1f77bcf86cd799439055",
      ownerId: "111",
      coAdmins: ["222"],
      members: [{ userId: "111" }],
    };
    assert.equal(study.roleOf(g, "111"), "admin");
    assert.equal(study.roleOf(g, "222"), null, "non-member stale coAdmin must not retain coadmin role");
    const h = study.handleOf(g._id, "111");
    assert.equal(h.includes("111"), false);
    assert.equal(study.resolveGroupMemberUid(g, h), "111");
    assert.equal(study.resolveGroupMemberUid(g, "111"), null, "raw UID lookup must be rejected");
  });

  it("blocks sub-admins without banUsers permission from banning via doubt moderation", async () => {
    const doubtsRouter = require("../routes/doubts");
    const { StudyDoubtReport } = require("../models/StudyDoubt");
    const origFindById = StudyDoubtReport.findById;
    StudyDoubtReport.findById = async () => ({
      _id: "507f1f77bcf86cd799439099",
      targetType: "doubt",
      doubtId: "507f1f77bcf86cd799439012",
      commentId: "",
      targetAuthorId: "555",
      reason: "spam",
    });
    doubtsRouter.setDoubtHooks({
      isOwner: (uid) => String(uid) === "1",
      isBanMod: (uid) => String(uid) === "1",
      canProtectAdmin: () => false,
    });
    try {
      await assert.rejects(
        () => doubtsRouter._test.applyModerationAction({
          reportId: "507f1f77bcf86cd799439099",
          action: "ban",
          actorId: "2",
          actorName: "PanelMod",
        }),
        (e) => e.status === 403
      );
    } finally {
      StudyDoubtReport.findById = origFindById;
    }
  });

  it("rejects unauthenticated /admin/me and validates scoped QR/channel signed queries", () => {
    const security = require("../security");
    const courseRouter = require("../routes/course");
    const { signMediaQuery, verifyMediaQuery } = require("../lib/doubt-media");

    assert.equal(security.getTgUser({ headers: {} }), null);
    assert.equal(security.getTgUser({ headers: { "x-tg-init-data": "user=%7B%22id%22%3A1%7D&hash=bad" } }), null);

    const layer = courseRouter.stack.find((l) => l.route && l.route.path === "/admin/me" && l.route.methods.get);
    assert.ok(layer, "/admin/me route must exist");
    let statusCode = 200;
    let body = null;
    const fakeRes = {
      status(code) { statusCode = code; return this; },
      json(obj) { body = obj; return this; },
    };
    layer.route.stack[0].handle({ headers: {}, query: {} }, fakeRes);
    assert.equal(statusCode, 401);
    assert.ok(body && /unauthorized/i.test(body.error));

    const qrQs = new URLSearchParams(signMediaQuery("qr:199.00:CA_Inter", 60));
    assert.equal(verifyMediaQuery("qr:199.00:CA_Inter", qrQs.get("exp"), qrQs.get("sig")), true);
    assert.equal(verifyMediaQuery("qr:1.00:CA_Inter", qrQs.get("exp"), qrQs.get("sig")), false);

    const chQs = new URLSearchParams(signMediaQuery("ch:-100123456", 60));
    assert.equal(verifyMediaQuery("ch:-100123456", chQs.get("exp"), chQs.get("sig")), true);
    assert.equal(verifyMediaQuery("ch:-100999999", chQs.get("exp"), chQs.get("sig")), false);
  });

  it("handles sparse/null subdocuments and non-array premiumUsers cleanly in publicBatchView", () => {
    const courseRouter = require("../routes/course");
    const dirtyBatch = {
      _id: "b1",
      name: "CA Inter",
      isPublic: true,
      isPremium: false,
      premiumUsers: null,
      subjects: [
        null,
        {
          _id: "s1",
          name: "Accounts",
          chapters: [
            null,
            {
              _id: "c1",
              name: "Ch 1",
              lectures: [null, { _id: "l1", name: "Lec 1", link: "abc123code", notes: "" }],
              units: [null, { _id: "u1", name: "U1", lectures: [null, { _id: "l2", name: "Lec 2", link: "https://example.com/v", notes: "https://t.me/bot?start=n1" }] }],
            },
          ],
        },
      ],
    };
    const out = courseRouter.publicBatchView(dirtyBatch, "999", new Set());
    assert.equal(out.subjects.length, 1);
    assert.equal(out.subjects[0].chapters[0].lectures.length, 1);
    assert.equal(out.subjects[0].chapters[0].lectures[0].link, "srv0");
    assert.equal(out.subjects[0].chapters[0].units[0].lectures[0].notes, "srv0");
    assert.deepEqual(out.premiumUsers, []);

    const premBatch = { _id: "b2", isPublic: true, isPremium: true, premiumUsers: [12345, "777"], subjects: [{ _id: "s2", chapters: [{ _id: "c2", lectures: [{ _id: "l3", link: "secretcode" }], units: [] }] }] };
    const unlockedView = courseRouter.publicBatchView(premBatch, "12345", new Set());
    assert.equal(unlockedView.subjects[0].chapters[0].lectures[0].link, "srv0");
    assert.deepEqual(unlockedView.premiumUsers, ["12345"]);

    const lockedView = courseRouter.publicBatchView(premBatch, "888", new Set());
    assert.equal(lockedView.subjects[0].chapters[0].lectures[0].link, "");
    assert.deepEqual(lockedView.premiumUsers, []);

    const rewardView = courseRouter.publicBatchView(premBatch, "888", new Set(["b2"]));
    assert.equal(rewardView.subjects[0].chapters[0].lectures[0].link, "srv0");
  });

  it("rejects unauthenticated GET /announcements with 401", () => {
    const courseRouter = require("../routes/course");
    const layer = courseRouter.stack.find((l) => l.route && l.route.path === "/announcements" && l.route.methods.get);
    assert.ok(layer, "/announcements GET route must exist");
    let statusCode = 200;
    let body = null;
    const fakeRes = {
      status(code) { statusCode = code; return this; },
      json(obj) { body = obj; return this; },
    };
    layer.route.stack[0].handle({ headers: {}, query: {} }, fakeRes);
    assert.equal(statusCode, 401);
    assert.ok(body && /unauthorized/i.test(body.error));
  });

  it("rejects unauthenticated POST /security/client-event with 401", () => {
    const courseRouter = require("../routes/course");
    const layer = courseRouter.stack.find((l) => l.route && l.route.path === "/security/client-event" && l.route.methods.post);
    assert.ok(layer, "/security/client-event POST route must exist");
    let statusCode = 200;
    let body = null;
    const fakeRes = {
      status(code) { statusCode = code; return this; },
      json(obj) { body = obj; return this; },
    };
    layer.route.stack[0].handle({ headers: {}, body: { type: "devtools_shortcut" } }, fakeRes);
    assert.equal(statusCode, 401);
    assert.ok(body && /unauthorized/i.test(body.error));
  });
});
