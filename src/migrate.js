// Changes of saved data that a new version needs. Each one runs once (Setting "migration:<name>") and can run again without harm.
const mongoose = require("mongoose");
const { Setting } = require("./models");
const { runSystem } = require("./lib/tenant");
const { withLock } = require("./platform/queue");

const TEST_SUB = /^Drone Store /, TEST_TYPE = /^Drone (Shop|Store) /;
const STEPS = {
  // every chat message gets an id and its own row
  async messages(db) {
    const chats = db.collection("conversations"), rows = db.collection("messages");
    let n = 0;
    for await (const c of chats.find({ "messages.0": { $exists: true } }, { projection: { organizationId: 1, channel: 1, messages: 1 } })) {
      const list = c.messages.map((m) => (m.id ? m : { ...m, id: new mongoose.Types.ObjectId().toString() }));
      // only when nobody wrote meanwhile (still the same number of messages)
      if (list.some((m, i) => m !== c.messages[i])) { const r = await chats.updateOne({ _id: c._id, messages: { $size: c.messages.length } }, { $set: { messages: list } }); if (!r.matchedCount) continue; }
      await rows.bulkWrite(list.map((m) => ({ updateOne: { filter: { _id: m.id }, update: { $set: { organizationId: c.organizationId, conversationId: c._id, channel: c.channel || "", from: m.from, text: m.text || "", at: m.at || new Date(0), mid: m.mid || null, error: m.error || null, image: m.image || null, ...(m.meta ? { meta: m.meta } : {}), ...(m.buttons ? { buttons: m.buttons } : {}) } }, upsert: true } })), { ordered: false });
      n += list.length;
    }
    return n;
  },
  // records about an order belong to the branch of the order
  async branches(db) {
    let n = 0;
    for await (const o of db.collection("orders").find({ branchId: { $nin: [null, ""] } }, { projection: { branchId: 1, organizationId: 1 } })) {
      for (const name of ["payments", "refunds", "shipments", "returnrequests", "riskassessments"]) n += (await db.collection(name).updateMany({ organizationId: o.organizationId, orderId: o._id, branchId: null }, { $set: { branchId: o.branchId } })).modifiedCount;
    }
    return n;
  },
  // the one picture of a product is the first of its pictures
  async pictures(db) { return (await db.collection("products").updateMany({ imageUrl: { $nin: ["", null] }, $or: [{ images: { $exists: false } }, { images: { $size: 0 } }] }, [{ $set: { images: ["$imageUrl"] } }])).modifiedCount; },
  // business types left behind by old test runs; one that a shop really uses stays
  async testLeftovers(db) {
    const subs = await db.collection("businesssubcategories").find({ name: TEST_SUB }).project({ key: 1 }).toArray();
    const types = await db.collection("businesstypes").find({ name: TEST_TYPE }).project({ key: 1 }).toArray();
    const keys = [...new Set([...subs, ...types].map((x) => x.key).filter(Boolean))];
    const used = new Set([...(await db.collection("tenantconfigurations").distinct("subcategoryKey", { subcategoryKey: { $in: keys } })), ...(await db.collection("products").distinct("businessTypeKey", { businessTypeKey: { $in: keys } }))]);
    const gone = keys.filter((k) => !used.has(k));
    const a = await db.collection("businesssubcategories").deleteMany({ key: { $in: gone }, name: TEST_SUB });
    const b = await db.collection("businesstypes").deleteMany({ key: { $in: gone }, name: TEST_TYPE });
    return a.deletedCount + b.deletedCount;
  },
};

async function migrate() {
  await withLock("migrate", 10 * 60e3, () => runSystem(async () => {
    const db = mongoose.connection.db;
    for (const [name, fn] of Object.entries(STEPS)) {
      const key = `migration:${name}`;
      if (await Setting.exists({ _id: key })) continue;
      const n = await fn(db);
      await Setting.updateOne({ _id: key }, { $set: { value: { at: new Date(), changed: n } } }, { upsert: true });
      if (n) console.log(`🔧 ${name}: ${n} changed`);
    }
  }));
}

module.exports = { migrate, STEPS };
