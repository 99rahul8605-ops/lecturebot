/**
 * models/StudyDoubt.js
 * Mongoose models for the Study tab Doubt Community: posts, comments, and
 * moderation reports. Images are stored in a dedicated Telegram storage
 * channel (DOUBT_STORAGE_CHANNEL_ID); only Telegram file_id + channelMsgId
 * metadata is persisted here.
 */
const mongoose = require("mongoose");
const { Schema } = mongoose;

function getModel(name, schema, indexes) {
  if (mongoose.models[name]) return mongoose.models[name];
  (indexes || []).forEach(([fields, opts]) => schema.index(fields, opts || {}));
  return mongoose.model(name, schema);
}

const mediaRefSchema = new Schema({
  _id: false,
  fileId: { type: String, required: true, maxlength: 200 },
  channelMsgId: { type: Number, default: null },
}, { _id: false });

const pollOptionSchema = new Schema({
  _id: false,
  text: { type: String, required: true, maxlength: 80 },
  votes: { type: [String], default: [] },
  voteCount: { type: Number, default: 0, min: 0 },
}, { _id: false });

const StudyDoubt = getModel("StudyDoubt", new Schema({
  authorId: { type: String, required: true, index: true },
  authorName: { type: String, default: "Student", maxlength: 40 },
  postType: { type: String, enum: ["doubt", "post", "poll"], default: "doubt", index: true },
  subject: { type: String, default: "General", maxlength: 40 },
  title: { type: String, required: true, maxlength: 140 },
  body: { type: String, default: "", maxlength: 1500 },
  image: { type: mediaRefSchema, default: null },
  pollOptions: { type: [pollOptionSchema], default: [] },
  likes: { type: [String], default: [] },
  likeCount: { type: Number, default: 0, min: 0 },
  commentCount: { type: Number, default: 0, min: 0 },
  solved: { type: Boolean, default: false, index: true },
  solvedAt: { type: Date, default: null },
  acceptedCommentId: { type: Schema.Types.ObjectId, default: null },
  rewardedUserId: { type: String, default: "" },
  deleted: { type: Boolean, default: false, index: true },
  deletedBy: { type: String, default: "" },
}, { timestamps: true }), [
  [{ deleted: 1, createdAt: -1 }],
  [{ deleted: 1, solved: 1, createdAt: -1 }],
  [{ authorId: 1, createdAt: -1 }],
]);

const StudyDoubtComment = getModel("StudyDoubtComment", new Schema({
  doubtId: { type: Schema.Types.ObjectId, required: true, index: true },
  authorId: { type: String, required: true, index: true },
  authorName: { type: String, default: "Student", maxlength: 40 },
  text: { type: String, default: "", maxlength: 1000 },
  image: { type: mediaRefSchema, default: null },
  replyTo: {
    commentId: { type: Schema.Types.ObjectId, default: null },
    authorName: { type: String, default: "", maxlength: 40 },
    authorHandle: { type: String, default: "", maxlength: 32 },
    text: { type: String, default: "", maxlength: 120 },
  },
  isSolution: { type: Boolean, default: false },
  deleted: { type: Boolean, default: false },
  deletedBy: { type: String, default: "" },
}, { timestamps: true }), [
  [{ doubtId: 1, deleted: 1, createdAt: 1 }],
  [{ authorId: 1, createdAt: -1 }],
]);

const StudyDoubtReport = getModel("StudyDoubtReport", new Schema({
  targetType: { type: String, enum: ["doubt", "comment"], required: true },
  doubtId: { type: Schema.Types.ObjectId, required: true, index: true },
  commentId: { type: String, default: "" }, // "" for doubt reports, 24-char hex id for comment reports
  targetAuthorId: { type: String, required: true },
  targetAuthorName: { type: String, default: "Student", maxlength: 40 },
  targetPreview: { type: String, default: "", maxlength: 240 },
  targetFileId: { type: String, default: "", maxlength: 200 },
  reporterId: { type: String, required: true },
  reporterName: { type: String, default: "Student", maxlength: 40 },
  reason: { type: String, enum: ["spam", "abuse", "inappropriate", "offtopic", "other"], default: "other" },
  detail: { type: String, default: "", maxlength: 300 },
  status: { type: String, enum: ["open", "ignored", "deleted", "suspended", "banned"], default: "open", index: true },
  resolvedBy: { type: String, default: "" },
  resolvedAction: { type: String, default: "" },
  resolvedAt: { type: Date, default: null },
}, { timestamps: true }), [
  [{ reporterId: 1, targetType: 1, doubtId: 1, commentId: 1 }, { unique: true }],
  [{ status: 1, createdAt: -1 }],
]);

const StudyDoubtFollow = getModel("StudyDoubtFollow", new Schema({
  followerId: { type: String, required: true },
  targetId: { type: String, required: true, index: true },
}, { timestamps: { createdAt: true, updatedAt: false } }), [
  [{ followerId: 1, targetId: 1 }, { unique: true }],
]);

module.exports = { StudyDoubt, StudyDoubtComment, StudyDoubtReport, StudyDoubtFollow };
