// Business knowledge (SRS 9.2): sources are read, split into items, wait for a person's approval, and only then are
// searched for answers. Prices, stock and opening hours are never taken from here: they come live from the database.
const crypto = require("crypto");
const { KnowledgeSource, KnowledgeItem, KnowledgeChunk, KnowledgeConflict, SocialAccount, Organization } = require("../models");
const vix = require("../lib/vectorIndex");
const { fail } = require("../lib/errors");
const { graph } = require("../lib/graph");
const { decrypt } = require("../lib/crypto");
const { normalizeText } = require("../lib/places");
const { fetchPage, textOf, linksOf, metaOf } = require("../lib/web");
const storage = require("../platform/storage");
const gateway = require("../ai/gateway");
const V = require("../ai/validate");
const { notify } = require("../lib/notify");
const { runSystem, runTenant } = require("../lib/tenant");

// the hash of a fact stays as it was saved (no NFC step), so a fact found again on the next sync is not added twice
const hash = (s) => crypto.createHash("sha256").update(` ${String(s || "").toLowerCase().replace(/[’'`]/g, "").replace(/[^\p{L}\p{M}\p{N}]+/gu, " ").trim()} `).digest("hex").slice(0, 32);
const TOPICS = ["delivery", "returns", "refund", "payment", "pricing", "hours", "location", "contact", "products", "faq", "warranty", "about", "general"];
const TOPIC_WORDS = [["delivery", /deliver|shipping|courier|ডেলিভারি|কুরিয়ার/i], ["returns", /return|exchange|ফেরত|বদল/i], ["refund", /refund|রিফান্ড|টাকা ফেরত/i], ["payment", /payment|bkash|nagad|cash|পেমেন্ট|বিকাশ|নগদ/i], ["hours", /open|close|hours|am\b|pm\b|খোলা|বন্ধ|সময়/i], ["location", /address|branch|showroom|location|ঠিকানা|শাখা|শোরুম/i], ["contact", /phone|email|whatsapp|call|ফোন|যোগাযোগ/i], ["warranty", /warranty|guarantee|ওয়ারেন্টি/i], ["faq", /\?|^q:|প্রশ্ন/im], ["pricing", /price|৳|taka|টাকা|দাম/i]];
const topicOf = (t) => (TOPIC_WORDS.find(([, re]) => re.test(t)) || ["general"])[0];

/* ---------- reading the sources ---------- */
async function fileText(buffer, mime) {
  if (mime === "application/pdf") { const { extractText, getDocumentProxy } = await import("unpdf"); return (await extractText(await getDocumentProxy(new Uint8Array(buffer)), { mergePages: true })).text; }
  if (/wordprocessingml|docx/.test(mime)) return (await require("mammoth").extractRawText({ buffer })).value;
  if (/spreadsheetml|xlsx/.test(mime)) {
    const ExcelJS = require("exceljs"), wb = new ExcelJS.Workbook();
    await wb.xlsx.load(buffer);
    return wb.worksheets.map((ws) => { const rows = []; ws.eachRow((r) => rows.push(r.values.slice(1).map((c) => (c && typeof c === "object" ? c.text || c.result || "" : c ?? "")).join(" | "))); return `## ${ws.name}\n${rows.join("\n")}`; }).join("\n\n");
  }
  return buffer.toString("utf8");
}

// robots.txt of the website: only pages it allows are read
async function robotsOf(site) {
  const r = await fetchPage(new URL("/robots.txt", site).href).catch(() => null);
  const rules = [];
  let mine = false;
  for (const line of String(r?.html || "").split("\n")) {
    const [k, ...v] = line.split("#")[0].split(":");
    const key = k.trim().toLowerCase(), value = v.join(":").trim();
    if (key === "user-agent") mine = value === "*" || /marketingflow/i.test(value);
    if (mine && key === "disallow" && value) rules.push(value);
  }
  return (url) => { const p = new URL(url).pathname; return !rules.some((x) => p.startsWith(x.replace(/\*.*$/, ""))); };
}

