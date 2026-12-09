// Bulk product import from any file: /api/commerce/products/import (also /api/products/import)
//   POST /parse   multipart "files" (csv, xlsx, pdf, docx, txt, json, zip, photos) -> preview rows, nothing is saved
//   POST /image   { image: dataUrl } -> { url } a photo for one preview row (removed after a day unless used)
//   POST /commit  { rows, mode, missingPrice, defaultStock } -> saves up to 200 rows per call
const router = require("express").Router();
const multer = require("multer");
const { handle, fail } = require("../lib/errors");
const { tenantRoute } = require("../lib/tenant");
const { can } = require("../platform/permissions");
const importer = require("../services/bulkProductImport");

const files = [multer({ storage: multer.memoryStorage(), limits: { fileSize: 25 * 1024 * 1024, files: 40 } }).array("files", 40), tenantRoute];
const flag = (v) => v === true || v === "true" || v === "1" || v === "on";

router.post("/parse", files, handle(async (req, res) => {
  if (!req.files?.length) throw fail(400, "Choose one or more files");
  const out = await importer.parse(req.org, req.files, { priceFrom: req.body?.priceFrom === "tp" ? "tp" : "none", ai: req.body?.ai === undefined ? true : flag(req.body.ai) });
  res.json(out);
}));

router.post("/image", handle(async (req, res) => res.json({ url: await importer.keepUploadedPhoto(req.org, req.body?.image) })));

router.post("/commit", handle(async (req, res) => {
  const body = { ...(req.body || {}) };
  // stock is an inventory right; without it products are created with no stock
  if (!can(req, "inventory.edit")) { body.defaultStock = 0; body.rows = (Array.isArray(body.rows) ? body.rows : []).map((r) => ({ ...r, stock: null, variants: Array.isArray(r?.variants) ? r.variants.map((v) => ({ ...v, stock: 0 })) : r?.variants })); }
  res.json(await importer.commit(req.org, body, req.user));
}));

module.exports = router;
