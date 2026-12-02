// Changes the master key of the saved secrets (Facebook tokens, courier and payment keys, two-step secrets…).
//   1. .env: TOKEN_ENC_KEYS_OLD=<the key used until now>   TOKEN_ENC_KEY=<a new one: openssl rand -hex 32>
//   2. docker compose -p marketingflow-ai-v2 up -d web worker
//   3. docker exec mf2-worker node scripts/rotate-keys.js          (--dry = only count)
//   4. when it says 0 left, take TOKEN_ENC_KEYS_OLD out of .env again
// It can run while the app is in use, and again after a stop: a value that was changed meanwhile is left alone.
const mongoose = require("mongoose");
const { connectDB } = require("../src/db");
require("../src/models");
const { rotate, needsRotation, keyId } = require("../src/lib/crypto");

const dry = process.argv.includes("--dry");
function* secrets(v, path = "", depth = 0) {
  if (typeof v === "string") { if (needsRotation(v)) yield [path, v]; return; }
  if (!v || typeof v !== "object" || depth > 6 || v instanceof Date || Buffer.isBuffer(v)) return;
  for (const [k, x] of Object.entries(v)) yield* secrets(x, path ? `${path}.${k}` : k, depth + 1);
}

async function main() {
  await connectDB();
  const db = mongoose.connection.db;
  let done = 0, bad = 0;
  for (const { name } of await db.listCollections({}, { nameOnly: true }).toArray()) {
    if (name.startsWith("system.")) continue;
    const c = db.collection(name);
    for await (const doc of c.find({})) {
      for (const [path, value] of secrets(doc)) {
        try {
          if (dry) { done++; continue; }
          const r = await c.updateOne({ _id: doc._id, [path]: value }, { $set: { [path]: rotate(value) } });
          done += r.modifiedCount;
        } catch (e) { bad++; console.error(`${name} ${doc._id} ${path}: ${e.message}`); }
      }
    }
  }
  console.log(`${dry ? "To change" : "Changed"}: ${done} · could not be read: ${bad} · master key in use: ${keyId}`);
  await mongoose.disconnect();
  process.exit(bad ? 1 : 0);
}
main().catch((e) => { console.error(e.message); process.exit(1); });
