// orderReader.ts. Reads a whole customer message into order lines, and keeps
// the conversation on one order at a time. No AI model is used here.
import { parseQuantity, WORDS, PIECE, DOZEN, HALI, PAIR, CARTON, KG, GRAM, type Product } from "./orderMath.ts";

/** codes: model numbers ("ks 32"). names: words customers use ("polo", "kitchen scale"). */
export type CatalogItem = Product & { codes?: string[]; names: string[]; brand?: string };
export type Catalog = Record<string, CatalogItem>;
export type Op = "set" | "add" | "reduce" | "remove" | "double";
/** qty null = ask. assumed = the customer gave no number, so 1 must be shown and confirmed. */
export type ReadLine = { op: Op; sku: string; qty: number | null; assumed?: boolean };
export type Ask = { code: "HOW_MANY" | "WHICH_PRODUCT" | "UNKNOWN_PRODUCT"; about: string; options?: string[] };
export type Read = {
  lines: ReadLine[]; asks: Ask[];
  joins: boolean;        // "ar", "also", "সাথে": belongs with the current order
  newOrder: boolean;     // "new order", "নতুন অর্ডার"
  previous: boolean;     // "previous order", "আগেরটা"
};

const norm = (s: string) => s.normalize("NFC").toLowerCase()
  .replace(/[০-৯]/g, d => String("০১২৩৪৫৬৭৮৯".indexOf(d)))
  .replace(/(?<![\d,])\d{1,3}(,\d{2,3})*,\d{3}(?![\d,])/g, m => m.replace(/,/g, ""))
  .replace(/(\d),(?=\d)/g, "$1 / ");                          // "10,15" is unclear, not 1015
const L = "\\p{L}\\p{M}";
const wset = (s: string) => new Set(norm(s).split(" "));
const has = (text: string, words: string) =>
  new RegExp(`(?<![${L}\\d])(?:${words.normalize("NFC")})(?![${L}\\d])`, "u").test(text);

// Numbers that are not quantities: phone, money, size, address, time, percent, order number.
const n0 = "\\d+(?:\\.\\d+)?", END = `(?![${L}])`;
const NOT_QTY = [
  `(?:\\+?88)?01[3-9](?:[\\s-]?\\d){8}(?!\\d)`, `\\d{7,}`, `ord-?\\d+`, `${n0}\\s*%`,
  `(?:৳|tk\\.?|bdt|taka|budget|বাজেট)\\s*${n0}k?`, `${n0}\\s*(?:k|হাজার|hajar|thousand|lakh|লাখ)${END}(?:\\s*(?:টাকা|taka|tk)[${L}]*)?`,
  `${n0}\\s*(?:৳|টাকা|taka|tk|bdt)[${L}]*`,
  `(?:size|saiz|সাইজ)\\s*:?\\s*\\d+`, `\\d+\\s*(?:no\\.?\\s*)?(?:size|saiz|সাইজ)${END}`,
  `(?:road|rd|house|flat|floor|sector|block|ward|lane|বাসা|রোড|বাড়ি|সেক্টর|ফ্ল্যাট|ব্লক|লেন|mirpur|মিরপুর|uttara|উত্তরা|dhanmondi|ধানমন্ডি)\\s*(?:no\\.?|নং|নম্বর|number)?\\s*[:#-]?\\s*\\d+`,
  `\\d+\\s*(?:din|দিন|days?|hours?|ghonta|ঘণ্টা|ঘন্টা|min|minutes?|মিনিট|am|pm|tarikh|তারিখ|টায়|bochor|বছর)[${L}]*`,
  `\\d+(?:st|nd|rd|th)?\\s*(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec|জানু|ফেব|মার্চ|এপ্রিল|জুন|জুলাই|আগস্ট|সেপ্টে|অক্টো|নভে|ডিসে)[${L}]*`,
  `\\d+\\s*(?:tar|টার)\\s*(?:moddhe|মধ্যে|age|আগে)`,
].map(p => new RegExp(p.normalize("NFC"), "gu"));

