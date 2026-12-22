// fulfilment.ts. Order risk, delivery speed, courier choice and dashboard alerts.
// Plain code: the same input always gives the same answer. Every number that
// matters is a setting, so each business can change it.
import type { Zone } from "./orderMath.ts";

export type Settings = {
  risk: { verifyFrom: number; holdFrom: number; weakCap: number; points: Record<Signal, number>; duplicateMinutes: number };
  codMaxWithoutAdvance: number;      // cash on delivery above this needs an advance
  highValueFrom: number;             // staff priority only, never a charge
  approvalFrom: number;              // a person approves at or above this
  autoDispatch: boolean;             // book the courier without staff
  courier: { sameArea: number; sameZone: number; knownCustomer: number; success: number; load: number; sameRoute: number };
};
export type Signal =
  | "BAD_PHONE" | "DUMMY_PHONE" | "PLACEHOLDER_NAME" | "SHORT_ADDRESS" | "AREA_MISMATCH"
  | "PAST_REFUSAL" | "REPEAT_REFUSAL" | "DUPLICATE_ORDERS" | "HIGH_COD" | "UNVERIFIED_PAYMENT_CLAIM"
  | "GOOD_HISTORY" | "ADVANCE_VERIFIED";

/** Starting values. Tune them on real orders before switching holds on. */
export const DEFAULTS: Settings = {
  risk: { verifyFrom: 35, holdFrom: 70, weakCap: 30, duplicateMinutes: 60, points: {
    BAD_PHONE: 40, DUMMY_PHONE: 45, PLACEHOLDER_NAME: 15, SHORT_ADDRESS: 10, AREA_MISMATCH: 15,
    PAST_REFUSAL: 25, REPEAT_REFUSAL: 50, DUPLICATE_ORDERS: 25, HIGH_COD: 20, UNVERIFIED_PAYMENT_CLAIM: 25,
    GOOD_HISTORY: -25, ADVANCE_VERIFIED: -40 } },
  codMaxWithoutAdvance: 10000, highValueFrom: 10000, approvalFrom: 10000, autoDispatch: false,
  courier: { sameArea: 35, sameZone: 15, knownCustomer: 15, success: 20, load: 20, sameRoute: 10 },
};

export type DeliveryOrder = {
  id: string; name: string; phone: string; address: string; zone: Zone; area: string;
  areaMatchesDistrict?: boolean; total: number; codDue: number; createdAt: number;
  paymentClaimed?: boolean; advanceVerified?: boolean; speed: "standard" | "express";
  risk?: Risk; approvedBy?: string; holdClearedBy?: string; courierId?: string;
};
/** Counts from this business's own records only. */
export type History = { delivered: number; refused: number; recentOrders: number[] };

// ---------- 1. Order risk ----------
export const cleanPhone = (p: string) => p.normalize("NFC")
  .replace(/[০-৯]/g, d => String("০১২৩৪৫৬৭৮৯".indexOf(d))).replace(/[\s()-]/g, "").replace(/^\+?88(?=01)/, "");
export type Risk = { score: number; level: "low" | "verify" | "hold"; reasons: Signal[] };

export function scoreRisk(o: DeliveryOrder, h: History, s: Settings = DEFAULTS): Risk {
  const why = new Set<Signal>(), phone = cleanPhone(o.phone);
  if (!/^01[3-9]\d{8}$/.test(phone)) why.add("BAD_PHONE");
  else if (/(\d)\1{6,}/.test(phone) || /12345678$/.test(phone)) why.add("DUMMY_PHONE");
  if (/^(test|testing|asdf\w*|qwer\w*|xyz|abc|na|none|fake|[^\p{L}]*|(.)\2{2,})$/iu.test(o.name.trim())) why.add("PLACEHOLDER_NAME");
  if (o.address.trim().split(/[\s,]+/).filter(Boolean).length < 3) why.add("SHORT_ADDRESS");
  if (o.areaMatchesDistrict === false) why.add("AREA_MISMATCH");
  if (h.refused >= 2 && h.refused > h.delivered) why.add("REPEAT_REFUSAL");
  else if (h.refused >= 1) why.add("PAST_REFUSAL");
  if (h.recentOrders.filter(t => o.createdAt - t >= 0 && o.createdAt - t <= s.risk.duplicateMinutes * 60000).length >= 2) why.add("DUPLICATE_ORDERS");
  if (o.codDue > s.codMaxWithoutAdvance && !o.advanceVerified) why.add("HIGH_COD");
  if (o.paymentClaimed && !o.advanceVerified) why.add("UNVERIFIED_PAYMENT_CLAIM");
  if (h.delivered >= 2 && h.delivered > h.refused * 3) why.add("GOOD_HISTORY");
  if (o.advanceVerified) why.add("ADVANCE_VERIFIED");
  // Weak signs can never, together, reach the verify limit. Many real addresses are short.
  const weak: Signal[] = ["PLACEHOLDER_NAME", "SHORT_ADDRESS", "AREA_MISMATCH"];
  const sum = (f: (x: Signal) => boolean) => [...why].filter(f).reduce((a, x) => a + s.risk.points[x], 0);
  const score = Math.max(0, Math.min(100, Math.min(s.risk.weakCap, sum(x => weak.includes(x))) + sum(x => !weak.includes(x))));
  return { score, level: score >= s.risk.holdFrom ? "hold" : score >= s.risk.verifyFrom ? "verify" : "low", reasons: [...why] };
}

