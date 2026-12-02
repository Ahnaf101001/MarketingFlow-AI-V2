// Business onboarding and dynamic product fields (SRS 5 and 6). Everything is data: a new business type with its
// fields is added in Admin → Business types, without code (FR-DYN-01, FR-ONB-05).
const { BusinessModel, BusinessCategory, BusinessSubcategory, BusinessType, ConfigTemplate, ProductFieldTemplate, TenantConfiguration, Organization, Product, ProductAttributeValue, Prescription, Brand, ContentPillar, Warehouse, Pipeline, SlaPolicy } = require("../models");
const data = require("../data/taxonomy");
const { fail } = require("../lib/errors");
const { newId } = require("../models/_base");
const { runSystem } = require("../lib/tenant");

const MODELS = ["B2C", "B2B", "D2C", "Wholesale", "Service-based"]; // the first filling; then BusinessModel decides
const models = async () => (await BusinessModel.find({ active: true }).sort({ order: 1 }).lean()).map((m) => m.name);
const FIELD_TYPES = ["text", "number", "dropdown", "multiselect", "date", "boolean", "file"];

async function seed() {
  await runSystem(async () => {
    if (!(await BusinessModel.exists({}))) await BusinessModel.insertMany(MODELS.map((name, i) => ({ key: data.slug(name), name, order: i + 1 })), { ordered: false }).catch((e) => { if (e.code !== 11000) throw e; });
    if (await BusinessCategory.exists({})) return;
    for (const name of Object.keys(data.FIELDS)) {
      const key = data.slug(name);
      await BusinessType.create({ key, name, kind: name === "Service" ? "service" : "product" });
      await ProductFieldTemplate.insertMany(data.parseFields(data.FIELDS[name]).map((f) => ({ ...f, businessTypeKey: key })));
    }
    const subs = new Map(); // stored once, mapped to every category it appears in
    for (const [i, [name, list]] of data.CATEGORIES.entries()) {
      const key = data.slug(name);
      await BusinessCategory.create({ key, name, order: i + 1 });
      for (const sub of list.split("|")) {
        const row = subs.get(sub) || { key: data.slug(sub), name: sub, categoryKeys: [], businessTypeKey: data.slug(data.typeOf(sub, i)) };
        row.categoryKeys.push(key);
        subs.set(sub, row);
      }
    }
    await BusinessSubcategory.insertMany([...subs.values()]);
    for (const [layer, source] of [["ai_workflow", data.AI_WORKFLOW], ["marketing", data.MARKETING], ["integration", data.INTEGRATION]]) {
      for (const [scope, d] of Object.entries(source)) await ConfigTemplate.create({ layer, scope, data: d });
    }
    console.log(`🌱 Taxonomy: ${data.CATEGORIES.length} categories, ${subs.size} business types of shops`);
  });
}

async function template(layer, categoryKey) {
  return (await ConfigTemplate.findOne({ layer, scope: categoryKey }).lean()) || (await ConfigTemplate.findOne({ layer, scope: "default" }).lean()) || { data: {}, version: 0 };
}
const fieldCopy = (f) => ({ key: f.key, name: f.name, type: f.type, required: f.required, multiple: f.multiple, validation: f.validation || {}, defaultValue: f.defaultValue, options: f.options, variantAxis: f.variantAxis, aiUsage: f.aiUsage, filterable: f.filterable, searchable: f.searchable, orderBlocking: f.orderBlocking, order: f.order });
const fieldsOfType = async (key) => (await ProductFieldTemplate.find({ businessTypeKey: key, active: true }).sort({ order: 1 }).lean()).map(fieldCopy);

