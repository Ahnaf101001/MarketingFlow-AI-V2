// Files of a shop: S3-compatible storage (MinIO in Docker), or the uploads folder when S3 is not set up.
// Every key starts with the shop's id (SRS 4.2, 15): tenants/<org>/<kind>/<id>.<ext>
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const { S3 } = require("../config");
const { fail } = require("../lib/errors");
const { currentOrg } = require("../lib/tenant");

const LOCAL = path.join(__dirname, "..", "..", "uploads");
const client = S3.ENDPOINT ? require("../lib/s3") : null;

const MIME_EXT = { "image/png": "png", "image/jpeg": "jpg", "image/webp": "webp", "image/svg+xml": "svg", "video/mp4": "mp4", "application/pdf": "pdf", "text/csv": "csv", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet": "xlsx", "application/vnd.openxmlformats-officedocument.wordprocessingml.document": "docx", "application/json": "json" };

async function put(org, kind, buffer, mimeType) {
  const key = `tenants/${org}/${kind}/${crypto.randomUUID()}.${MIME_EXT[mimeType] || "bin"}`;
  if (client) await client.put(key, buffer, mimeType);
  else {
    const file = path.join(LOCAL, key);
    await fs.promises.mkdir(path.dirname(file), { recursive: true });
    await fs.promises.writeFile(file, buffer);
  }
  return key;
}

// A shop can only open files under its own prefix
function checkKey(key, org = currentOrg()) {
  const k = String(key || "");
  if (k.includes("..") || !/^tenants\/[\w-]+\/[\w-]+\/[\w.-]+$/.test(k)) throw fail(400, "Bad file");
  if (org && !k.startsWith(`tenants/${org}/`)) throw fail(403, "Not allowed: this belongs to another workspace");
  return k;
}

async function get(key, org) {
  const k = checkKey(key, org);
  if (!client) return fs.promises.readFile(path.join(LOCAL, k)).catch(() => { throw fail(404, "File not found"); });
  return client.get(k);
}

async function remove(key, org) {
  const k = checkKey(key, org);
  if (client) await client.remove(k).catch(() => {});
  else await fs.promises.unlink(path.join(LOCAL, k)).catch(() => {});
}

// Every file of a deleted shop
async function removeAll(org) {
  if (!/^[\w-]+$/.test(String(org))) throw fail(400, "Bad workspace");
  if (!client) return fs.promises.rm(path.join(LOCAL, "tenants", org), { recursive: true, force: true });
  for (const key of await client.list(`tenants/${org}/`)) await client.remove(key);
}

async function health() {
  if (!client) return { ok: true, driver: "local" };
  return { ok: await client.exists().catch(() => false), driver: "s3" };
}

// Width and height of a PNG / JPEG / WebP / GIF, read from its header (no image library needed)
function imageSize(b) { try { return readSize(b); } catch { return { width: 0, height: 0 }; } } // a cut-off file has no size
function readSize(b) {
  if (b.length > 24 && b.readUInt32BE(0) === 0x89504e47) return { width: b.readUInt32BE(16), height: b.readUInt32BE(20) };
  if (b[0] === 0xff && b[1] === 0xd8) {
    let o = 2;
    while (o + 9 < b.length) {
      if (b[o] !== 0xff) { o++; continue; }
      const m = b[o + 1];
      if (m >= 0xc0 && m <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(m)) return { height: b.readUInt16BE(o + 5), width: b.readUInt16BE(o + 7) };
      o += 2 + b.readUInt16BE(o + 2);
    }
  }
  if (b.toString("ascii", 0, 4) === "RIFF" && b.toString("ascii", 12, 16) === "VP8X") return { width: 1 + b.readUIntLE(24, 3), height: 1 + b.readUIntLE(27, 3) };
  if (b.toString("ascii", 0, 3) === "GIF") return { width: b.readUInt16LE(6), height: b.readUInt16LE(8) };
  return { width: 0, height: 0 };
}

// Length and size of an MP4 (mvhd / tkhd boxes)
function videoInfo(b) { try { return readVideo(b); } catch { return { durationSec: null }; } }
function readVideo(b) {
  const at = b.indexOf("mvhd");
  if (at < 0) return { durationSec: null };
  const v1 = b[at + 4] === 1;
  const scale = b.readUInt32BE(at + (v1 ? 24 : 16)), length = v1 ? Number(b.readBigUInt64BE(at + 28)) : b.readUInt32BE(at + 20);
  let width = 0, height = 0; // the first track that has a picture
  for (let t = b.indexOf("tkhd"); t >= 0 && !width; t = b.indexOf("tkhd", t + 4)) {
    const o = t + (b[t + 4] === 1 ? 92 : 80);
    if (o + 8 <= b.length) { width = b.readUInt32BE(o) >>> 16; height = b.readUInt32BE(o + 4) >>> 16; }
  }
  return { durationSec: scale ? Math.round((length / scale) * 10) / 10 : null, ...(width && height ? { width, height } : {}) };
}

// The real type of a file, by its first bytes (never trust the name or the browser)
function sniff(b) {
  if (b.length < 12) return null;
  if (b.readUInt32BE(0) === 0x89504e47) return "image/png";
  if (b[0] === 0xff && b[1] === 0xd8) return "image/jpeg";
  if (b.toString("ascii", 0, 4) === "RIFF" && b.toString("ascii", 8, 12) === "WEBP") return "image/webp";
  if (b.toString("ascii", 4, 8) === "ftyp") return "video/mp4";
  if (b.toString("ascii", 0, 5) === "%PDF-") return "application/pdf";
  if (b.readUInt32BE(0) === 0x504b0304) return "application/zip"; // docx / xlsx
  return null;
}

module.exports = { put, get, remove, removeAll, checkKey, health, imageSize, videoInfo, sniff };