// ---------- 2. Urgency and value ----------
const URGENT = /(?<![\p{L}\p{M}])(urgent(ly)?|emergency|asap|same[\s-]?day|express|fast delivery|jorur[iu]|joldi|taratari|(ajke?i?|aj) (er moddhe|lagbe)|ajkei|আজকেই|আজই|আজকের মধ্যে|জরুরি|জরুরী|তাড়াতাড়ি|দ্রুত|কাল সকালের মধ্যে|kal sokal\w* (er )?moddhe|need it (today|tonight|tomorrow))(?![\p{L}\p{M}])/iu;
const NOT_URGENT = /(not|no|isn'?t) (that |so )?(urgent|rush|hurry)|(urgent|joruri|jorur[iu]|জরুরি|taratari|তাড়াতাড়ি) (na|noy|nei|না|নয়|নেই)(?![\p{L}\p{M}])|no rush/iu;
/** Pass complaint = true for complaint intents, so an angry "urgent!" is not an express order. */
export const isUrgent = (message: string, complaint = false) => {
  const t = message.normalize("NFC");
  return !complaint && URGENT.test(t) && !NOT_URGENT.test(t);
};
export type Priority = "urgent" | "high" | "normal";
/** Urgent = express bought. High = large order. Only express adds a charge. */
export const priorityOf = (o: Pick<DeliveryOrder, "speed" | "total">, s: Settings = DEFAULTS): Priority =>
  o.speed === "express" ? "urgent" : o.total >= s.highValueFrom ? "high" : "normal";
/** Work queue: urgent first, then high value, then oldest. */
export const sortQueue = <T extends DeliveryOrder>(list: T[], s: Settings = DEFAULTS): T[] => {
  const rank = { urgent: 0, high: 1, normal: 2 };
  return [...list].sort((a, b) => rank[priorityOf(a, s)] - rank[priorityOf(b, s)] || a.createdAt - b.createdAt);
};

// ---------- 3. Courier choice ----------
export type Courier = {
  id: string; name: string; active: boolean; zones: Zone[]; areas: string[];
  expressZones: Zone[]; maxCod: number; capacity: number;
  current: { area: string }[];                      // parcels assigned and not finished
  record: Record<string, { ok: number; failed: number }>;  // results by area
  customersServed: string[];                        // clean phone numbers
};
export type Choice = { courierId: string; score: number; why: string[]; book: boolean } | { courierId: null; why: string[] };

/** The one gate before any parcel is created. */
export const canDispatch = (o: DeliveryOrder, s: Settings = DEFAULTS): string | null =>
  !o.risk ? "risk not checked"
  : o.risk.level === "hold" && !o.holdClearedBy ? "on hold until a person clears it"
  : o.risk.level === "verify" && !o.advanceVerified && !o.holdClearedBy ? "waiting for verification"
  : o.total >= s.approvalFrom && !o.approvedBy ? "waiting for approval" : null;

export function assignCourier(o: DeliveryOrder, couriers: Courier[], s: Settings = DEFAULTS): Choice {
  const stop = canDispatch(o, s);
  if (stop) return { courierId: null, why: [stop] };
  const w = s.courier, area = o.area.trim().toLowerCase(), same = (a: string) => a.trim().toLowerCase() === area;
  const fit = couriers.filter(c => c.active && c.zones.includes(o.zone) && c.maxCod >= o.codDue
    && c.current.length < c.capacity && (o.speed !== "express" || c.expressZones.includes(o.zone)));
  if (!fit.length) return { courierId: null, why: ["no courier fits: staff must choose"] };
  const scored = fit.map(c => {
    const r = Object.entries(c.record).find(([a]) => same(a))?.[1] ?? { ok: 0, failed: 0 };
    const rate = (r.ok + 3) / (r.ok + r.failed + 4);          // new couriers start near 75%
    const local = c.areas.some(same), route = c.current.some(p => same(p.area));
    const known = c.customersServed.includes(cleanPhone(o.phone));
    const score = (local ? w.sameArea : w.sameZone) + (known ? w.knownCustomer : 0) + (route ? w.sameRoute : 0)
      + w.success * rate + w.load * (1 - c.current.length / c.capacity);
    return { c, score: Math.round(score * 10) / 10, why: [
      local ? `works in ${o.area}` : "covers the zone", ...(known ? ["delivered to this customer before"] : []),
      ...(route ? [`already has a parcel for ${o.area}`] : []),
      `${Math.round(rate * 100)}% success estimate here`, `${c.current.length} of ${c.capacity} parcels`,
      ...(o.speed === "express" ? ["offers express"] : [])] };
  }).sort((a, b) => b.score - a.score || a.c.current.length - b.c.current.length || a.c.id.localeCompare(b.c.id));
  const best = scored[0]!;
  return { courierId: best.c.id, score: best.score, why: best.why, book: s.autoDispatch };
}
/** Assign a whole queue, most urgent first, counting each new parcel. */
export function assignAll(orders: DeliveryOrder[], couriers: Courier[], s: Settings = DEFAULTS) {
  const pool = structuredClone(couriers);
  return sortQueue(orders, s).map(o => {
    const choice = assignCourier(o, pool, s);
    if (choice.courierId) pool.find(c => c.id === choice.courierId)!.current.push({ area: o.area });
    return { orderId: o.id, choice };
  });
}

// ---------- 4. Dashboard alerts ----------
export type Alert = { key: string; type: "URGENT_ORDER" | "ORDER_ON_HOLD" | "NEEDS_COURIER" | "LOW_STOCK" | "OUT_OF_STOCK";
  level: "critical" | "high" | "warning"; text: string; link: string };
export type StockRow = { sku: string; name: string; onHand: number; reserved: number; alertAt: number; soldPerDay?: number };

export function orderAlerts(o: DeliveryOrder, choice?: Choice): Alert[] {
  const out: Alert[] = [], link = `#orders/${o.id}`;
  if (o.speed === "express") out.push({ key: `urgent:${o.id}`, type: "URGENT_ORDER", level: "high", link,
    text: `Fast delivery: ${o.id}, ${o.area}, ৳${o.total.toLocaleString("en-US")}${choice?.courierId ? `, ${choice.courierId}` : ", no courier yet"}` });
  if (o.risk?.level === "hold" && !o.holdClearedBy) out.push({ key: `hold:${o.id}`, type: "ORDER_ON_HOLD", level: "high", link,
    text: `Check ${o.id}: ${o.risk.reasons.join(", ")}` });
  if (choice && !choice.courierId && !canDispatch(o)) out.push({ key: `courier:${o.id}`, type: "NEEDS_COURIER", level: o.speed === "express" ? "critical" : "warning", link,
    text: `${o.id} needs a courier: ${choice.why.join(", ")}` });
  return out;
}
export function stockAlerts(rows: StockRow[]): Alert[] {
  return rows.flatMap((r): Alert[] => {
    const left = Math.max(0, r.onHand - r.reserved), link = `#inventory/${r.sku}`;
    const d = r.soldPerDay ? Math.floor(left / r.soldPerDay) : null;
    const days = d === null ? "" : d < 1 ? ", less than a day of sales" : `, about ${d} day${d === 1 ? "" : "s"} of sales`;
    if (left === 0) return [{ key: `stock:${r.sku}`, type: "OUT_OF_STOCK", level: "critical", link, text: `Refill now: ${r.name} has none left to sell` }];
    if (left <= r.alertAt) return [{ key: `stock:${r.sku}`, type: "LOW_STOCK", level: "warning", link, text: `Low stock: ${r.name}, ${left} left${days}` }];
    return [];
  });
}
/** Compare with what is already on the dashboard, so nothing is posted twice. */
export function syncAlerts(open: Alert[], now: Alert[]) {
  const before = new Map(open.map(a => [a.key, a])), after = new Map(now.map(a => [a.key, a]));
  return { post: now.filter(a => !before.has(a.key)),
    update: now.filter(a => { const b = before.get(a.key); return !!b && (b.text !== a.text || b.level !== a.level); }),
    close: open.filter(a => !after.has(a.key)).map(a => a.key) };
}