const SEP = wset("and ar আর এবং ও with sathe সাথে plus , ; । + & |");
const NEG = wset("না na nah no not wait sorry vul ভুল");
const EACH = wset("each every প্রতিটা প্রতিটি protita both দুইটাই দুটোই duitai");
const VAGUE = wset("কয়েকটা কিছু অনেকগুলো কয়েক koyekta kichu some few several onekgulo");
// Number words that are often ordinary words. They count only before a unit or product.
const WEAK = wset("a an at sat der one noy choy নয় আট এক");
const UNITS = [DOZEN, HALI, PAIR, CARTON, KG, GRAM];
const SUFFIX = /^(.+?)(টাই|টা|টি|খানা|ta)$/u;

type Tok = { t: "P"; skus: string[]; code: boolean } | { t: "Q"; raw: string } | { t: "SEP" | "NEG" | "EACH" | "VAGUE" | "W"; w: string };

/** True when one added, missing or changed letter separates the two words. */
function slip(a: string, b: string) {
  if (Math.abs(a.length - b.length) > 1) return false;
  let i = 0; while (i < a.length && a[i] === b[i]) i++;
  const [x, y] = [a.slice(i), b.slice(i)];
  return x.slice(1) === y.slice(1) || x === y.slice(1) || x.slice(1) === y;
}
function mentions(text: string, cat: Catalog) {
  const by = new Map<string, { skus: Set<string>; code: boolean }>();
  const put = (a: string, sku: string, code: boolean) => {
    const k = norm(a); const e = by.get(k) ?? { skus: new Set<string>(), code }; e.skus.add(sku); by.set(k, e);
  };
  for (const p of Object.values(cat)) { p.codes?.forEach(c => put(c, p.sku, true)); [p.name, ...p.names].forEach(a => put(a, p.sku, false)); }
  const found: { skus: string[]; code: boolean }[] = [];
  const flex = (a: string) => a.match(/\d+|[^\d\s-]+/g)!.map(x => x.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("[\\s-]*");
  for (const [a, e] of [...by].sort((x, y) => y[0].length - x[0].length))
    text = text.replace(new RegExp(`(?<![${L}\\d‹])${flex(a)}(?:গুলো|গুলা|টার|টির|এর|টা|টি|er|s|র)?(?![${L}\\d›])`, "gu"),
      () => ` ‹${found.push({ skus: [...e.skus], code: e.code }) - 1}› `);
  // One-letter spelling slips, such as "pollo", only when no product was recognised.
  if (!found.length) text = text.replace(new RegExp(`[${L}]{4,}`, "gu"), w => {
    const near = [...by].filter(([a, e]) => !e.code && a.length >= 4 && !a.includes(" ") && slip(a, w));
    return near.length === 1 ? ` ‹${found.push({ skus: [...near[0]![1].skus], code: false }) - 1}› ` : w;
  });
  // A known model prefix with an unknown number, such as "KS 39".
  const unknown: string[] = [];
  const pre = new Set([...by].filter(([, e]) => e.code).map(([a]) => a.match(/^[^\d]+/)?.[0].replace(/[\s-]/g, "")).filter(Boolean) as string[]);
  for (const x of pre) text = text.replace(new RegExp(`(?<![${L}\\d])${[...x].join("\\s?")}[\\s-]*\\d+(?!\\d)`, "gu"), m => { unknown.push(m.trim()); return " ◇ "; });
  return { text, found, unknown };
}

function tokenize(text: string, found: { skus: string[]; code: boolean }[], brands: Set<string>): Tok[] {
  const w = (text.match(new RegExp(`‹\\d+›|\\d+(?:\\.\\d+)?|[${L}]+|[,;।+&|×*]|\\.{2,}`, "gu")) ?? []).map(x => /^\.+$/.test(x) ? "|" : x);
  const strip = (x: string) => x in WORDS || PIECE.has(x) ? x : x.match(SUFFIX)?.[1] ?? x;
  const num = (x?: string) => !!x && (/^\d/.test(x) || Object.hasOwn(WORDS, strip(x)));
  const unit = (x?: string) => !!x && UNITS.some(u => u.has(strip(x)));
  const out: Tok[] = [];
  for (let i = 0; i < w.length; i++) {
    const x = w[i]!, next = w[i + 1];
    if (x[0] === "‹") { out.push({ t: "P", ...found[+x.slice(1, -1)]! }); continue; }
    if (EACH.has(x)) { out.push({ t: "EACH", w: x }); continue; }
    if (VAGUE.has(x)) { out.push({ t: "VAGUE", w: x }); continue; }
    const weak = WEAK.has(x) && !(num(next) || unit(next) || (next && (PIECE.has(next) || next === "more")) || (next?.[0] === "‹" && x !== "at"));
    if ((num(x) && !weak) || (unit(x) && !num(w[i - 1]))) {
      let raw = x, j = i + 1;
      const any = (s: string) => ["piece", "kg"].some(u => parseQuantity(s, { unit: u as "piece", pack: 1 }) !== null || parseQuantity(s + " dozen") !== null);
      while (j < w.length && (unit(w[j]) || PIECE.has(w[j]!) || (num(w[j]) && !/^\d/.test(w[j]!) && any(`${raw} ${w[j]}`)))) raw += " " + w[j++];
      out.push({ t: "Q", raw }); i = j - 1; continue;
    }
    if (SEP.has(x)) out.push({ t: "SEP", w: x });
    else if (NEG.has(x)) out.push({ t: "NEG", w: x });
    else if (!PIECE.has(x) && !brands.has(x)) out.push({ t: "W", w: x });
  }
  // "KS 32 Kitchen Scale" is one product. If code and name disagree, the code wins.
  for (let i = 0; i + 1 < out.length; i++) {
    const a = out[i]!, b = out[i + 1]!;
    if (a.t === "P" && b.t === "P" && (a.code !== b.code || a.skus.join() === b.skus.join())) out.splice(i--, 2, a.code ? a : b);
  }
  return out;
}

/** discussed: products already talked about, latest last. */
export function readOrder(message: string, cat: Catalog, discussed: string[] = []): Read {
  let text = norm(message).replace(/(^|[\s|])\d{1,2}\)\s+(?=\D)/g, " | ")   // list numbers "1) 2)"
    .replace(/(^|\n)\s*\d{1,2}\.\s+(?=\D)/g, " | ").replace(/[\n\r]+/g, " | ");
  const m = mentions(text, cat); text = m.text;
  for (const r of NOT_QTY) text = text.replace(r, " ◇ ");
  const newOrder = has(text, "(?:new|notun|নতুন|another|arekta|আরেকটা|next)\\s+(?:order|অর্ডার)");
  const previous = has(text, "(?:previous|old|last|ager|আগের|purono|পুরোনো)\\s*(?:order|অর্ডার|one)?|আগেরটা|আগেরটাই|agerta|agertai|continue");
  const op: Op = has(text, "বাদ|bad|remove|delete|লাগবে না|lagbe na") ? "remove"
    : has(text, "ডাবল|দ্বিগুণ|double") ? "double"
    : has(text, "কমিয়ে|কমান|কমাও|komiye|koman|komao|reduce|less") ? "reduce"
    : has(text, "আরও|আরো|aro|more|extra|add|যোগ|jog") ? "add" : "set";
  const brands = new Set(Object.values(cat).flatMap(p => p.brand ? [norm(p.brand)] : []));
  let tk = tokenize(text, m.found, brands);
  const joins = tk[0]?.t === "SEP" || op === "add" || has(text, "also|সাথে|sathe|songe|সঙ্গে");
  const asks: Ask[] = m.unknown.map(u => ({ code: "UNKNOWN_PRODUCT" as const, about: u }));

  // "12 not 1", "instead of 1" and "why 1?" cancel the number that follows.
  tk = tk.filter((t, i) => !(t.t === "Q" && i > 0 && "w" in tk[i - 1]! && /^(not|instead|why|keno|কেন)$/.test((tk[i - 1] as { w: string }).w)));
  tk = tk.filter((t, i) => !("w" in t && t.w === "not" && tk[i + 1]?.t !== "Q"));
  // "a polo, 12 pieces": the article is not the quantity.
  if (tk.filter(t => t.t === "Q").length > tk.filter(t => t.t === "P").length) tk = tk.filter(t => !(t.t === "Q" && /^an?$/.test(t.raw)));
  // Corrections: "10 ... no no 12" keeps 12. "10 na" cancels 10.
  if (op !== "remove") for (let i = 0; i < tk.length; i++) {
    if (tk[i]!.t !== "Q") continue;
    let neg = false, j = i + 1;
    for (; j < tk.length && tk[j]!.t !== "Q" && tk[j]!.t !== "P"; j++) neg ||= tk[j]!.t === "NEG";
    if (neg && (tk[j]?.t === "Q" || tk[i + 1]!.t === "NEG")) tk.splice(i--, 1);
  }
  const products = tk.filter(t => t.t === "P"), each = tk.some(t => t.t === "EACH");
  const vague = tk.some(t => t.t === "VAGUE"), qs = tk.filter(t => t.t === "Q");
  const lines: ReadLine[] = [];
  const one = (p: Tok & { t: "P" }): string | null => {
    if (p.skus.length === 1) return p.skus[0]!;
    asks.push({ code: "WHICH_PRODUCT", about: "product", options: p.skus }); return null;
  };
  const push = (sku: string | null, raws: string[]) => {
    if (!sku) return;
    let v = raws.map(r => parseQuantity(r, cat[sku]!));
    if (v.length > 1 && v.every(x => x !== null && x === v[0])) { v = [v[0]!]; raws = [raws[0]!]; } // "twelve (12)"
    if (op === "remove" && !raws.length) { lines.push({ op, sku, qty: 0 }); return; }
    if (op === "double" && !raws.length) { lines.push({ op, sku, qty: 2 }); return; }
    if (raws.length === 1 && v[0] !== null) { lines.push({ op: op === "remove" ? "reduce" : op, sku, qty: v[0]! }); return; }
    // No number anywhere: 1, shown for confirmation. Any number we could not place: ask.
    const plain = !raws.length && !vague && !qs.length && !text.includes("?") && op === "set";
    lines.push(plain ? { op, sku, qty: 1, assumed: true } : { op, sku, qty: null });
    if (!plain) asks.push({ code: "HOW_MANY", about: sku });
  };

  if (!products.length) {
    const all = each || op === "double" ? discussed : discussed.slice(-1);
    if ((qs.length || vague || op === "remove" || op === "double") && !m.unknown.length) {
      if (all.length) all.forEach(s => push(s, qs.map(q => q.raw)));
      else if (qs.length || vague) asks.push({ code: "WHICH_PRODUCT", about: qs[0]?.raw ?? "product" });
    }
  } else if (each && qs.length === 1) products.forEach(p => push(one(p), [qs[0]!.raw]));
  else {
    // Pair each product with its number, inside the part of the sentence it belongs to.
    const groups: Tok[][] = [[]];
    for (const t of tk) t.t === "SEP" ? groups.push([]) : (t.t === "P" || t.t === "Q") && groups.at(-1)!.push(t);
    const g = groups.filter(x => x.length);
    for (let i = 0; i + 1 < g.length; i++) {             // "KS 59, 10 ta" was split by the comma
      const only = (x: Tok[], k: string) => x.every(t => t.t === k);
      if (g[i]!.length === 1 && g[i + 1]!.length === 1 && ((only(g[i]!, "P") && only(g[i + 1]!, "Q")) || (only(g[i]!, "Q") && only(g[i + 1]!, "P"))))
        g.splice(i, 2, [...g[i]!, ...g[i + 1]!]);
    }
    for (const x of g) {
      const p = x.filter(t => t.t === "P"), q = x.filter(t => t.t === "Q");
      if (!p.length) { asks.push({ code: "WHICH_PRODUCT", about: q[0]!.raw }); continue; }
      const alternates = p.length === q.length && x.every((t, i) => t.t === x[i % 2]!.t);
      if (alternates || p.length === 1) p.forEach((y, i) => push(one(y), alternates ? [q[i]!.raw] : q.map(z => z.raw)));
      else p.forEach(y => push(one(y), q.length ? ["?"] : []));
    }
  }
  // Same product twice in one message: add the numbers together.
  const merged: ReadLine[] = [];
  for (const l of lines) {
    const s = merged.find(z => z.sku === l.sku && z.op === l.op);
    const at = tk.flatMap((t, i) => t.t === "P" && t.skus.includes(l.sku) ? [i] : []);
    const fixed = at.length > 1 && tk.slice(at[0], at.at(-1)).some(t => t.t === "NEG");
    if (s && fixed && l.qty !== null) { s.qty = l.qty; delete s.assumed; } // "3 bottles, no wait 4 bottles"
    else if (s && s.qty !== null && l.qty !== null && l.op !== "remove" && l.op !== "double") { s.qty += l.qty; delete s.assumed; }
    else if (!s) merged.push(l);
  }
  return { lines: merged, asks, joins, newOrder, previous };
}

