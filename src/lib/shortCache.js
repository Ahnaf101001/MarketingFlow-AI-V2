// A few seconds of memory for data read on every chat message (the shop's AI settings, its quick answers, the intro's
// example product). With MongoDB Atlas each read is a ~0.28 s round trip from Bangladesh; a greeting made three of them
// in a row (0.9 s). Writes through the models clear their entry at once in this process (model hooks); another process
// (the worker) sees a change after at most `ttl`. Values are cloned out, so a caller can never change the cached copy.
const stores = new Map();
const store = (ns) => stores.get(ns) || stores.set(ns, new Map()).get(ns);

async function memo(ns, key, ttl, load) {
  const s = store(ns), k = String(key), hit = s.get(k);
  if (hit && hit.until > Date.now()) return structuredClone(await hit.value);
  const value = Promise.resolve().then(load); // a real promise: a Mongoose query (a thenable) runs only once
  s.set(k, { until: Date.now() + ttl, value });
  try { return structuredClone(await value); } catch (e) { s.delete(k); throw e; } // a failed read is not kept
}
const forget = (ns, key) => (key === undefined ? store(ns).clear() : store(ns).delete(String(key)));

// model hooks: any write clears the namespace (or the one key the write names)
const WRITES = ["save", "updateOne", "updateMany", "findOneAndUpdate", "findOneAndReplace", "replaceOne", "deleteOne", "deleteMany", "findOneAndDelete", "insertMany"];
function clearOnWrite(schema, ns, keyOf = null) {
  schema.post(WRITES, { document: true, query: true }, function cleared() {
    let key;
    try { key = keyOf ? keyOf(this) : undefined; } catch { key = undefined; }
    forget(ns, key || undefined);
  });
}

module.exports = { memo, forget, clearOnWrite };
