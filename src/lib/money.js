// Exact money maths (SRS FR-COM-PAY-02, FR-DATA-01). Amounts are turned into whole poisha (1/100) before any
// calculation, so 0.1 + 0.2 is 0.30. Percentages round half up.
const toMinor = (v) => {
  if (v === "" || v == null) return 0;
  const n = typeof v === "object" && v._bsontype === "Decimal128" ? Number(v.toString()) : Number(v); // DECIMAL from the database
  if (!Number.isFinite(n)) throw Object.assign(new Error(`Not an amount: ${String(v).slice(0, 40)}`), { status: 400 });
  return Math.round(Number((n * 100).toPrecision(15)));
};
const fromMinor = (m) => m / 100;
const add = (...v) => fromMinor(v.reduce((s, x) => s + toMinor(x), 0));
const sub = (a, ...v) => fromMinor(v.reduce((s, x) => s - toMinor(x), toMinor(a)));
const mul = (amount, qty) => fromMinor(Math.round(Number((toMinor(amount) * Number(qty)).toPrecision(15))));
// percent(1000, 7.5) -> 75. Basis points avoid floats: 7.5% = 750
const percent = (amount, pct) => fromMinor(Math.round((toMinor(amount) * Math.round(Number(pct) * 100)) / 10000));
const cmp = (a, b) => Math.sign(toMinor(a) - toMinor(b));
const clamp = (v, lo, hi) => fromMinor(Math.max(toMinor(lo), Math.min(toMinor(hi), toMinor(v))));
// Splits an amount over weights so the parts always add up exactly (refund of a part of an order)
function split(amount, weights) {
  const total = weights.reduce((s, w) => s + w, 0), minor = toMinor(amount);
  if (!total) return weights.map(() => 0);
  let used = 0;
  return weights.map((w, i) => {
    const part = i === weights.length - 1 ? minor - used : Math.round((minor * w) / total);
    used += part;
    return fromMinor(part);
  });
}

module.exports = { toMinor, fromMinor, add, sub, mul, percent, cmp, clamp, split };
