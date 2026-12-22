// A Messenger chat with one customer, plus the order the AI is collecting ("draft").
const { mongoose, Schema, Mixed, newId, options, FAST_WRITES } = require("./_base");

const messageSchema = new Schema(
  {
    id: { type: String, default: newId }, // the same message in the collection "messages" (models/Message.js)
    from: { type: String, enum: ["customer", "ai", "agent", "system"], required: true },
    text: { type: String, required: true },
    at: { type: Date, default: Date.now },
    mid: { type: String, default: null }, // Meta message id
    error: { type: String, default: null }, // why sending failed
    image: { type: String, default: null }, // photo the customer sent (Meta's link, shown in the inbox)
    buttons: { type: [String], default: undefined }, // quick-reply buttons sent with an AI message
    meta: { type: Schema.Types.Mixed, default: undefined }, // AI messages: { intent, confidence, sources, via }
    reviewed: { type: Boolean, default: undefined }, // AI Training: the shop taught or skipped this question (services/stuck.js)
  },
  { _id: false }
);

const conversationSchema = new Schema(
  {
    _id: { type: String, default: newId },
    organizationId: { type: String, required: true },
    psid: { type: String, required: true }, // customer id given by Meta ("sim_..." for the simulator)
    channel: { type: String, default: "Messenger" }, // Messenger | Instagram | Simulator
    pageId: { type: String, default: null },
    customerName: { type: String, default: "Customer" },
    profileTriedAt: { type: Date, default: null }, // last time we asked Facebook for the name (works after App Review)
    avatar: { type: String, default: null },

    status: { type: String, default: "open" }, // open | needs_human | closed
    aiPaused: { type: Boolean, default: false }, // a person took over
    handoffReason: { type: String, default: null },
    unread: { type: Number, default: 0 },
    lastMessage: { type: String, default: "" },
    lastCustomerAt: { type: Date, default: null }, // Meta lets us reply for 24h after this
    reminderAt: { type: Date, default: null }, // when the "you didn't finish your order" reminder was sent (services/followUp.js)
    firstReplyAt: { type: Date, default: null },
    messages: { type: [messageSchema], default: [] },

    // { items:[{productId, variantId, name, variantName, qty, price, available, variantCount}],
    //   name, phone, address, district, zone:{name, fee}, version, status: collecting | awaiting_confirm | placed }
    draft: { type: Mixed, default: () => ({ items: [], status: "collecting" }) },
    customerId: { type: String, default: null },
    department: { type: String, default: "" },
    branchId: { type: String, default: null },
    language: { type: String, default: "" },
    priority: { type: String, default: "normal" }, // low | normal | high | urgent
    assignedTo: { type: String, default: null },
    slaDueAt: { type: Date, default: null },
    slaAlertedAt: { type: Date, default: null },
    escalatedAt: { type: Date, default: null },
    summary: { type: String, default: "" }, // written for the agent at handoff
    failedAnswers: { type: Number, default: 0 },
    suggestion: { type: Schema.Types.Mixed, default: null }, // "suggest only" mode: { text, intent, confidence }
    lastOrderNo: { type: String, default: null },
    adContext: { type: Mixed, default: undefined }, // the Facebook / Instagram ad the customer came from: { adId, title, photoUrl, postId, at, used }
    // Order AI session (src/lib/order-ai orderReader.orderStep): the chat's orders, the active one, items kept aside
    orderSession: { type: Mixed, default: undefined },
    crossSold: { type: [String], default: undefined }, // products a cross-sell line was added after (recommend.crossSell: once each, twice a chat)
    lastProductIds: { type: [String], default: undefined }, // products this chat is about (shared post, photo, AI reply): "ছবি দেন" sends these
    recentProductIds: { type: [String], default: undefined }, // the products the chat was about before, newest first ("I want both of them")
    // DIT-AISA-SRS-001 FR-M17-02: a human takeover adds 1 (atomic $inc in src/aisa/generation.js). An AI run remembers the number it
    // started with and sends or commits nothing when it changed meanwhile (AC-M17-01). Unset reads as 0.
    // No default on purpose: a default would be written back by every later save of an older copy and undo a takeover's $inc.
    generation: { type: Number, default: undefined },
    mode: { type: String, enum: ["AI_ACTIVE", "HUMAN_PENDING", "HUMAN_ACTIVE"], default: undefined }, // unset = derived from aiPaused
  },
  { ...options, ...FAST_WRITES } // a chat answer waited for 2-3 journaled writes (see _base.js)
);
conversationSchema.index({ organizationId: 1, psid: 1 }, { unique: true });
conversationSchema.index({ organizationId: 1, updatedAt: -1 });
conversationSchema.index({ organizationId: 1, status: 1 });

// New and changed messages also become rows of their own (SRS FR-DATA-02). What was loaded is remembered, so a save writes
// only what is different. The rows are written after the chat itself: when that fails, the next save does it.
const COPY = ["from", "text", "at", "mid", "error", "image", "buttons", "meta", "reviewed"];
const sign = (m) => JSON.stringify([m.text, m.mid, m.error, m.image, m.meta, m.reviewed]);
// Each time the chat turns to ONE product (a photo, a question, an order), it is kept at the front of recentProductIds:
// "I want both of them. 10 each." after a BS 55 photo and a KS 59 photo is those two
conversationSchema.pre("save", function rememberProducts() {
  if (!this.isModified("lastProductIds")) return;
  const now = (this.lastProductIds || []).map(String);
  if (now.length !== 1) return;
  this.recentProductIds = [...new Set([...now, ...(this.recentProductIds || []).map(String)])].slice(0, 6);
});
conversationSchema.post("init", function remember() { this.$locals.known = new Map((this.messages || []).map((m) => [m.id, sign(m)])); });
conversationSchema.post("save", async function copyMessages() {
  if (!this.messages) return; // loaded without them
  const known = this.$locals.known || new Map(), ops = [];
  for (const m of this.messages) {
    const s = sign(m);
    if (known.get(m.id) === s) continue;
    const row = m.toObject ? m.toObject() : m;
    ops.push({ updateOne: { filter: { _id: m.id, organizationId: this.organizationId }, update: { $set: { conversationId: this._id, channel: this.channel, ...Object.fromEntries(COPY.filter((k) => row[k] !== undefined).map((k) => [k, row[k]])) } }, upsert: true } });
  }
  if (!ops.length) return;
  try {
    await require("./Message").bulkWrite(ops, { ordered: false });
    for (const m of this.messages) known.set(m.id, sign(m));
    this.$locals.known = known;
  } catch (e) { console.warn("messages:", e.message); }
});
// a deleted chat takes its messages with it
for (const op of ["deleteOne", "deleteMany", "findOneAndDelete"]) conversationSchema.pre(op, { query: true, document: false }, async function dropMessages() {
  const ids = await this.model.find(this.getFilter()).select("_id").setOptions({ lean: true });
  if (ids.length) await require("./Message").deleteMany({ ...(this.getFilter().organizationId ? { organizationId: this.getFilter().organizationId } : {}), conversationId: { $in: ids.map((x) => x._id) } });
});

module.exports = mongoose.model("Conversation", conversationSchema);
