// Vector index of the knowledge base (FR-COM-KB-01): random-hyperplane hashing (LSH).
// Every chunk gets bucket keys ("t2:0b1101…") in an indexed field that starts with the shop (organizationId + lsh),
// so a question reads only the chunks of its own shop that fall into one of its buckets, not all of them.
// The planes are the same on every server: they come from a fixed seed per vector size.
const TABLES = 6, BITS = 8;
const cache = new Map();
function planes(dim) {
  if (cache.has(dim)) return cache.get(dim);
  let s = 0x9e3779b9 ^ dim; // mulberry32, fixed seed
  const rnd = () => { s |= 0; s = (s + 0x6d2b79f5) | 0; let t = Math.imul(s ^ (s >>> 15), 1 | s); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
  const gauss = () => Math.sqrt(-2 * Math.log(rnd() || 1e-12)) * Math.cos(2 * Math.PI * rnd());
  const p = Array.from({ length: TABLES * BITS }, () => Float64Array.from({ length: dim }, gauss));
  cache.set(dim, p);
  return p;
}
// -> ["t0:10110010", …] one key per table
function bucketsOf(vector) {
  if (!vector?.length) return [];
  const p = planes(vector.length), out = [];
  for (let t = 0; t < TABLES; t++) {
    let key = "";
    for (let b = 0; b < BITS; b++) { const h = p[t * BITS + b]; let d = 0; for (let i = 0; i < vector.length; i++) d += h[i] * vector[i]; key += d >= 0 ? "1" : "0"; }
    out.push(`t${t}:${key}`);
  }
  return out;
}
// The query also looks into the neighbouring buckets (one bit different): better recall for few reads
function probesOf(vector) {
  const own = bucketsOf(vector), out = new Set(own);
  for (const k of own) { const [t, bits] = k.split(":"); for (let i = 0; i < bits.length; i++) out.add(`${t}:${bits.slice(0, i)}${bits[i] === "1" ? "0" : "1"}${bits.slice(i + 1)}`); }
  return [...out];
}
const cosine = (a, b) => { let d = 0, x = 0, y = 0; for (let i = 0; i < a.length; i++) { d += a[i] * b[i]; x += a[i] ** 2; y += b[i] ** 2; } return d / (Math.sqrt(x) * Math.sqrt(y) || 1); };

module.exports = { TABLES, BITS, bucketsOf, probesOf, cosine };
