// Two-step login QR codes and email / alert delivery helpers: no database, no network.   npm run test:unit
process.env.TOKEN_ENC_KEY ||= "a".repeat(64);
delete process.env.REDIS_URL;
delete process.env.SMTP_HOST;
process.env.NODE_ENV = "test";
const { test } = require("node:test");
const assert = require("node:assert/strict");
const QR = require("qrcode");
const mfa = require("../src/platform/mfa");
const N = require("../src/platform/notifications");

test("TOTP codes match RFC 6238 (SHA-1, 30 s, last 6 digits)", () => {
  const secret = "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ"; // "12345678901234567890" in Base32
  assert.equal(mfa.codeAt(secret, Math.floor(59 / 30)), "287082");
  assert.equal(mfa.codeAt(secret, Math.floor(1111111109 / 30)), "081804");
  assert.equal(mfa.codeAt(secret, Math.floor(1234567890 / 30)), "005924");
});

test("the setup QR code is a PNG that holds the otpauth address", async () => {
  const uri = "otpauth://totp/MarketingFlow:owner%40shop.test?secret=JBSWY3DPEHPK3PXP&issuer=MarketingFlow";
  const url = await QR.toDataURL(uri, { errorCorrectionLevel: "M", margin: 2, width: 260 });
  assert.match(url, /^data:image\/png;base64,/);
  const png = Buffer.from(url.split(",")[1], "base64");
  assert.equal(png.subarray(1, 4).toString(), "PNG");
  assert.equal(png.readUInt32BE(16), 260, "260 px wide");
  // the same content as a QR matrix: version and modules prove the whole address is encoded
  const q = QR.create(uri, { errorCorrectionLevel: "M" });
  assert.ok(q.version >= 5 && q.modules.size >= 37);
  assert.equal(typeof mfa.regenerateRecovery, "function");
  assert.equal(typeof mfa.recoveryLeft, "function");
});

test("email: without SMTP a test server only previews; production would say 'not set up'", async () => {
  const s = N.emailStatus();
  assert.equal(s.mode, "preview");
  const r = await N.sendEmailNow("owner@shop.test", "Hello", "Line one\nLine two", "https://example.test/#security");
  assert.equal(r.ok, true);
  assert.equal(r.mode, "preview");
});

test("email HTML escapes the text and links to the dashboard", () => {
  const html = N.emailHtml("Order <b>#12</b>", "5 items & \"gift\"", "https://example.test/#orders");
  assert.match(html, /Order &lt;b&gt;#12&lt;\/b&gt;/);
  assert.match(html, /5 items &amp; &quot;gift&quot;/);
  assert.match(html, /href="https:\/\/example.test\/#orders"/);
  assert.doesNotMatch(html, /<b>#12/);
});

test("quiet hours, also across midnight", () => {
  const at = (hm) => new Date(`2026-12-10T${hm}:00+06:00`);
  const night = { quietFrom: "23:00", quietTo: "07:00" };
  assert.equal(N.inQuiet(night, at("23:30"), "Asia/Dhaka"), true);
  assert.equal(N.inQuiet(night, at("06:59"), "Asia/Dhaka"), true);
  assert.equal(N.inQuiet(night, at("12:00"), "Asia/Dhaka"), false);
  assert.equal(N.inQuiet({ quietFrom: "13:00", quietTo: "14:00" }, at("13:30"), "Asia/Dhaka"), true);
  assert.equal(N.inQuiet({}, at("13:30"), "Asia/Dhaka"), false);
});