// Onboarding: category -> subcategory -> name -> model(s), then the shop's own editable copy is made
async function generateConfiguration(org, { categoryKey, subcategoryKey, businessName, businessModels }) {
  const sub = await BusinessSubcategory.findOne({ key: subcategoryKey, active: true }).lean();
  const category = await BusinessCategory.findOne({ key: categoryKey, active: true }).lean();
  if (!category) throw fail(400, "Choose a main category");
  if (!sub || !sub.categoryKeys.includes(categoryKey)) throw fail(400, "Choose a subcategory of this category");
  if (String(businessName || "").trim().length < 2) throw fail(400, "Write the business name");
  if (String(businessName).trim().length > 100) throw fail(400, "The business name is too long (max 100 letters)");
  const known = await models(), chosen = [].concat(businessModels || []).filter((m) => known.includes(m));
  if (!chosen.length) throw fail(400, "Choose at least one business model");

  const [ai, marketing, integration, fields] = await Promise.all([template("ai_workflow", categoryKey), template("marketing", categoryKey), template("integration", categoryKey), fieldsOfType(sub.businessTypeKey)]);
  const old = await TenantConfiguration.findOne({ organizationId: org }).lean();
  const keep = new Set(old && old.subcategoryKey === subcategoryKey ? old.edited || [] : []);
  const pick = (name, fresh) => (keep.has(name) ? old[name] : fresh); // what the shop edited stays (FR-ONB-04)
  const config = await TenantConfiguration.findOneAndUpdate({ organizationId: org, single: "one" }, {
    categoryKey, subcategoryKey, businessModels: chosen, businessTypeKey: sub.businessTypeKey,
    fields: pick("fields", fields), aiWorkflow: pick("aiWorkflow", ai.data), marketing: pick("marketing", marketing.data), integration: pick("integration", integration.data),
    templateVersions: { ai_workflow: ai.version, marketing: marketing.version, integration: integration.version }, edited: [...keep],
  }, { upsert: true, new: true }).lean();
  await Organization.updateOne({ _id: org }, { name: String(businessName).trim(), onboarded: true });
  await startingData(org, String(businessName).trim(), sub.name, marketing.data);
  return config;
}

// Things every shop needs once: a brand, a warehouse, a pipeline, content pillars, an SLA
async function startingData(org, name, industry, marketing = {}) {
  if (!(await Brand.exists({ organizationId: org }))) await Brand.create({ organizationId: org, name, industry, isDefault: true });
  if (!(await Warehouse.exists({ organizationId: org }))) await Warehouse.create({ organizationId: org, name: "Main warehouse", isDefault: true });
  if (!(await Pipeline.exists({ organizationId: org }))) await Pipeline.create({ organizationId: org, name: "Sales", stages: ["new", "contacted", "qualified", "proposal", "won", "lost"], isDefault: true });
  if (!(await SlaPolicy.exists({ organizationId: org }))) await SlaPolicy.insertMany([["normal", 30, 1440], ["high", 15, 480], ["urgent", 5, 120], ["low", 120, 2880]].map(([priority, firstResponseMin, resolutionMin]) => ({ organizationId: org, name: `${priority} priority`, priority, firstResponseMin, resolutionMin })));
  if (!(await ContentPillar.exists({ organizationId: org }))) for (const [kind, share] of marketing.pillars || [["educational", 30], ["product", 40], ["promotional", 30]]) await ContentPillar.create({ organizationId: org, name: kind.replace(/_/g, " "), kind, share });
}

// The fields of the product form: the shop's own copy, or another type when the product uses one
async function formFields(org, businessTypeKey = "") {
  const config = await TenantConfiguration.findOne({ organizationId: org }).lean();
  if (config && (!businessTypeKey || businessTypeKey === config.businessTypeKey)) return { businessTypeKey: config.businessTypeKey, fields: config.fields || [] };
  const key = businessTypeKey || "general";
  return { businessTypeKey: key, fields: await fieldsOfType(key) };
}

