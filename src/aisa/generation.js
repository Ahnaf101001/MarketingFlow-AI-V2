// Conversation generation guard (DIT-AISA-SRS-001 FR-M17-02, AC-M17-01).
// A human takeover atomically adds 1 to conversation.generation. Every AI run keeps the number it started with
// (the number on its loaded copy) and re-reads the live number right before it sends a message or commits an order or booking.
// If they differ, a person has taken over meanwhile: the AI sends and commits nothing.
const { Conversation } = require("../models");

const genOf = (conv) => Number(conv?.generation) || 0;

// Atomic +1; returns the new number. mode: HUMAN_PENDING (handoff asked) or HUMAN_ACTIVE (a person replied / took over)
async function bump(org, conversationId, mode = "HUMAN_ACTIVE") {
  const row = await Conversation.findOneAndUpdate(
    { _id: String(conversationId), organizationId: String(org) },
    { $inc: { generation: 1 }, $set: { mode } },
    { new: true, projection: { generation: 1 }, timestamps: false },
  ).lean();
  return row ? Number(row.generation) || 0 : null;
}

// true while nobody took over since the run started (snapshot = the run's number)
async function stillCurrent(org, conversationId, snapshot) {
  const row = await Conversation.findOne({ _id: String(conversationId), organizationId: String(org) }).select("generation aiPaused").lean();
  if (!row) return false;
  return (Number(row.generation) || 0) === (Number(snapshot) || 0);
}

// Back to AI (FR-M17-04): only by an explicit, authorised action; also +1 so an older queued AI job can't wake up
async function resumeAi(org, conversationId) {
  const row = await Conversation.findOneAndUpdate(
    { _id: String(conversationId), organizationId: String(org) },
    { $inc: { generation: 1 }, $set: { mode: "AI_ACTIVE", aiPaused: false } },
    { new: true, projection: { generation: 1 }, timestamps: false },
  ).lean();
  return row ? Number(row.generation) || 0 : null;
}

const modeOf = (conv) => conv?.mode || (conv?.aiPaused ? (conv.status === "needs_human" ? "HUMAN_PENDING" : "HUMAN_ACTIVE") : "AI_ACTIVE");

module.exports = { genOf, bump, stillCurrent, resumeAi, modeOf };
