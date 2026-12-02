// Changes of saved data that a new version needs. Each one runs once (Setting "migration:<name>") and can run again without harm.
const mongoose = require("mongoose");
const { Setting } = require("./models");
const { runSystem } = require("./lib/tenant");
const { withLock } = require("./platform/queue");

const TEST_SUB = /^Drone Store /, TEST_TYPE = /^Drone (Shop|Store) /;
const STEPS = {
  // bucket keys of the knowledge vector index for chunks made before it (FR-COM-KB-01)
  async knowledgeIndex(db) {
    const { bucketsOf } = require("./lib/vectorIndex");
    let n = 0;
    for await (const c of db.collection("knowledgechunks").find({ lsh: { $exists: false }, "vector.0": { $exists: true } }, { projection: { vector: 1 } })) n += (await db.collection("knowledgechunks").updateOne({ _id: c._id }, { $set: { lsh: bucketsOf(c.vector) } })).modifiedCount;
    return n;
  },
  // money becomes DECIMAL (FR-DATA-01): every money field of every collection, also inside arrays (order items, variants)
  async decimalMoney(db) {
    const isMoney = (t) => t.instance === "Decimal128";
    let n = 0;
    for (const model of Object.values(mongoose.models)) {
      const top = [], arrays = {};
      model.schema.eachPath((path, t) => {
        if (isMoney(t)) top.push(path);
        else if (t.schema) t.schema.eachPath((sub, st) => { if (isMoney(st)) (arrays[path] ||= []).push(sub); });
      });
      const coll = db.collection(model.collection.collectionName);
      for (const f of top) n += (await coll.updateMany({ [f]: { $type: ["double", "int", "long"] } }, [{ $set: { [f]: { $toDecimal: { $round: [`$${f}`, 2] } } } }])).modifiedCount;
      for (const [arr, subs] of Object.entries(arrays)) {
        const fix = Object.fromEntries(subs.map((s) => [s, { $cond: [{ $in: [{ $type: `$$x.${s}` }, ["double", "int", "long"]] }, { $toDecimal: { $round: [`$$x.${s}`, 2] } }, `$$x.${s}`] }]));
        n += (await coll.updateMany({ $or: subs.map((s) => ({ [`${arr}.${s}`]: { $type: ["double", "int", "long"] } })) }, [{ $set: { [arr]: { $map: { input: `$${arr}`, as: "x", in: { $mergeObjects: ["$$x", fix] } } } } }])).modifiedCount;
      }
    }
    return n;
  },
  // name blocks of every customer, for the duplicate search over all customers (FR-MKT-LEAD-03)
  async customerNameKeys(db) {
    const { nameKeysOf } = require("./lib/names");
    let n = 0, ops = [];
    for await (const c of db.collection("customers").find({ $or: [{ nameKeys: { $exists: false } }, { nameKeys: { $size: 0 } }], name: { $nin: ["", null] } }, { projection: { name: 1 } })) {
      ops.push({ updateOne: { filter: { _id: c._id }, update: { $set: { nameKeys: nameKeysOf(c.name) } } } });
      if (ops.length >= 500) { n += (await db.collection("customers").bulkWrite(ops)).modifiedCount; ops = []; }
    }
    if (ops.length) n += (await db.collection("customers").bulkWrite(ops)).modifiedCount;
    return n;
  },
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
