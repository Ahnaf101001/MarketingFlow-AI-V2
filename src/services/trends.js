// Trending topic research (SRS 7.3): what is rising, measured by code, never guessed by a model.
//  1. words and pairs of words that customers write more often in the last 7 days than in the 28 days before (chats + comments)
//  2. the shop's products that are asked about most
//  3. occasions in the next 30 days (the same list as the calendar)
//  4. public trending searches in Bangladesh (Google Trends RSS, public, no key), with source and time; optional, cached 6 hours
const { Message, Comment, Product } = require("../models");
const { safeFetch } = require("../lib/web");
const { normalizeText } = require("../lib/places");

const SEASONS = [["02-14", "Valentine's Day"], ["02-21", "Mother Language Day"], ["03-26", "Independence Day"], ["04-14", "Pohela Boishakh"], ["05-01", "May Day"], ["11-11", "11.11 sale"], ["11-28", "Black Friday"], ["12-16", "Victory Day"], ["12-31", "Year end"]];
const STOP = new Set("the a an and or to of in on for is are was it this that i you we me my your our ki ache ase koto dam price hi hello vai bhai apu please pls ok thanks thank ami amar apnar apni tumi na ha hoy hobe din den দিন আছে কি কত দাম ভাই আপু আমি আমার আপনার আপনি হবে না হ্যাঁ এর এটা ওটা আর ও".split(" "));
const words = (t) => normalizeText(t).split(" ").filter((w) => [...w].length > 2 && !STOP.has(w) && !/^\d+$/.test(w));

async function textsBetween(org, from, to) {
  const [m, c] = await Promise.all([
    Message.find({ organizationId: org, from: "customer", at: { $gte: from, $lt: to } }).select("text").limit(20000).lean(),
    Comment.find({ organizationId: org, createdAt: { $gte: from, $lt: to } }).select("message").limit(10000).lean(),
  ]);
  return [...m.map((x) => x.text), ...c.map((x) => x.message)].filter(Boolean);
}
function counts(texts) {
  const n = new Map(), add = (k) => n.set(k, (n.get(k) || 0) + 1);
  for (const t of texts) { const w = words(t), seen = new Set(); for (let i = 0; i < w.length; i++) { for (const k of [w[i], i + 1 < w.length ? `${w[i]} ${w[i + 1]}` : null]) if (k && !seen.has(k)) { seen.add(k); add(k); } } }
  return n;
}

let pub = { at: 0, rows: [], error: "" };
async function publicTrends() {
  if (Date.now() - pub.at < 6 * 3600e3) return pub;
  try {
    const r = await safeFetch("https://trends.google.com/trending/rss?geo=BD", { headers: { Accept: "application/rss+xml" }, signal: AbortSignal.timeout(8000) });
    const xml = r.ok ? await r.text() : "";
    const rows = [...xml.matchAll(/<item>[\s\S]*?<title>([^<]{1,120})<\/title>[\s\S]*?(?:<ht:approx_traffic>([^<]*)<\/ht:approx_traffic>)?[\s\S]*?<\/item>/g)].slice(0, 15).map((m) => ({ topic: m[1].replace(/&amp;/g, "&").trim(), traffic: m[2] || "" }));
    pub = { at: Date.now(), rows, error: r.ok ? "" : `HTTP ${r.status}`, source: "https://trends.google.com/trending/rss?geo=BD" };
  } catch (e) { pub = { at: Date.now() - 5 * 3600e3, rows: [], error: e.message.slice(0, 120), source: "https://trends.google.com/trending/rss?geo=BD" }; } // try again in an hour
  return pub;
}

async function trends(org, { now = new Date(), withPublic = true } = {}) {
  const day = 86400e3, recentFrom = new Date(+now - 7 * day), baseFrom = new Date(+now - 35 * day);
  const [recent, base, products] = await Promise.all([textsBetween(org, recentFrom, now), textsBetween(org, baseFrom, recentFrom), Product.find({ organizationId: org, archived: { $ne: true } }).select("name nameBn").lean()]);
  const a = counts(recent), b = counts(base);
  // rise = share of messages now vs before (per week), at least 3 mentions now; a small floor keeps new words from looking infinite
  const rising = [...a].filter(([, n]) => n >= 3).map(([topic, n]) => { const before = (b.get(topic) || 0) / 4; return { topic, mentions: n, before: Math.round(before * 10) / 10, rise: Math.round((n / Math.max(before, 0.5)) * 10) / 10 }; })
    .filter((x) => x.rise >= 1.5).sort((x, y) => y.rise * Math.log(1 + y.mentions) - x.rise * Math.log(1 + x.mentions)).slice(0, 15);
  const asked = products.map((p) => { const keys = [p.name, p.nameBn].filter(Boolean).map(normalizeText).filter((k) => k.length > 2); return { id: p._id, name: p.name, mentions: recent.filter((t) => { const n = normalizeText(t); return keys.some((k) => n.includes(k)); }).length }; }).filter((x) => x.mentions).sort((x, y) => y.mentions - x.mentions).slice(0, 8);
  const occasions = [];
  for (const y of [now.getFullYear(), now.getFullYear() + 1]) for (const [md, name] of SEASONS) { const d = new Date(`${y}-${md}T00:00:00Z`); const inDays = Math.ceil((d - now) / day); if (inDays >= 0 && inDays <= 30) occasions.push({ name, date: `${y}-${md}`, inDays }); }
  const p = withPublic ? await publicTrends() : null;
  return { period: { recentFrom, baseFrom, to: now }, messages: { recent: recent.length, before: base.length }, rising, products: asked, occasions: occasions.sort((x, y) => x.inDays - y.inDays), public: p ? { rows: p.rows, source: p.source, capturedAt: p.at ? new Date(p.at) : null, error: p.error } : null, note: "Counted from your own chats and comments; public searches are from Google Trends (public RSS)." };
}

module.exports = { trends, counts, words, SEASONS };
