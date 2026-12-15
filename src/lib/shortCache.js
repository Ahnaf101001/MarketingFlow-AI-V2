// A few seconds of memory for data read on every chat message (the shop's AI settings, its quick answers, the intro's
// example product). With MongoDB Atlas each read is a ~0.28 s round trip from Bangladesh; a greeting made three of them
// in a row (0.9 s). Writes through the models clear their entry at once in this process (model hooks); another process
// (the worker) sees a change after at most `ttl`. Values are cloned out, so a caller can never change the cached copy.
const stores = new Map();
const store = (ns) => stores.get(ns) || stores.set(ns, new Map()).get(ns);

// stale (ms): an entry older than ttl but younger than ttl + stale is still answered at once, and read again in the
// background for the next caller. Only for data whose every write clears the entry (model hooks + the Redis bus below):
// the shop's catalogue (services/catalogue.js) took 1.2-2.3 s to read from Atlas, and a comment's private reply waited.
async function memo(ns, key, ttl, load, { stale = 0 } = {}) {
  const s = store(ns), k = String(key), hit = s.get(k), now = Date.now();
  if (hit && hit.until > now) return structuredClone(await hit.value);
  if (hit && stale && hit.settled && hit.until + stale > now) {
    if (!hit.refreshing) {
      hit.refreshing = true;
      const next = Promise.resolve().then(load);
      next.then((v) => { if (s.get(k) === hit) s.set(k, { until: Date.now() + ttl, value: Promise.resolve(v), settled: true }); }, () => { hit.refreshing = false; });
    }
    return structuredClone(await hit.value);
  }
  const value = Promise.resolve().then(load); // a real promise: a Mongoose query (a thenable) runs only once
  const entry = { until: now + ttl, value };
  s.set(k, entry);
  try { const v = await value; entry.settled = true; return structuredClone(v); } catch (e) { if (s.get(k) === entry) s.delete(k); throw e; } // a failed read is not kept
}
const forgetHere = (ns, key) => (key === undefined ? store(ns).clear() : store(ns).delete(String(key)));

// The other process (web <-> worker) clears the same entry at once, through Redis: a price or stock change made in the
// web app is never answered from the worker's old copy. Only when the app's queue (Redis) is already running: a unit
// test or a script never opens a connection because of this.
const CHANNEL = "mf2:shortcache", ME = `${process.pid}:${Math.random().toString(36).slice(2, 8)}`;
let bus = null;
function busOf() {
  if (bus !== null) return bus;
  try {
    const path = require.resolve("../platform/queue");
    const redis = require.cache[path]?.exports?.redis;
    if (!redis || process.env.SHORTCACHE_BUS === "off") return null; // not loaded (yet): asked again next time
    const sub = redis.duplicate();
    sub.on("error", () => {});
    sub.subscribe(CHANNEL).catch(() => {});
    sub.on("message", (ch, raw) => { try { const m = JSON.parse(raw); if (m.from !== ME) forgetHere(m.ns, m.key ?? undefined); } catch { /* not ours */ } });
    bus = redis;
  } catch { bus = false; }
  return bus;
}
function forget(ns, key) {
  forgetHere(ns, key);
  const b = busOf();
  if (b) b.publish(CHANNEL, JSON.stringify({ from: ME, ns, key: key === undefined ? null : String(key) })).catch(() => {});
}

// model hooks: any write clears the namespace (or the one key the write names); bulkWrite clears the whole namespace
const WRITES = ["save", "updateOne", "updateMany", "findOneAndUpdate", "findOneAndReplace", "replaceOne", "deleteOne", "deleteMany", "findOneAndDelete", "insertMany"];
function clearOnWrite(schema, ns, keyOf = null) {
  schema.post(WRITES, { document: true, query: true }, function cleared() {
    let key;
    try { key = keyOf ? keyOf(this) : undefined; } catch { key = undefined; }
    forget(ns, key || undefined);
  });
  schema.post("bulkWrite", () => forget(ns));
}

module.exports = { memo, forget, clearOnWrite };
