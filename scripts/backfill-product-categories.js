// Sorts existing products into the product-category tree (mainCategory, subCategory, format / platform / audience).
//
//   node scripts/backfill-product-categories.js          -> every workspace
//   node scripts/backfill-product-categories.js org_123  -> one workspace
//   add --dry to only count what would change
//
// Safe to run again and again: only those six fields (and categorySource "auto") are written, only when they differ,
// and a category a person chose (categorySource "manual") is never touched. No product, price, stock, photo, the
// shop's own "category" word or anything else is changed or deleted.
const mongoose = require("mongoose");
const { connectDB } = require("../src/db");
const { Product } = require("../src/models");
const { classifyMany } = require("../src/services/productCategory");
const { runSystem } = require("../src/lib/tenant");

const FIELDS = ["mainCategory", "subCategory", "format", "platform", "audience"];

// it goes over every workspace on purpose (runSystem); each write still names its own workspace
const backfill = (opts) => runSystem(() => sortAll(opts));
async function sortAll({ org = null, dry = false } = {}) {
  const q = { categorySource: { $ne: "manual" }, ...(org ? { organizationId: org } : {}) };
  const rows = await Product.find(q).select("organizationId name nameBn category info categorySource " + FIELDS.join(" ")).lean();
  const byOrg = new Map();
  for (const p of rows) { if (!byOrg.has(p.organizationId)) byOrg.set(p.organizationId, []); byOrg.get(p.organizationId).push(p); }
  const ops = [], totals = {};
  for (const list of byOrg.values()) {
    classifyMany(list).forEach((c, i) => {
      const p = list[i];
      totals[c.mainCategory || "(not sorted)"] = (totals[c.mainCategory || "(not sorted)"] || 0) + 1;
      const same = FIELDS.every((k) => (p[k] || "") === (c[k] || "")) && p.categorySource === "auto";
      if (!same) ops.push({ updateOne: { filter: { _id: p._id, organizationId: p.organizationId, categorySource: { $ne: "manual" } }, update: { $set: { ...c, categorySource: "auto" } } } });
    });
  }
  if (!dry) for (let i = 0; i < ops.length; i += 500) await Product.bulkWrite(ops.slice(i, i + 500), { ordered: false });
  return { checked: rows.length, changed: ops.length, dry, workspaces: byOrg.size, totals };
}

if (require.main === module) {
  const args = process.argv.slice(2);
  (async () => {
    await connectDB();
    const r = await backfill({ org: args.find((a) => !a.startsWith("--")) || null, dry: args.includes("--dry") });
    console.log(JSON.stringify(r, null, 2));
    await mongoose.disconnect();
  })().catch(async (e) => { console.error(e.message); await mongoose.disconnect().catch(() => {}); process.exit(1); });
}

module.exports = { backfill };
