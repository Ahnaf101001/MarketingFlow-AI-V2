// Database transactions (SRS FR-COM-INV-02). MongoDB locks the changed documents until the end, and runs the function
// again when two transactions touch the same one. Needs a replica set (docker-compose.yml has one); on a plain
// MongoDB the function runs without a transaction and the conditional updates alone stop overselling.
const mongoose = require("mongoose");
const { context } = require("./tenant");

let supported = null;
async function canUse() {
  if (supported !== null) return supported;
  const hello = await mongoose.connection.db.admin().command({ hello: 1 }).catch(() => ({}));
  supported = !!hello.setName || hello.msg === "isdbgrid";
  return supported;
}

// tx(async (session) => …): pass { session } to every query inside
async function tx(fn) {
  if (!(await canUse())) return fn(null);
  const session = await mongoose.startSession();
  try {
    let out;
    await session.withTransaction(async () => { out = await fn(session); }, { readConcern: { level: "snapshot" }, writeConcern: { w: "majority" } });
    return out;
  } finally {
    await session.endSession();
  }
}

// Numbers like PR-000012, per shop
async function nextNumber(kind, prefix, pad = 6, org = context()?.org) {
  const { Counter } = require("../models");
  const c = await Counter.findOneAndUpdate({ _id: `${kind}:${org}` }, { $inc: { seq: 1 } }, { upsert: true, new: true });
  return `${prefix}${String(c.seq).padStart(pad, "0")}`;
}

module.exports = { tx, nextNumber };
