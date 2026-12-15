// A comment on one of your Facebook or Instagram posts, and what the comment engine did with it.
const { mongoose, Schema, newId, options, FAST_WRITES } = require("./_base");

const commentSchema = new Schema(
  {
    _id: { type: String, default: newId },
    organizationId: { type: String, required: true },
    platform: { type: String, default: "Facebook" }, // Facebook | Instagram
    pageId: { type: String, required: true }, // the Facebook Page (Instagram comments too: its token is used)
    commentId: { type: String, required: true }, // Facebook comment id ("sim_..." for the simulator)
    postId: { type: String, default: null },
    kind: { type: String, default: "comment" }, // comment | mention (the shop was named in somebody else's post or comment)
    permalink: { type: String, default: "" },
    mediaId: { type: String, default: null }, // Instagram mention: the post it is in
    accountId: { type: String, default: null }, // Instagram mention: our account
    fromName: { type: String, default: "Someone" },
    message: { type: String, default: "" },
    photo: { type: String, default: "" }, // a photo the commenter attached (services/imageMatch.js tells which product it shows)

    // price | stock | size | delivery | order | complaint | praise | spam | other
    confidence: { type: Number, default: null },
    classifiedBy: { type: String, default: "rules" }, // rules | model
    suggestion: { type: String, default: "" },
    actions: { type: Array, default: [] }, // hide / delete: [{ action, by, at, ref }]
    category: { type: String, default: "other" },
    // new | waiting (delay) | approval | replied | needs_human | spam | ignored | failed
    status: { type: String, default: "new" },
    note: { type: String, default: "" }, // why the engine did what it did

    postText: { type: String, default: "" }, // the start of the post's own text, shown with the comment
    productName: { type: String, default: "" }, // the product the reply is about (from the comment, the post or its text)

    reply: { type: String, default: "" }, // public reply text
    replyId: { type: String, default: "" }, // Meta's id of the posted reply (under the comment: /{comment-id}/comments)
    replySendAt: { type: Date, default: null },
    replySentAt: { type: Date, default: null },
    dmSent: { type: Boolean, default: false },
    error: { type: String, default: "" },
  },
  { ...options, ...FAST_WRITES }
);
commentSchema.index({ organizationId: 1, commentId: 1 }, { unique: true });
commentSchema.index({ organizationId: 1, createdAt: -1 });
commentSchema.index({ status: 1, replySendAt: 1 });

module.exports = mongoose.model("Comment", commentSchema);
