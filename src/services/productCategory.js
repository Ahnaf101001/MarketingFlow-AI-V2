// Sorts a product into the product-category tree (src/data/productCategories.js): mainCategory + subCategory and the
// format / platform / audience filters. Works on words only (no AI call, so no paid API, AI-00).
//
//   1. the shop's own category ("Sheer Support Stockings", "Novel"), unless it is a word like "General" or "Men"
//   2. the product name (and its details) when the category says nothing or matches no rule
//   3. classifyMany: products still unsorted take the workspace's main category when nearly all its products share one
// A specific sheet group is kept as the subcategory; Books & Media and Gaming always use their fixed subcategory list.
// A choice made by a person (categorySource "manual") is never changed by the automatic sorting.
const { CATEGORIES, FACETS, RULES, GENERIC, FORMAT_RULES, PLATFORM_RULES, AUDIENCE_RULES } = require("../data/productCategories");

const BY_KEY = Object.fromEntries(CATEGORIES.map((c) => [c.key, c]));
const BY_NAME = Object.fromEntries(CATEGORIES.map((c) => [c.name.toLowerCase(), c]));
const MAIN_NAMES = CATEGORIES.map((c) => c.name);

// JavaScript's \b only knows a-z letters: this one also knows Bengali (বোরকা, শাড়ি…)
const B = "(?:(?<![\\p{L}\\p{M}\\p{N}])(?=[\\p{L}\\p{M}\\p{N}])|(?<=[\\p{L}\\p{M}\\p{N}])(?![\\p{L}\\p{M}\\p{N}]))"; // \p{M}: Bengali vowel signs are part of the word
const uni = (re) => new RegExp(re.source.replace(/\\b/g, B), "iu");
const RULES_U = RULES.map((r, i) => ({ ...r, i, test: uni(r.re) }));
const FACET_U = { format: FORMAT_RULES.map(([v, re]) => [v, uni(re)]), platform: PLATFORM_RULES.map(([v, re]) => [v, uni(re)]), audience: AUDIENCE_RULES.map(([v, re]) => [v, uni(re)]) };

const norm = (s) => String(s || "").replace(/[_|/\\]+/g, " ").replace(/\s+/g, " ").trim();
const tidySub = (s) => { const t = norm(s).slice(0, 80); return t === t.toUpperCase() && /[A-Z]{3}/.test(t) ? t.toLowerCase().replace(/(^|[\s(&-])(\p{L})/gu, (m, a, b) => a + b.toUpperCase()) : t; };
const isGeneric = (cat) => !norm(cat) || GENERIC.test(norm(cat).toLowerCase());
const firstRule = (text) => (text ? RULES_U.find((r) => r.test.test(text)) || null : null);
const facet = (kind, text) => (FACET_U[kind].find(([, re]) => re.test(text)) || [""])[0];

// The main category a person typed or picked, by name or key ("Health & Wellness", "health")
function mainOf(v) {
  const s = norm(v).toLowerCase();
  if (!s) return "";
  const c = BY_NAME[s] || BY_KEY[s] || CATEGORIES.find((x) => x.name.toLowerCase().replace(/[^a-z]/g, "") === s.replace(/[^a-z]/g, ""));
  return c ? c.name : "";
}

// { mainCategory, subCategory, format, platform, audience } for one product
function classify(p = {}) {
  const cat = norm(p.category);
  const name = norm(`${p.name || ""} ${p.nameBn || ""}`);
  const details = norm((p.info || []).map((i) => `${i.label || ""} ${i.value || ""}`).join(" "));
  const generic = isGeneric(cat);
  const byCat = generic ? null : firstRule(cat);
  const byName = firstRule(name) || firstRule(details);
  // the category decides the main category; the name may give a more specific subcategory inside it (Fantasy + Naruto = manga)
  let rule = byCat || byName;
  if (byCat && byName && byName.i < byCat.i && (byName.main === byCat.main || byName.strong)) rule = byName;
  const main = rule ? BY_KEY[rule.main] : null;
  const out = { mainCategory: main ? main.name : "", subCategory: "", format: "", platform: "", audience: "" };
  // a sheet group of two or more words is kept ("Sheer Support Stockings"); one word ("abaya", "Honey") takes the tidy name
  const sheetGroup = byCat && rule.main === byCat.main && /\s/.test(cat); // the sheet's own group of 2+ words, same main category
  if (main) out.subCategory = main.fixedSubs || !sheetGroup ? rule.sub : tidySub(cat);
  const all = `${cat} ${name} ${details}`;
  if (main?.facets?.includes("format")) out.format = facet("format", all);
  if (main?.facets?.includes("platform")) out.platform = facet("platform", all) || (/\bswitch\b/i.test(all) ? "Nintendo" : "");
  if (main?.facets?.includes("audience")) out.audience = facet("audience", cat) || facet("audience", name) || "";
  return out;
}

// Many products of one workspace (or one import): products no rule could place take the main category that
// at least 60 % of the others share, with their own category word (or "Other") as the subcategory.
function classifyMany(products) {
  const res = products.map((p) => classify(p));
  const placed = res.filter((r) => r.mainCategory);
  if (placed.length && placed.length < res.length) {
    const n = {};
    for (const r of placed) n[r.mainCategory] = (n[r.mainCategory] || 0) + 1;
    const [top, count] = Object.entries(n).sort((a, b) => b[1] - a[1])[0];
    if (count / placed.length >= 0.6) res.forEach((r, i) => { if (!r.mainCategory) { r.mainCategory = top; r.subCategory = isGeneric(products[i].category) ? "Other" : tidySub(products[i].category); } });
  }
  return res;
}

// What a person sent from a form or the importer, cleaned. Returns {} when nothing category-related was sent.
function fromInput(b = {}) {
  const out = {};
  if (b.mainCategory !== undefined) out.mainCategory = mainOf(b.mainCategory);
  if (b.subCategory !== undefined) out.subCategory = norm(b.subCategory).slice(0, 80);
  for (const k of ["format", "platform", "audience"]) if (b[k] !== undefined) { const v = norm(b[k]); out[k] = FACETS[k].values.find((x) => x.toLowerCase() === v.toLowerCase()) || ""; }
  if (out.mainCategory !== undefined) {
    const main = CATEGORIES.find((c) => c.name === out.mainCategory);
    // a filter only belongs to its own category (no "Paperback" on a phone)
    for (const k of ["format", "platform", "audience"]) if (!main?.facets?.includes(k)) out[k] = "";
    if (main?.fixedSubs && out.subCategory && !main.subs.includes(out.subCategory)) out.subCategory = main.subs[0];
    if (!out.mainCategory) out.subCategory = "";
  }
  return out;
}

// The tree for the browser (Products page, product form, importer)
const tree = () => ({ categories: CATEGORIES.map(({ key, name, icon, subs, facets = [], fixedSubs = false }) => ({ key, name, icon, subs, facets, fixedSubs })), facets: FACETS });

module.exports = { classify, classifyMany, fromInput, mainOf, tree, MAIN_NAMES, isGeneric };
