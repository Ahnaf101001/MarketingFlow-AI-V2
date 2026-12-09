// Two-step login: time codes (RFC 6238, works with any authenticator app) and one-time recovery codes.
const crypto = require("crypto");
const { MfaFactor, User, Session } = require("../models");
const { encrypt, decrypt, sha256 } = require("../lib/crypto");
const { fail } = require("../lib/errors");
const { runSystem } = require("../lib/tenant");
const { forgetSessions } = require("../middleware/auth");
const { rateLimit } = require("./queue");

const B32 = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
const toBase32 = (buf) => { let bits = ""; for (const b of buf) bits += b.toString(2).padStart(8, "0"); return bits.match(/.{1,5}/g).map((x) => B32[parseInt(x.padEnd(5, "0"), 2)]).join(""); };
const fromBase32 = (s) => { const bits = [...s.replace(/=+$/, "")].map((c) => B32.indexOf(c).toString(2).padStart(5, "0")).join(""); return Buffer.from(bits.match(/.{8}/g).map((x) => parseInt(x, 2))); };

function codeAt(secret, step) {
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(step));
  const h = crypto.createHmac("sha1", fromBase32(secret)).update(counter).digest();
  const o = h[19] & 15;
  return String((h.readUInt32BE(o) & 0x7fffffff) % 1e6).padStart(6, "0");
}
const stepNow = () => Math.floor(Date.now() / 30000);

async function setup(user) {
  const existing = await MfaFactor.findOne({ userId: user.id });
  if (existing?.confirmedAt) throw fail(400, "Two-step login is already on");
  const secret = toBase32(crypto.randomBytes(20));
  await MfaFactor.findOneAndUpdate({ userId: user.id }, { secret: encrypt(secret), confirmedAt: null, recovery: [], lastStep: 0 }, { upsert: true });
  const uri = `otpauth://totp/MarketingFlow:${encodeURIComponent(user.email)}?secret=${secret}&issuer=MarketingFlow`;
  // a QR code the authenticator app scans (made here, so the key never goes to an outside service)
  const qr = await require("qrcode").toDataURL(uri, { errorCorrectionLevel: "M", margin: 2, width: 260, color: { dark: "#000000", light: "#ffffff" } }).catch(() => "");
  return { secret, uri, qr };
}

// A code works once (lastStep), in the current or the previous 30 seconds
async function verify(userId, input, { confirm = false } = {}) {
  const f = await MfaFactor.findOne({ userId });
  if (!f || (!f.confirmedAt && !confirm)) throw fail(400, "Two-step login is not set up");
  // per person, not per login: logging in again doesn't give new tries
  if (!(await rateLimit(`mfa:${userId}`, 12, 900)).ok) throw fail(429, "Too many codes. Wait 15 minutes.");
  const code = String(input || "").replace(/\s/g, "");
  const secret = decrypt(f.secret);
  for (const step of [stepNow(), stepNow() - 1]) {
    if (/^\d{6}$/.test(code) && step > f.lastStep && crypto.timingSafeEqual(Buffer.from(codeAt(secret, step)), Buffer.from(code))) {
      const claimed = await MfaFactor.updateOne({ _id: f._id, lastStep: { $lt: step } }, { lastStep: step });
      return claimed.modifiedCount === 1;
    }
  }
  const hash = sha256(code.toLowerCase());
  if (f.recovery.includes(hash)) {
    const used = await MfaFactor.updateOne({ _id: f._id, recovery: hash }, { $pull: { recovery: hash } });
    return used.modifiedCount === 1;
  }
  return false;
}

async function confirm(user, code) {
  if (!(await verify(user.id, code, { confirm: true }))) throw fail(400, "Wrong code. Check the time on your phone and try again.");
  const recovery = newRecovery();
  await MfaFactor.updateOne({ userId: user.id }, { confirmedAt: new Date(), recovery: recovery.map(sha256) });
  await runSystem(() => User.updateOne({ _id: user.id }, { mfaOn: true }));
  forgetSessions();
  return recovery;
}

const newRecovery = () => Array.from({ length: 8 }, () => crypto.randomBytes(5).toString("hex"));
// New recovery codes (the old ones stop working); needs a code from the app or an unused recovery code
async function regenerateRecovery(user, code) {
  if (!(await verify(user.id, code))) throw fail(400, "Wrong code");
  const recovery = newRecovery();
  await MfaFactor.updateOne({ userId: user.id }, { recovery: recovery.map(sha256) });
  return recovery;
}
async function recoveryLeft(userId) { const f = await MfaFactor.findOne({ userId }).select("recovery confirmedAt").lean(); return f?.confirmedAt ? f.recovery.length : 0; }

async function turnOff(user, code) {
  if (!(await verify(user.id, code))) throw fail(400, "Wrong code");
  await MfaFactor.deleteOne({ userId: user.id });
  await runSystem(() => User.updateOne({ _id: user.id }, { mfaOn: false }));
  forgetSessions();
}

const tries = new Map(); // sessionId -> wrong codes
async function proveSession(sessionId, userId, code) {
  if ((tries.get(sessionId) || 0) >= 6) throw fail(429, "Too many wrong codes. Log in again.");
  if (!(await verify(userId, code))) { tries.set(sessionId, (tries.get(sessionId) || 0) + 1); throw fail(400, "Wrong code"); }
  tries.delete(sessionId);
  await runSystem(() => Session.updateOne({ _id: sessionId }, { mfaAt: new Date(), mfaPending: false }));
  forgetSessions();
}

module.exports = { setup, confirm, verify, turnOff, regenerateRecovery, recoveryLeft, proveSession, codeAt, stepNow };
