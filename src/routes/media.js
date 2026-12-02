// Photo and video uploads for a post. Temporary: deleted once the post is sent (services/tempMedia.js).
const router = require("express").Router();
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const multer = require("multer");
const { MediaAsset, ContentItem } = require("../models");
const { handle, fail } = require("../lib/errors");
const { removeMedia } = require("../services/tempMedia");
const storage = require("../platform/storage");
const rules = require("../services/mediaRules");
const creative = require("../services/creative");

const UPLOAD_DIR = path.join(__dirname, "..", "..", "uploads");
fs.mkdirSync(UPLOAD_DIR, { recursive: true });

const EXT = { "image/jpeg": ".jpg", "image/png": ".png", "image/webp": ".webp", "image/gif": ".gif", "image/heic": ".heic", "video/mp4": ".mp4", "video/quicktime": ".mov", "video/webm": ".webm", "video/3gpp": ".3gp", "video/x-matroska": ".mkv" };
const upload = multer({
  storage: multer.diskStorage({
    destination: UPLOAD_DIR,
    // the ending comes from the type, never from the name: "x.html" sent as a picture must not become a web page
    filename: (_req, file, cb) => cb(null, `${Date.now()}-${crypto.randomBytes(5).toString("hex")}${EXT[file.mimetype]}`),
  }),
  limits: { fileSize: 200 * 1024 * 1024 },
  fileFilter: (_req, file, cb) => cb(null, !!EXT[file.mimetype]),
});

router.post("/", upload.array("files", 10), handle(async (req, res) => {
  if (!req.files?.length) throw fail(400, "Choose a photo (JPG, PNG, WebP, GIF) or a video (MP4, MOV, WebM)");
  const saved = [];
  for (const f of req.files) {
    const kind = f.mimetype.startsWith("video") ? "video" : "image";
    saved.push(await MediaAsset.create({
      organizationId: req.org, name: f.originalname, kind, mimeType: f.mimetype, size: f.size, file: f.filename, url: `/uploads/${f.filename}`, ...(await measure(f.path, kind)),
    }));
  }
  res.json(saved.map((m) => ({ ...m.toObject(), problems: Object.fromEntries(Object.keys(rules.RULES).map((p) => [p, rules.problems(p, [m])])) })));
}));

// Size of a picture, length of a video: the first and the last megabytes are enough
async function measure(file, kind) {
  const fh = await fs.promises.open(file);
  try {
    const { size } = await fh.stat(), part = Math.min(size, 4 * 1024 * 1024);
    const read = async (pos) => { const b = Buffer.alloc(part); await fh.read(b, 0, part, pos); return b; };
    if (kind === "image") return storage.imageSize(await read(0));
    const a = storage.videoInfo(await read(0));
    return a.durationSec != null ? a : storage.videoInfo(await read(Math.max(0, size - part)));
  } catch { return {}; } finally { await fh.close(); }
}

// "Fit for Instagram": the same picture as a JPG in a shape Instagram accepts. The uploaded file is replaced.
router.post("/:id/fit", handle(async (req, res) => {
  const m = await MediaAsset.findOne({ _id: req.params.id, organizationId: req.org });
  if (!m || m.kind !== "image") throw fail(400, "Choose a photo");
  const size = { square: [1080, 1080], portrait: [1080, 1350], landscape: [1200, 628] }[req.body.shape || "portrait"];
  if (!size) throw fail(400, "Choose square, portrait or landscape");
  const bytes = await fs.promises.readFile(path.join(UPLOAD_DIR, m.file)).catch(() => { throw fail(400, "The file is not there any more. Add it again."); });
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${size[0]} ${size[1]}" width="${size[0]}" height="${size[1]}"><rect width="100%" height="100%" fill="#ffffff"/><image href="data:${m.mimeType};base64,${bytes.toString("base64")}" width="${size[0]}" height="${size[1]}" preserveAspectRatio="xMidYMid ${req.body.mode === "contain" ? "meet" : "slice"}"/></svg>`;
  const jpg = await creative.render(svg, size[0], size[1], "jpeg");
  const name = `${Date.now()}-${crypto.randomBytes(5).toString("hex")}.jpg`, old = m.file;
  await fs.promises.writeFile(path.join(UPLOAD_DIR, name), jpg);
  Object.assign(m, { mimeType: "image/jpeg", size: jpg.length, width: size[0], height: size[1], file: name, url: `/uploads/${name}` });
  await m.save();
  await fs.promises.unlink(path.join(UPLOAD_DIR, old)).catch(() => {});
  res.json({ ...m.toObject(), problems: Object.fromEntries(Object.keys(rules.RULES).map((p) => [p, rules.problems(p, [m])])) });
}));

// The browser calls this when publishing failed, so the files don't wait 24 hours: { ids: [...] }
router.post("/discard", handle(async (req, res) => {
  const ids = (Array.isArray(req.body.ids) ? req.body.ids : []).map(String);
  const busy = await ContentItem.find({ organizationId: req.org, mediaIds: { $in: ids }, status: { $in: ["Scheduled", "Publishing"] } }).select("mediaIds").lean();
  const inUse = new Set(busy.flatMap((b) => b.mediaIds));
  await removeMedia(req.org, ids.filter((id) => !inUse.has(id)));
  res.json({ ok: true });
}));

module.exports = router;