// ---------- One order at a time ----------
export type Status = "draft" | "parked" | "placed" | "shipped" | "delivered" | "cancelled";
export type Items = Record<string, number>;
/** change: an edit to a placed order, waiting for the customer's yes. */
export type Order = { id: string; status: Status; items: Items; change?: Items; updatedAt: number };
export type Session = {
  orders: Order[];               // oldest first
  activeId: string | null;       // the only order that messages can change
  waiting: ReadLine[] | null;    // items for the next order, kept while the previous one is finished
  asking: boolean;               // we have asked "previous or new?"
  discussed: string[]; seq: number;
};
export type Next = "SHOW_SUMMARY" | "ASK_DETAILS" | "ASK_PREVIOUS_OR_NEW" | "CONFIRM_CHANGE" | "NOTHING";
export type Step = { session: Session; asks: Ask[]; next: Next; previousId?: string };

export const newSession = (): Session =>
  ({ orders: [], activeId: null, waiting: null, asking: false, discussed: [], seq: 0 });
export const activeOrder = (s: Session) => s.orders.find(o => o.id === s.activeId) ?? null;
/** The latest order that is unfinished, or placed but not yet shipped. */
export const openPrevious = (s: Session) => [...s.orders].reverse().find(o =>
  (o.status === "draft" || o.status === "placed" || o.status === "parked") && Object.keys(o.items).length > 0) ?? null;

