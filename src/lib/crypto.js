// Token encryption and password hashing (scrypt).
//
// Envelope encryption (SRS 15): every secret has its own random data key (AES-256-GCM); the data key is locked with the master
// key and stored next to the secret. Changing the master key only locks the data keys again (scripts/rotate-keys.js):
//   enc:v2:<id of the master key>:<locked data key>:<iv>:<tag>:<data>       enc:v1 (one key for everything) is still read
//   TOKEN_ENC_KEY       the master key used for new secrets
//   TOKEN_ENC_KEYS_OLD  earlier master keys (comma separated), only for reading until the rotation is done
const crypto = require("crypto");
const { TOKEN_ENC_KEY, TOKEN_ENC_KEYS_OLD } = require("../config");
const { fail } = require("./errors");

const isKey = (k) => /^[0-9a-f]{64}$/i.test(k);
const master = (() => {
  if (isKey(TOKEN_ENC_KEY)) return Buffer.from(TOKEN_ENC_KEY, "hex");
  console.warn("⚠️  TOKEN_ENC_KEY is missing or not 64 hex characters. Using a development key.");
  return crypto.createHash("sha256").update("marketingflow-dev-key").digest();
})();
const idOf = (key) => crypto.createHash("sha256").update(key).digest("hex").slice(0, 8);
const RING = new Map([master, ...TOKEN_ENC_KEYS_OLD.filter(isKey).map((k) => Buffer.from(k, "hex"))].map((k) => [idOf(k), k]));
const CURRENT = idOf(master);

const seal = (key, data) => { const iv = crypto.randomBytes(12), c = crypto.createCipheriv("aes-256-gcm", key, iv); const out = Buffer.concat([c.update(data), c.final()]); return [iv, c.getAuthTag(), out]; };
const open = (key, iv, tag, data) => { const d = crypto.createDecipheriv("aes-256-gcm", key, iv); d.setAuthTag(tag); return Buffer.concat([d.update(data), d.final()]); };
const hex = (s) => Buffer.from(s, "hex");
const lock = (dek) => Buffer.concat(seal(master, dek)).toString("hex"); // iv 12 + tag 16 + key 32
const unlock = (kek, locked) => { const b = hex(locked); return open(kek, b.subarray(0, 12), b.subarray(12, 28), b.subarray(28)); };
const unreadable = () => fail(401, "Saved token can't be read (TOKEN_ENC_KEY changed). Reconnect it, or put the old key in TOKEN_ENC_KEYS_OLD.");

function encrypt(text) {
  const dek = crypto.randomBytes(32);
  const [iv, tag, data] = seal(dek, Buffer.from(String(text), "utf8"));
  return ["enc:v2", CURRENT, lock(dek), iv.toString("hex"), tag.toString("hex"), data.toString("hex")].join(":");
}

function decrypt(stored) {
  const s = String(stored || "");
  if (s.startsWith("enc:v2:")) {
    const [, , id, locked, iv, tag, data] = s.split(":");
    const kek = RING.get(id);
    if (!kek) throw unreadable();
    try { return open(unlock(kek, locked), hex(iv), hex(tag), hex(data)).toString("utf8"); } catch { throw unreadable(); }
  }
  if (!s.startsWith("enc:v1:")) return stored; // old plain-text value
  const [, , iv, tag, data] = s.split(":");
  for (const kek of RING.values()) { try { return open(kek, hex(iv), hex(tag), hex(data)).toString("utf8"); } catch { /* another key */ } }
  throw unreadable();
}

const isEncrypted = (v) => typeof v === "string" && /^enc:v[12]:/.test(v);
const needsRotation = (v) => isEncrypted(v) && !v.startsWith(`enc:v2:${CURRENT}:`);
// The same secret, locked with the current master key (v2: only its data key is locked again)
function rotate(v) {
  if (!needsRotation(v)) return v;
  if (v.startsWith("enc:v1:")) return encrypt(decrypt(v));
  const p = v.split(":");
  const kek = RING.get(p[2]);
  if (!kek) throw unreadable();
  p[3] = lock(unlock(kek, p[3]));
  p[2] = CURRENT;
  return p.join(":");
}

const sha256 = (s) => crypto.createHash("sha256").update(String(s)).digest("hex");
const randomToken = (bytes = 32) => crypto.randomBytes(bytes).toString("hex");

function hashPassword(password) {
  return new Promise((resolve, reject) => {
    const salt = crypto.randomBytes(16);
    crypto.scrypt(String(password), salt, 64, (err, key) => (err ? reject(err) : resolve(`scrypt$${salt.toString("hex")}$${key.toString("hex")}`)));
  });
}

function checkPassword(password, stored) {
  return new Promise((resolve) => {
    const [, salt, hash] = String(stored || "").split("$");
    if (!salt || !hash) return resolve(false);
    crypto.scrypt(String(password), Buffer.from(salt, "hex"), 64, (err, key) => {
      const expected = Buffer.from(hash, "hex");
      resolve(!err && key.length === expected.length && crypto.timingSafeEqual(key, expected));
    });
  });
}

module.exports = { encrypt, decrypt, rotate, needsRotation, isEncrypted, keyId: CURRENT, sha256, randomToken, hashPassword, checkPassword };
