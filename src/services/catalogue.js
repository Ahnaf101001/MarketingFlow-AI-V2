// The shop's products on sale (not archived, not drafts), newest change first: read on every chat message, comment and
// photo by several rules at once. One Atlas read per shop per 30 s at most; every write to a product (price, stock,
// photo, new product, import) clears it at once here and, through Redis, in the other process (lib/shortCache.js).
const shortCache = require("../lib/shortCache");
const { Product } = require("../models");

const TTL = 30000;
// Every product write clears it (model hooks, in both processes through Redis); between writes a copy up to 30 minutes
// old is answered at once while a fresh one is read for the next message (the read takes 1-2 s from Atlas)
const STALE = 30 * 60e3;
const onSale = (org) => shortCache.memo("catalogue", org, TTL, () => Product.find({ organizationId: org, archived: { $ne: true }, status: { $nin: ["draft", "archived"] } }).sort({ updatedAt: -1 }).lean(), { stale: STALE });

// Grounded facts for an AI that must answer an open question (n8n tool search_live_catalogue, WF-COM-016 context,
// WF-MKT-007 context): the products the text names (a model code beats words), each with its live price and exact stock
// state, or an honest "not carried" with what the shop does sell. Nothing here is guessed by a model.
async function context(org, text, { max = 5 } = {}) {
  const PM = require("../lib/productMatch"), SW = require("../lib/stockWords");
  const all = await module.exports.onSale(org); // through the export: tests give their own catalogue
  const r = PM.resolve(String(text || "").slice(0, 800), all, { max });
  const list = r.best ? [r.best] : r.candidates.map((c) => c.p).slice(0, max);
  const fact = (p) => {
    const s = SW.stockState(p);
    return { id: p._id, name: p.name, price: SW.priceText(p), stock: s.state, available: Number.isFinite(s.available) ? s.available : null, line: SW.listLine(p, "en") };
  };
  const out = { products: list.map(fact), ambiguous: !r.best && list.length > 1, notCarried: null, categories: [], top: [] };
  if (!list.length) {
    out.notCarried = PM.notCarried(text, all) || null;
    out.categories = [...new Set(all.map((p) => p.mainCategory || p.category).filter(Boolean))].slice(0, 8);
    out.top = all.filter(SW.inStock).slice(0, 5).map(fact);
  }
  out.text = out.products.length
    ? `${out.ambiguous ? "Several products may be meant (ask which one):\n" : ""}${out.products.map((p) => p.line).join("\n")}`
    : `${out.notCarried ? `The shop does not sell "${out.notCarried}".\n` : "No product named.\n"}Categories: ${out.categories.join(", ") || "-"}\nIn stock now:\n${out.top.map((p) => p.line).join("\n") || "-"}`;
  return out;
}

module.exports = { onSale, context, TTL };