function changed(items: Items, lines: ReadLine[]): Items {
  const out = { ...items };
  for (const l of lines) {
    if (l.qty === null) continue;
    const cur = out[l.sku] ?? 0;
    const q = l.op === "add" ? cur + l.qty : l.op === "reduce" ? cur - l.qty
      : l.op === "double" ? cur * l.qty : l.op === "remove" ? 0 : l.qty;
    if (q > 0) out[l.sku] = Math.round(q * 1000) / 1000; else delete out[l.sku];
  }
  return out;
}
const howMany = (lines: ReadLine[]): Ask[] =>
  lines.filter(l => l.qty === null).map(l => ({ code: "HOW_MANY", about: l.sku }));

/** Feed every order-related message through this. `now` is in milliseconds. */
export function orderStep(prev: Session, message: string, cat: Catalog, now: number): Step {
  const s = structuredClone(prev);
  const r = readOrder(message, cat, s.discussed);
  const active = activeOrder(s);
  const talk = (skus: string[]) => { for (const k of skus) s.discussed = [...s.discussed.filter(x => x !== k), k]; };
  const start = (lines: ReadLine[]) => {
    if (active?.status === "draft") active.status = "parked";       // kept, never deleted
    const o: Order = { id: `D${++s.seq}`, status: "draft", items: changed({}, lines), updatedAt: now };
    s.orders.push(o); s.activeId = o.id; s.waiting = null; s.asking = false;
    s.discussed = lines.map(l => l.sku);
  };
  const done = (asks: Ask[] = r.asks): Step => {
    const a = activeOrder(s);
    return { session: s, asks, next: asks.length ? "ASK_DETAILS" : a?.change ? "CONFIRM_CHANGE"
      : a && Object.keys(a.items).length ? "SHOW_SUMMARY" : "NOTHING" };
  };
  const askWhich = (id: string): Step => {
    s.asking = true; return { session: s, asks: [], next: "ASK_PREVIOUS_OR_NEW", previousId: id };
  };
  const edit = (o: Order, lines: ReadLine[]) => {
    if (o.status === "placed") o.change = changed(o.change ?? o.items, lines);  // needs a clear yes
    else o.items = changed(o.items, lines);
    o.updatedAt = now; talk(lines.map(l => l.sku));
  };
  const text = norm(message), open = openPrevious(s);
  const saysNew = r.newOrder || has(text, "new|new one|notun|notunta|নতুন|নতুনটা");

  if (s.waiting && saysNew && !r.lines.length) { const held = s.waiting; start(held); return done(howMany(held)); }
  if (s.asking && open) {
    if (r.joins && !r.previous) {                                   // "add it to that one"
      const held = s.waiting ?? []; s.waiting = null; s.asking = false; s.activeId = open.id;
      if (open.status === "parked") open.status = "draft";
      edit(open, held.map(l => ({ ...l, op: "add" as const }))); return done(howMany(held));
    }
    if (r.previous) {                                               // new items stay in `waiting`
      s.asking = false; s.activeId = open.id; if (open.status === "parked") open.status = "draft";
      const k = Object.keys(open.items); s.discussed = k.length === 1 ? k : []; return done([]);
    }
    if (!r.lines.length) return askWhich(open.id);
  }
  if (!r.lines.length && !(r.newOrder && open)) return done();

  const known = active?.change ?? active?.items ?? {};
  const editable = active && (active.status === "draft" || (active.status === "placed" && s.waiting && !s.asking));
  const about = r.lines.every(l => l.op !== "set" || l.sku in known);
  if (editable && !r.newOrder && r.lines.length && (about || r.joins || !Object.keys(known).length)) {
    s.asking = false; edit(active, r.lines); return done();
  }
  if (open) { s.waiting = r.lines.length ? r.lines : s.waiting ?? []; return askWhich(open.id); }
  start(r.lines); return done();
}

/** After the customer says yes to a change on a placed order. Price it again first. */
export function confirmChange(prev: Session, now: number): Session {
  const s = structuredClone(prev), o = activeOrder(s);
  if (o?.change) { o.items = o.change; delete o.change; o.updatedAt = now; }
  return s;
}
/** Call when the previous order is finished, to move on to the items kept aside. */
export function resumeWaiting(prev: Session, now: number): Session {
  const s = structuredClone(prev);
  if (!s.waiting) return s;
  const o: Order = { id: `D${++s.seq}`, status: "draft", items: changed({}, s.waiting), updatedAt: now };
  s.orders.push(o); s.activeId = o.id; s.discussed = s.waiting.map(l => l.sku); s.waiting = null; s.asking = false;
  return s;
}
