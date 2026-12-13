// Every chat message as a row of its own (SRS FR-DATA-02): the whole history, searchable and countable with indexes.
// The conversation keeps its newest 300 messages next to it, because the AI and the Inbox read them with every answer;
// models/Conversation.js writes each new or changed message here.
const { mongoose, Schema, newId, FAST_WRITES } = require("./_base");

const messageSchema = new Schema(
  {
    _id: { type: String, default: newId }, // the same id as in the conversation
    organizationId: { type: String, required: true },
    conversationId: { type: String, required: true },
    channel: { type: String, default: "" },
    from: { type: String, required: true }, // customer | ai | agent | system
    text: { type: String, default: "" },
    at: { type: Date, required: true },
    mid: { type: String, default: null },
    error: { type: String, default: null },
    image: { type: String, default: null },
    buttons: { type: [String], default: undefined },
    meta: { type: Schema.Types.Mixed, default: undefined },
    reviewed: { type: Boolean, default: undefined },
  },
  { versionKey: false, ...FAST_WRITES } // copies of chat messages (see _base.js)
);
messageSchema.index({ organizationId: 1, conversationId: 1, at: -1 });
messageSchema.index({ organizationId: 1, at: -1, from: 1 }); // numbers of a period
messageSchema.index({ organizationId: 1, mid: 1 }, { partialFilterExpression: { mid: { $type: "string" } } });
messageSchema.index({ organizationId: 1, text: "text" }, { default_language: "none", name: "message_text" }); // Bangla has no stemmer

module.exports = mongoose.model("Message", messageSchema);