/* ---------- values ---------- */
function cleanValue(f, raw) {
  const bad = (why) => { throw fail(400, `${f.name}: ${why}`); };
  const v = f.validation || {};
  if (raw === undefined || raw === null || raw === "" || (Array.isArray(raw) && !raw.length)) {
    if (f.defaultValue != null && f.defaultValue !== "") return f.defaultValue;
    if (f.required) bad("is required");
    return null;
  }
  if (f.type === "number") {
    const n = Number(raw);
    if (!Number.isFinite(n)) bad("write a number");
    if (v.min != null && n < v.min) bad(`must be at least ${v.min}`);
    if (v.max != null && n > v.max) bad(`must be at most ${v.max}`);
    return n;
  }
  if (f.type === "boolean") return raw === true || raw === "true" || raw === "on" || raw === 1;
  if (f.type === "date") { const d = new Date(raw); if (isNaN(d)) bad("write a date"); return d; }
  if (f.type === "dropdown" || f.type === "multiselect") {
    const list = [].concat(raw).map((x) => String(x).trim()).filter(Boolean);
    if (!f.multiple && f.type === "dropdown" && list.length > 1) bad("choose one");
    const unknown = list.find((x) => f.options?.length && !f.options.includes(x) && !f.variantAxis);
    if (unknown) bad(`"${unknown}" is not one of the options`);
    return f.type === "multiselect" || f.multiple ? list : list[0];
  }
  const text = String(raw).trim().slice(0, 1000);
  if (v.min != null && text.length < v.min) bad(`at least ${v.min} letters`);
  if (v.max != null && text.length > v.max) bad(`at most ${v.max} letters`);
  if (v.regex) { let re; try { re = new RegExp(v.regex); } catch { re = null; } if (re && !re.test(text)) bad("is not in the right format"); }
  if (f.type === "file" && v.fileTypes?.length && !/^tenants\//.test(text)) bad("upload the file first");
  return text;
}
function cleanAttributes(fields, input = {}) {
  const out = {};
  for (const f of fields) { const v = cleanValue(f, input[f.key]); if (v !== null) out[f.key] = v; }
  return out;
}

// Typed rows, so attributes can be filtered and searched (6.4)
async function saveAttributes(org, productId, fields, values) {
  await ProductAttributeValue.deleteMany({ organizationId: org, productId });
  const rows = fields.filter((f) => values[f.key] != null).map((f) => {
    const v = values[f.key], row = { organizationId: org, productId, fieldKey: f.key, type: f.type };
    if (f.type === "number") row.number = v; else if (f.type === "boolean") row.bool = v; else if (f.type === "date") row.date = v;
    else if (["dropdown", "multiselect"].includes(f.type)) row.optionRefs = [].concat(v); else row.text = String(v);
    return row;
  });
  if (rows.length) await ProductAttributeValue.insertMany(rows);
}

// Size × Colour -> one variant each, with its own SKU, price and stock. Existing variants keep their stock.
function buildVariants(fields, values, existing = [], { sku = "", stock = 0 } = {}) {
  const axes = fields.filter((f) => f.variantAxis && [].concat(values[f.key] || []).length);
  if (!axes.length) return null;
  const combos = axes.reduce((list, f) => list.flatMap((c) => [].concat(values[f.key]).map((v) => ({ ...c, [f.key]: v }))), [{}]);
  if (combos.length > 200) throw fail(400, "Too many variants (max 200). Choose fewer options.");
  return combos.map((c) => {
    const name = axes.map((f) => c[f.key]).join(" / ");
    const old = existing.find((v) => v.name === name);
    if (old) return { ...old, values: c };
    const code = axes.map((f) => String(c[f.key]).replace(/[^A-Za-z0-9]/g, "").slice(0, 4).toUpperCase()).join("-");
    return { _id: newId(), name, values: c, sku: sku ? `${sku}-${code}` : code, price: null, onHand: stock, reserved: 0, available: stock };
  });
}

// Attributes the chatbot and the content writer may use (AI Usage), as "Label: value" lines
const aiFacts = (fields, values = {}) => fields.filter((f) => f.aiUsage && values[f.key] != null && values[f.key] !== "").map((f) => `${f.name}: ${[].concat(values[f.key] === true ? "yes" : values[f.key] === false ? "no" : values[f.key] instanceof Date ? values[f.key].toISOString().slice(0, 10) : values[f.key]).join(", ")}`);

// Rules that stop an order (FR-DYN-02): set per product (product.regulated), from its template fields or by hand
function regulatedFrom(fields, values) {
  const r = {};
  for (const f of fields) if (f.orderBlocking && values[f.key] === true) r[f.orderBlocking] = true;
  return Object.keys(r).length ? r : null;
}
// -> [{ productId, name, rule, reason }] what still blocks this order
async function orderBlocks(org, productIds, phone) {
  const products = await Product.find({ organizationId: org, _id: { $in: productIds }, regulated: { $ne: null } }).select("name regulated").lean();
  const out = [];
  for (const p of products) {
    const ok = await Prescription.findOne({ organizationId: org, productId: p._id, customerPhone: phone, status: "approved" }).lean();
    if (p.regulated?.prescription && !ok) out.push({ productId: p._id, name: p.name, rule: "prescription", reason: "needs a verified prescription" });
    else if (p.regulated?.approval && !ok) out.push({ productId: p._id, name: p.name, rule: "approval", reason: "needs approval by the pharmacist" });
  }
  return out;
}

module.exports = { models, FIELD_TYPES, seed, generateConfiguration, startingData, formFields, fieldsOfType, cleanAttributes, saveAttributes, buildVariants, aiFacts, regulatedFrom, orderBlocks };