async function readSource(org, s) {
  if (s.kind === "file") return [{ title: s.title, text: await fileText(await storage.get(s.file, org), s.url || "text/plain") }];
  if (s.kind === "text") return [{ title: s.title, text: s.url }];
  if (s.kind === "facebook") {
    const page = await SocialAccount.findOne({ organizationId: org, platform: "Facebook" }).select("+accessToken");
    if (!page) throw fail(400, "Connect a Facebook Page first");
    const token = decrypt(page.accessToken);
    const i = await graph(`/${page.accountId}`, { token, params: { fields: "name,about,description,phone,emails,website,single_line_address,category,hours" } }).catch(() => ({ name: page.accountName }));
    const posts = await graph(`/${page.accountId}/posts`, { token, params: { fields: "message", limit: 30 } }).catch(() => ({ data: [] }));
    const about = [i.name && `Name: ${i.name}`, i.about, i.description, i.phone && `Phone: ${i.phone}`, i.emails?.length && `Email: ${i.emails.join(", ")}`, i.single_line_address && `Address: ${i.single_line_address}`, i.hours && `Hours: ${JSON.stringify(i.hours)}`].filter(Boolean).join("\n");
    return [{ title: "Facebook Page", text: about }, ...posts.data.filter((p) => p.message?.length > 60).map((p) => ({ title: "Page post", text: p.message }))];
  }
  if (s.kind === "website") {
    const home = await fetchPage(s.url);
    const allowed = await robotsOf(home.url);
    if (!allowed(home.url)) throw fail(400, "The website's robots.txt doesn't allow reading it");
    const useful = /(about|delivery|shipping|return|refund|exchange|faq|contact|polic|terms|store|branch|payment|size|help|warranty)/i;
    const links = linksOf(home.html, home.url).filter((l) => allowed(l.url) && (useful.test(l.url) || useful.test(l.label))).slice(0, 10);
    const pages = [home, ...(await Promise.all(links.map((l) => fetchPage(l.url).catch(() => null))))].filter(Boolean);
    const seen = new Map();
    const lined = pages.map((p) => ({ p, lines: textOf(p.html).split("\n").filter((x) => x.trim().length > 2) }));
    for (const { lines } of lined) for (const l of new Set(lines)) seen.set(l, (seen.get(l) || 0) + 1);
    return lined.map(({ p, lines }) => ({ title: metaOf(p.html).title || p.url, text: lines.filter((l) => lined.length < 3 || seen.get(l) < lined.length * 0.6).join("\n").slice(0, 12000) }));
  }
  if (s.kind === "api") { const r = await fetchPage(s.url); return [{ title: s.title, text: String(r.html).slice(0, 20000) }]; }
  throw fail(400, "Unknown source");
}

// Facts out of a page: the model writes short facts, checked against the page. No model: paragraphs are used as they are.
async function extract(org, title, text) {
  const body = String(text || "").trim().slice(0, 7000);
  if (body.length < 25) return [];
  const paragraphs = () => body.split(/\n\s*\n|(?=^#{1,3} )/m).flatMap((p) => (p.length > 900 ? p.match(/[\s\S]{1,900}(?=\s|$)/g) || [] : [p])).map((p) => p.trim()).filter((p) => p.length > 25).slice(0, 40).map((p) => ({ topic: topicOf(p), title: title.slice(0, 80), text: p }));
  const r = await gateway.run({
    org, task: "knowledge.extract", json: true, schema: null, maxTokens: 900, cacheTags: ["knowledge"],
    system: `From a page of a business, write the facts a customer may ask about (delivery, returns, payment, hours, addresses, contact, FAQ, warranty, services). Each fact: one topic from ${TOPICS.join(", ")} and one or two sentences in the page's language. Only facts that are written there, with the same numbers. No marketing text. Return JSON only: {"facts":[{"topic":"","title":"","text":""}]}`,
    user: `PAGE: ${title}\n${V.untrusted(body, "page")}`,
    validate: (d) => { if (!Array.isArray(d?.facts)) return ["facts is missing"]; const bad = V.ungrounded(d.facts.map((f) => f.text).join("\n"), V.amountsIn(body).concat(V.percentsIn(body))); return bad.length ? [`amounts not on the page: ${bad.slice(0, 3).join(", ")}`] : []; },
    degraded: () => ({ facts: paragraphs() }),
  });
  return (r.data.facts || []).filter((f) => String(f?.text || "").length > 10).slice(0, 40).map((f) => ({ topic: TOPICS.includes(f.topic) ? f.topic : topicOf(f.text), title: String(f.title || title).slice(0, 100), text: String(f.text).slice(0, 1500) }));
}

async function sync(org, sourceId) {
  const s = await KnowledgeSource.findOne({ _id: sourceId, organizationId: org });
  if (!s) throw fail(404, "Source not found");
  s.status = "reading"; await s.save();
  try {
    const parts = await readSource(org, s);
    const h = hash(parts.map((p) => p.text).join("\n"));
    if (h === s.hash) { Object.assign(s, { status: "ready", lastSyncAt: new Date(), error: "" }); await s.save(); return { added: 0, unchanged: true }; }
    let added = 0;
    const fresh = new Set();
    for (const p of parts) for (const f of await extract(org, p.title, p.text)) {
      const fh = hash(f.text);
      fresh.add(fh);
      if (await KnowledgeItem.exists({ organizationId: org, hash: fh, status: { $in: ["pending", "approved", "rejected"] } })) continue;
      const item = await KnowledgeItem.create({ organizationId: org, sourceId: s._id, ...f, language: V.detectLanguage(f.text), hash: fh, extractedAt: new Date(), createdBy: "extraction" });
      await findConflicts(org, item);
      added++;
    }
    // facts of this source that are not there any more
    const old = await KnowledgeItem.find({ organizationId: org, sourceId: s._id, status: "approved" }).lean();
    const gone = s.hash ? old.filter((o) => !fresh.has(o.hash)) : [];
    for (const o of gone) await KnowledgeItem.updateOne({ _id: o._id, organizationId: org }, { status: "outdated" });
    Object.assign(s, { status: "ready", hash: h, lastSyncAt: new Date(), error: "" });
    await s.save();
    if (added || gone.length) await notify(org, "Knowledge needs your review", `${added} new facts${gone.length ? `, ${gone.length} may be outdated` : ""} from ${s.title}`, "knowledge");
    await gateway.invalidate(org, "knowledge", "support");
    return { added, outdated: gone.length };
  } catch (e) {
    Object.assign(s, { status: "failed", error: e.message, lastSyncAt: new Date() });
    await s.save();
    throw e;
  }
}

// Two facts of the same topic with different amounts or days (e.g. two delivery charges). Money and days are compared
// apart, and only when both facts give that kind of number: "1-2 days" and "80 taka, 1-2 days" agree, they don't conflict.
// One set inside the other is no conflict either (a fact that lists more zones repeats the other one's numbers).
const factNumbers = (t) => ({
  money: new Set(V.amountsIn(t)),
  days: new Set([...String(t).matchAll(/(\d+)\s*(?:days?|hours?|দিন|ঘণ্টা)/gi)].map((m) => Number(m[1]))),
});
const inside = (a, b) => [...a].every((n) => b.has(n));
const disagree = (a, b) => ["money", "days"].some((k) => a[k].size && b[k].size && !inside(a[k], b[k]) && !inside(b[k], a[k]));
const keyWords = (t) => normalizeText(t).split(" ").filter((w) => w.length > 3);
async function findConflicts(org, item) {
  const mine = factNumbers(item.text);
  if (!mine.money.size && !mine.days.size) return;
  const others = await KnowledgeItem.find({ organizationId: org, topic: item.topic, status: { $in: ["approved", "pending"] }, _id: { $ne: item._id } }).limit(200).lean();
  const words = new Set(keyWords(item.text));
  for (const o of others) {
    if (!disagree(mine, factNumbers(o.text))) continue;
    const shared = keyWords(o.text).filter((w) => words.has(w)).length / Math.max(3, Math.min(words.size, keyWords(o.text).length));
    if (shared < 0.5) continue;
    await KnowledgeItem.updateOne({ _id: item._id, organizationId: org }, { $addToSet: { conflictWith: o._id } });
    await KnowledgeItem.updateOne({ _id: o._id, organizationId: org }, { $addToSet: { conflictWith: item._id } });
    await KnowledgeConflict.create({ organizationId: org, topic: item.topic, itemIds: [item._id, o._id], reason: `Different numbers: "${item.text.slice(0, 90)}" / "${o.text.slice(0, 90)}"` });
    await notify(org, "Two facts don't agree", `${item.topic}: please choose the right one`, "knowledge");
  }
}

/* ---------- approval + search index ---------- */
const terms = (t) => [...new Set(normalizeText(t).split(" ").filter((w) => w.length > 1))].slice(0, 200);
async function index(org, item) {
  await KnowledgeChunk.deleteMany({ organizationId: org, itemId: item._id });
  const parts = item.text.length > 800 ? item.text.match(/[\s\S]{1,700}(?=\s|$)/g) : [item.text];
  const texts = parts.map((p) => `${item.title}: ${p}`);
  const e = await gateway.embed(org, texts);
  await KnowledgeChunk.insertMany(texts.map((text, i) => ({ organizationId: org, itemId: item._id, text: parts[i].trim(), vector: e?.vectors[i] || [], model: e?.model || "", terms: terms(`${item.topic} ${text}`), lsh: vix.bucketsOf(e?.vectors[i]) })));
}
// Builds the search index (embeddings + words) of every approved fact again, e.g. after a change of the embedding model.
// Who approved what and when stays as it is.
async function reindex(org) {
  const items = await KnowledgeItem.find({ organizationId: org, status: "approved" });
  for (const item of items) await index(org, item);
  await gateway.invalidate(org, "knowledge", "support");
  return items.length;
}
async function approve(org, id, user) {
  const item = await KnowledgeItem.findOne({ _id: id, organizationId: org });
  if (!item) throw fail(404, "Fact not found");
  Object.assign(item, { status: "approved", approvedBy: user.name, approvedAt: new Date() });
  await item.save();
  await index(org, item);
  await gateway.invalidate(org, "knowledge", "support");
  return item.toObject();
}
async function reject(org, id, user) {
  const item = await KnowledgeItem.findOneAndUpdate({ _id: id, organizationId: org }, { status: "rejected", approvedBy: user.name, approvedAt: new Date() }, { new: true }).lean();
  if (!item) throw fail(404, "Fact not found");
  await KnowledgeChunk.deleteMany({ organizationId: org, itemId: id });
  await gateway.invalidate(org, "knowledge", "support");
  return item;
}
async function save(org, { id, topic, title, text, expiresAt }, user) {
  if (String(text || "").trim().length < 5) throw fail(400, "Write the fact");
  const set = { topic: TOPICS.includes(topic) ? topic : topicOf(text), title: String(title || "").slice(0, 100), text: String(text).slice(0, 2000), hash: hash(text), language: V.detectLanguage(text), expiresAt: expiresAt || null };
  const item = id ? await KnowledgeItem.findOneAndUpdate({ _id: id, organizationId: org }, { ...set, status: "pending" }, { new: true }) : await KnowledgeItem.create({ organizationId: org, ...set, extractedAt: new Date(), createdBy: user.id });
  if (!item) throw fail(404, "Fact not found");
  await KnowledgeChunk.deleteMany({ organizationId: org, itemId: item._id });
  await findConflicts(org, item);
  return item.toObject();
}
async function resolveConflict(org, id, keepId, user) {
  const c = await KnowledgeConflict.findOne({ _id: id, organizationId: org, status: "open" });
  if (!c) throw fail(404, "Conflict not found");
  if (!c.itemIds.includes(keepId)) throw fail(400, "Choose one of the facts");
  for (const i of c.itemIds) if (i !== keepId) await reject(org, i, user);
  await KnowledgeItem.updateMany({ organizationId: org, _id: { $in: c.itemIds } }, { $pull: { conflictWith: { $in: c.itemIds } } });
  await approve(org, keepId, user);
  Object.assign(c, { status: "resolved", resolvedBy: user.name });
  await c.save();
  return c.toObject();
}

// -> { facts: [{ id, topic, title, text, score }], conflict } Only approved facts, not expired, of this shop.
async function search(org, query, { limit = 6, minScore = 0.3 } = {}) {
  const q = terms(query);
  if (!q.length) return { facts: [], conflict: false };
  const now = new Date();
  const items = await KnowledgeItem.find({ organizationId: org, status: "approved", $or: [{ expiresAt: null }, { expiresAt: { $gt: now } }] }).select("topic title text conflictWith sourceId").limit(3000).lean();
  if (!items.length) return { facts: [], conflict: false };
  const ok = new Map(items.map((i) => [i._id, i]));
  // vector index (lib/vectorIndex.js): only the chunks in the question's buckets or with one of its words are read
  const e = (await KnowledgeChunk.exists({ organizationId: org, "vector.0": { $exists: true } })) ? await gateway.embed(org, [query]).catch(() => null) : null;
  const v = e?.vectors[0];
  // words indexed before the NFC step may hold the one-character য় ড় ঢ়: both spellings are looked for
  const legacy = (w) => w.replace(/\u09AF\u09BC/g, "\u09DF").replace(/\u09A1\u09BC/g, "\u09DC").replace(/\u09A2\u09BC/g, "\u09DD");
  const or = [{ terms: { $in: [...new Set([...q, ...q.map(legacy)])] } }, ...(v ? [{ lsh: { $in: vix.probesOf(v) } }, { lsh: { $size: 0 }, "vector.0": { $exists: true } }] : [])];
  const chunks = await KnowledgeChunk.find({ organizationId: org, itemId: { $in: [...ok.keys()] }, $or: or }).select("itemId text vector model terms").limit(2000).lean();
  const cosine = vix.cosine;
  const topic = topicOf(query);
  const best = new Map();
  for (const c of chunks) {
    const item = ok.get(c.itemId);
    if (!item) continue;
    const have = new Set(c.terms.map((t) => t.normalize("NFC")));
    const words = q.filter((w) => have.has(w)).length / q.length;
    const meaning = v && c.vector.length === v.length && c.model === e.model ? cosine(v, c.vector) : 0;
    const s = meaning ? meaning * 0.8 + words * 0.2 + (item.topic === topic ? 0.05 : 0) : words * 0.7 + (item.topic === topic && topic !== "general" ? 0.3 : 0);
    if (s >= minScore && s > (best.get(c.itemId)?.score || 0)) best.set(c.itemId, { id: c.itemId, topic: item.topic, title: item.title, text: item.text, score: Math.round(s * 100) / 100, conflict: item.conflictWith?.length > 0 });
  }
  const facts = [...best.values()].sort((a, b) => b.score - a.score).slice(0, limit);
  return { facts: facts.filter((f) => !f.conflict), conflict: facts.slice(0, 3).some((f) => f.conflict) };
}

// Scheduled: sources with their own rhythm, and facts whose date is over
async function syncDue() {
  const rows = await runSystem(() => KnowledgeSource.find({ syncEveryHours: { $gt: 0 } }).lean());
  for (const s of rows) {
    if (s.lastSyncAt && Date.now() - s.lastSyncAt < s.syncEveryHours * 3600e3) continue;
    await runTenant(s.organizationId, () => sync(s.organizationId, s._id)).catch((e) => console.warn("knowledge:", e.message));
  }
  const old = await runSystem(() => KnowledgeItem.find({ status: "approved", expiresAt: { $lt: new Date(), $ne: null } }).limit(200).lean());
  for (const i of old) await runTenant(i.organizationId, async () => { await KnowledgeItem.updateOne({ _id: i._id, organizationId: i.organizationId }, { status: "outdated" }); await notify(i.organizationId, "A fact is outdated", i.text.slice(0, 120), "knowledge"); });
}

module.exports = { TOPICS, sync, extract, findConflicts, reindex, numbersDisagree: (a, b) => disagree(factNumbers(a), factNumbers(b)), approve, reject, save, resolveConflict, search, syncDue, fileText, topicOf, orgName: (org) => Organization.findById(org).select("name").lean() };
