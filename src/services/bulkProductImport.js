// Bulk product import from (almost) any file: spreadsheets (.xlsx, .csv, .tsv), price-list PDFs, Word (.docx),
// plain text, JSON, and .zip bundles with product photos.
//
//   parse(org, files, opts)  -> rows for a preview. Nothing is saved except the photos found in the files, which are
//                               kept as Photo kind "import" (no product yet) and removed after a day when not used.
//   commit(org, body, actor) -> saves the rows the person confirmed (a batch of up to 200 rows per call).
//
// Every file becomes either a grid (rows of cells: spreadsheets, CSV, PDF tables, Word tables) or free text.
// A grid is read without AI: the header row is found and its columns mapped (Code -> sku, MRP -> price, TP -> cost…),
// category rows ("101 | BLOOD GLUCOSE MONITOR") set the category of the rows under them, and sub-headers in the
// middle of a sheet ("Discount TP Price", "Current TP | New TP") change what a column means for that section.
// Free text is read by simple patterns, then by the self-hosted AI through the AI Gateway (task knowledge.extract,
// benchmark-gated, never a paid model). Every price the AI gives must be written in the text, or the row is dropped.
const { Product, Photo, StockMovement } = require("../models");
const { newId } = require("../models/_base");
const { fail } = require("../lib/errors");
const V = require("../ai/validate");
const stock = require("./stock");
const productCategory = require("./productCategory");

const MAX_FILES = 40, MAX_ROWS = 5000, MAX_ZIP_ENTRIES = 2000, MAX_ZIP_BYTES = 250 * 1024 * 1024, MAX_PHOTO = 1.5 * 1024 * 1024;

/* ---------- small helpers ---------- */
// Text saved in the wrong encoding: "4â€•" -> "4―" -> 4"
const CP1252 = { "€": 0x80, "‚": 0x82, "ƒ": 0x83, "„": 0x84, "…": 0x85, "†": 0x86, "‡": 0x87, "ˆ": 0x88, "‰": 0x89, "Š": 0x8a, "‹": 0x8b, "Œ": 0x8c, "Ž": 0x8e, "‘": 0x91, "’": 0x92, "“": 0x93, "”": 0x94, "•": 0x95, "–": 0x96, "—": 0x97, "˜": 0x98, "™": 0x99, "š": 0x9a, "›": 0x9b, "œ": 0x9c, "ž": 0x9e, "Ÿ": 0x9f };
const LATE = "\u0080-¿€‚ƒ„…†‡ˆ‰Š‹ŒŽ‘’“”•–—˜™š›œžŸ";
function unmojibake(s) {
  if (!new RegExp(`[Â-ô][${LATE}]`).test(s)) return s;
  return s.replace(new RegExp(`[Â-ô][${LATE}]{1,3}`, "g"), (m) => {
    const bytes = [...m].map((c) => CP1252[c] ?? c.charCodeAt(0));
    if (bytes.some((b) => b > 255)) return m;
    const out = Buffer.from(bytes).toString("utf8");
    return out.includes("�") ? m : out;
  });
}
function cleanText(v) {
  let s = unmojibake(String(v ?? "")).replace(/\r\n?/g, "\n").replace(/\u00a0/g, " ");
  s = s.replace(/(\d)\s*[―″”“]/g, '$1"').replace(/[“”″]/g, '"').replace(/[‘’]/g, "'");
  return s.split("\n").map((l) => l.replace(/[ \t]+/g, " ").trim()).filter(Boolean).join("\n");
}
const oneLine = (v) => cleanText(v).replace(/\n+/g, " ").trim();
const bnDigits = (s) => String(s).replace(/[০-৯]/g, (c) => "০১২৩৪৫৬৭৮৯".indexOf(c));
// "3,13,600.00" -> 313600 · "৳1,450/-" -> 1450 · "-" -> null · 0 -> null (a price list writes 0 or "-" for "no price")
function toNumber(v) {
  if (typeof v === "number") return Number.isFinite(v) && v > 0 ? Math.round(v * 100) / 100 : null;
  let s = bnDigits(oneLine(v)).toLowerCase();
  if (!s) return null;
  s = s.replace(/৳|bdt|tk\.?|taka|টাকা|rs\.?|\/-|=/g, "").replace(/\s+/g, "");
  if (!/^\d[\d,]*(\.\d+)?$/.test(s)) return null;
  const n = Number(s.replace(/,/g, ""));
  return Number.isFinite(n) && n > 0 ? Math.round(n * 100) / 100 : null;
}
const toInt = (v) => { const n = toNumber(v); return n == null ? null : Math.max(0, Math.round(n)); };
// A code: no spaces, has a digit (101101, GM-100, SKU_12)
const codeLike = (s) => /^[A-Za-z0-9][A-Za-z0-9\-_./#]{0,30}$/.test(s) && /\d/.test(s);
const normKey = (s) => String(s || "").toLowerCase().replace(/[^a-z0-9]/g, "");
const words = (s) => String(s || "").toLowerCase().replace(/[^a-z0-9ঀ-৿]+/g, " ").trim().split(" ").filter((w) => w.length > 1);
// "BLOOD GLUCOSE MONITOR & TEST STRIP" -> "Blood Glucose Monitor & Test Strip" (only when it is all capitals)
function tidyCategory(s) {
  s = oneLine(s);
  const letters = s.replace(/[^A-Za-z]/g, "");
  if (letters.length > 3 && letters === letters.toUpperCase()) {
    const SMALL = new Set(["and", "of", "the", "for", "with", "in", "to", "or"]);
    s = s.split(" ").map((w, i) => {
      const l = w.replace(/[^A-Za-z]/g, "").toLowerCase();
      if (SMALL.has(l) && i) return w.toLowerCase();
      if (["non", "new", "kit", "set", "box", "pad", "cap", "bag", "use", "pen"].includes(l)) return w.toLowerCase().replace(/[a-z]/, (c) => c.toUpperCase());
      if (/\d/.test(w) || (l.length <= 3 && !SMALL.has(l))) return w; // ECG, ETT, HBA1C, E.T stay as written
      return w.toLowerCase().replace(/[a-z]/, (c) => c.toUpperCase());
    }).join(" ");
  }
  return s.slice(0, 80);
}

/* ---------- what a column means ---------- */
// Header words -> field. Checked in this order; a header that names several of category / code / name is one merged
// header over several columns ("Product Category, Code & product Name"): those columns are told apart by their content.
const ROLES = [
  ["discountPrice", /discount/i],
  ["costPrice", /\bt\.?p\b|trade\s*price|\bcost|purchase|buying|wholesale|dealer|current\s*tp/i],
  ["price", /\bm\.?r\.?p\b|retail|selling|\bprice\b|new\s*tp|\brate\b|দাম|মূল্য/i],
  ["stock", /stock|\bqty\b|quantity|on\s*hand|available|পরিমাণ/i],
  ["packSize", /pack|\buom\b|\bunit\b/i],
  ["brand", /brand|manufacturer|\bmake\b|company/i],
  ["sku", /\bcode\b|\bsku\b|item\s*(no|#)|barcode|part\s*no|model\s*no/i],
  ["category", /categor|ক্যাটাগরি/i],
  ["name", /name|product|item|particular|title|পণ্য/i],
  ["size", /^\s*size\s*$|সাইজ/i],
  ["colour", /colou?r|রং/i],
  ["variant", /variant|option/i],
  ["description", /descr|details|specification|feature/i],
  ["notes", /remark|note|comment/i],
  ["image", /image|photo|picture|img|ছবি/i],
];
const rolesOf = (text) => {
  const t = oneLine(text);
  if (!t || t.length > 80) return [];
  const found = ROLES.filter(([, re]) => re.test(t)).map(([r]) => r);
  // "Product Category,Code & product Name" names three things; "Pack Size" is one thing; "Discount TP" is a discount
  if (found.includes("discountPrice")) return ["discountPrice"];
  if (found.includes("packSize")) return ["packSize"];
  if (found.includes("costPrice") && found.includes("price") && !/new/i.test(t)) return ["costPrice"];
  if (found.includes("price") && /new\s*tp/i.test(t)) return ["price"];
  return found;
};
// Section labels in a price column: "Discount TP Price", "Current TP", "New TP"
const SECTION = [["discountPrice", /discount/i], ["costPrice", /current\s*tp|old\s*tp|^\s*t\.?p\.?\s*(tk\.?)?\s*$|trade/i], ["price", /new\s*tp|m\.?r\.?p|retail|selling/i]];
const sectionRole = (text) => (SECTION.find(([, re]) => re.test(text)) || [])[0] || null;
const PRICE_ROLES = ["costPrice", "price", "discountPrice"];

// The header row: the row near the top whose cells name the most fields
function findHeader(grid) {
  let best = null;
  for (let i = 0; i < Math.min(grid.rows.length, 40); i++) {
    const cells = grid.rows[i].cells, roles = new Set();
    cells.forEach((c) => rolesOf(c).forEach((r) => roles.add(r)));
    const score = roles.size + (roles.has("name") ? 1 : 0) + ([...roles].some((r) => PRICE_ROLES.includes(r)) ? 1 : 0);
    if (roles.size >= 2 && (!best || score > best.score)) best = { index: i, score, roles };
  }
  return best;
}

// Column -> field for the header row. Empty header cells under a merged header belong to it.
function mapColumns(grid, headerIndex) {
  const head = grid.rows[headerIndex].cells, width = Math.max(...grid.rows.map((r) => r.cells.length));
  const map = {}, groups = [];
  for (let c = 0; c < width; c++) {
    const roles = rolesOf(head[c]);
    if (!roles.length) continue;
    let end = c + 1;
    while (end < width && !oneLine(head[end])) end++;
    const named = roles.filter((r) => ["category", "sku", "name"].includes(r));
    if (named.length >= 2) groups.push({ cols: [...Array(end - c).keys()].map((k) => c + k), roles: named });
    else if (!Object.values(map).includes(roles[0])) map[c] = roles[0];
  }
  // A merged header over several columns: the column of codes is the SKU, the column with the longest text is the
  // name, a column with a few short codes is the category code
  const body = grid.rows.slice(headerIndex + 1).slice(0, 400);
  for (const g of groups) {
    const profile = g.cols.map((c) => {
      const vals = body.map((r) => oneLine(r.cells[c])).filter(Boolean);
      const codes = vals.filter(codeLike);
      return { c, n: vals.length, codes: codes.length, unique: new Set(codes).size, len: vals.reduce((s, v) => s + v.length, 0) / (vals.length || 1) };
    });
    const free = () => profile.filter((p) => map[p.c] === undefined);
    if (g.roles.includes("sku")) { const p = free().filter((x) => x.codes >= x.n * 0.5 && x.n).sort((a, b) => b.unique - a.unique)[0]; if (p) map[p.c] = "sku"; }
    if (g.roles.includes("name")) { const p = free().filter((x) => x.n).sort((a, b) => b.len - a.len)[0]; if (p) map[p.c] = "name"; }
    for (const p of free()) if (p.n && !Object.values(map).includes("categoryCode")) map[p.c] = "categoryCode";
  }
  if (!Object.values(map).includes("name")) {
    // no "name" header: the column with the longest text
    const counts = {};
    for (let c = 0; c < width; c++) if (map[c] === undefined) counts[c] = body.reduce((s, r) => s + (toNumber(r.cells[c]) == null ? oneLine(r.cells[c]).length : 0), 0);
    const c = Object.entries(counts).sort((a, b) => b[1] - a[1])[0];
    if (c && c[1] > 0) map[c[0]] = "name";
  }
  return map;
}

// A grid without a header row (a bare CSV): the longest text is the name, the last number is the price
function guessColumns(grid) {
  const width = Math.max(...grid.rows.map((r) => r.cells.length)), body = grid.rows.slice(0, 300), map = {};
  const prof = [...Array(width).keys()].map((c) => {
    const vals = body.map((r) => oneLine(r.cells[c])).filter(Boolean);
    return { c, n: vals.length, nums: vals.filter((v) => toNumber(v) != null).length, codes: vals.filter(codeLike).length, unique: new Set(vals).size, len: vals.reduce((s, v) => s + v.length, 0) / (vals.length || 1) };
  });
  const name = prof.filter((p) => p.nums < p.n / 2).sort((a, b) => b.len - a.len)[0];
  if (name) map[name.c] = "name";
  const numeric = prof.filter((p) => p.n && p.nums >= p.n * 0.7 && map[p.c] === undefined);
  const sku = numeric.length > 1 ? numeric.find((p) => p.unique === p.n && p.codes === p.n && !body.some((r) => /\.\d/.test(oneLine(r.cells[p.c])))) : prof.find((p) => map[p.c] === undefined && p.codes >= p.n * 0.8 && p.unique === p.n && p.nums < p.n);
  if (sku) map[sku.c] = "sku";
  const prices = numeric.filter((p) => map[p.c] === undefined);
  if (prices.length) map[prices.at(-1).c] = "price";
  if (prices.length > 1) map[prices.at(-2).c] = "costPrice";
  return map;
}

/* ---------- a grid -> product rows ---------- */
const nameParts = (text) => {
  const lines = cleanText(text).split("\n");
  const info = [];
  let all = lines.join(" \n ");
  all = all.replace(/\bCOO\s*:\s*([^\n]+?)(?=\s*(?:\n|Mfg\b|$))/i, (m, x) => { info.push({ label: "Country of origin", value: x.trim() }); return " "; });
  all = all.replace(/\bMfg\.?\s*:?\s*([\s\S]+)$/i, (m, x) => { info.push({ label: "Manufacturer", value: x.replace(/\s+/g, " ").trim().slice(0, 120) }); return " "; }); // Mfg. ends the cell; wrapped lines belong to it
  const rest = all.split("\n").map((l) => l.replace(/\s+/g, " ").trim()).filter(Boolean);
  return { name: rest.join(" ").replace(/\s+/g, " ").replace(/([A-Za-z0-9])- (?=[A-Za-z0-9])/g, "$1-").replace(/[\s,;]+$/, "").slice(0, 200), more: "", info };
};

function rowsFromGrid(grid, opts = {}) {
  const out = [], warnings = [];
  if (!grid.rows.length) return { rows: out, warnings };
  const header = findHeader(grid);
  const base = header ? mapColumns(grid, header.index) : guessColumns(grid);
  if (!Object.values(base).includes("name")) { warnings.push(`${grid.source}: no product name column found`); return { rows: out, warnings }; }
  const start = header ? header.index + 1 : 0;
  const headText = header ? grid.rows[header.index].cells.map(oneLine).join("|").toLowerCase() : null;
  const colOf = (map, role) => Object.keys(map).filter((c) => map[c] === role).map(Number);
  // the usual length of a SKU here: a much shorter code on a row without prices is a category code (101 vs 101101)
  const skuCols = colOf(base, "sku"), lens = {};
  for (const r of grid.rows.slice(start)) for (const c of skuCols) { const v = oneLine(r.cells[c]); if (codeLike(v)) lens[v.length] = (lens[v.length] || 0) + 1; }
  const skuLen = Number(Object.entries(lens).sort((a, b) => b[1] - a[1])[0]?.[0] || 0);
  let section = { ...base }, category = opts.category || "", categoryCode = "";
  const remarkCol = colOf(base, "notes")[0];

  for (let i = start; i < grid.rows.length; i++) {
    const { cells, n, images = [] } = grid.rows[i];
    const texts = cells.map(oneLine);
    if (!texts.some(Boolean)) continue;
    if (headText && texts.join("|").toLowerCase() === headText) continue; // the header again (next page of a PDF)
    if (texts.filter(Boolean).length === 1 && /^page\s*\d+(\s*of\s*\d+)?$/i.test(texts.find(Boolean))) continue;
    const get = (map, role) => { const c = colOf(map, role)[0]; return c === undefined ? "" : cells[c]; };
    // sub-headers in price / remark columns ("Discount TP Price", "Current TP", "New TP"): they change the columns
    const remap = {};
    for (const [c, role] of Object.entries(base)) {
      if (![...PRICE_ROLES, "notes"].includes(role)) continue;
      const t = texts[c];
      if (t && toNumber(t) == null && sectionRole(t) && t.length < 40) remap[c] = sectionRole(t);
    }
    const prices = PRICE_ROLES.map((r) => toNumber(get(section, r)));
    const rowCode = [...colOf(base, "sku"), ...colOf(base, "categoryCode")].map((c) => texts[c]).find(codeLike) || "";
    const nameText = oneLine(get(base, "name")) || colOf(base, "sku").map((c) => texts[c]).find((t) => t && !codeLike(t)) || "";
    const brand = oneLine(get(base, "brand")), pack = oneLine(get(base, "packSize"));
    const noPrices = prices.every((p) => p == null) && toNumber(get(section, "price")) == null;
    // a category row: text, no prices, no brand or pack, and either no code or a code of another length than the SKUs
    const looksCategory = nameText && noPrices && !brand && !pack && (Object.keys(remap).length || (rowCode ? skuLen && Math.abs(rowCode.length - skuLen) >= 2 : skuCols.length || nameText === nameText.toUpperCase()));
    if (looksCategory || (Object.keys(remap).length && !rowCode)) {
      if (nameText) { category = tidyCategory(nameText); categoryCode = rowCode && skuLen && rowCode.length !== skuLen ? rowCode : ""; }
      section = { ...base, ...remap };
      continue;
    }
    if (Object.keys(remap).length) section = { ...base, ...remap };
    const nm = nameParts(get(base, "name") || nameText);
    let sku = oneLine(get(base, "sku"));
    if (sku && !codeLike(sku) && !nm.name) { nm.name = sku; sku = ""; }
    if (!nm.name && !sku) continue;
    const [costPrice, priceRaw, discountPrice] = PRICE_ROLES.map((r) => toNumber(get(section, r)));
    // the remarks column: text is a note; a number is a note too, unless this section made it the discount price
    const remark = remarkCol === undefined ? "" : oneLine(cells[remarkCol]);
    const notes = !remark || /^[\d,.\s\-–]*$/.test(remark) && toNumber(remark) == null ? "" : section[remarkCol] === "notes" ? (toNumber(remark) != null ? `Remarks: ${toNumber(remark)}` : remark) : toNumber(remark) == null ? remark : "";
    const row = {
      sku: sku.slice(0, 64), name: nm.name || `Item ${sku}`, category: tidyCategory(oneLine(get(base, "category")) || category || "General") || "General",
      categoryCode: oneLine(get(base, "categoryCode")) && codeLike(oneLine(get(base, "categoryCode"))) ? oneLine(get(base, "categoryCode")) : categoryCode,
      brand: brand && !/^[-–]+$/.test(brand) ? brand.slice(0, 60) : "", packSize: pack.slice(0, 60),
      costPrice, price: priceRaw, discountPrice, stock: toInt(get(base, "stock")),
      description: [oneLine(get(base, "description")), nm.more].filter(Boolean).join(" ").slice(0, 2000), notes: notes.slice(0, 500),
      info: nm.info, size: oneLine(get(base, "size")).slice(0, 40), colour: oneLine(get(base, "colour")).slice(0, 40), variant: oneLine(get(base, "variant")).slice(0, 60),
      imageRef: oneLine(get(base, "image")), source: grid.source, line: n, embedded: images,
    };
    out.push(row);
    if (out.length >= MAX_ROWS) { warnings.push(`Only the first ${MAX_ROWS} rows are read`); break; }
  }
  return { rows: out, warnings };
}

/* ---------- readers: a file -> grids and/or text ---------- */
function cellValue(v) {
  if (v == null) return "";
  if (typeof v === "number") return Number.isInteger(v) ? String(v) : String(v);
  if (v instanceof Date) return v.toISOString().slice(0, 10);
  if (typeof v === "object") {
    if (v.richText) return v.richText.map((r) => r.text).join("");
    if ("result" in v) return cellValue(v.result);
    if (v.text) return cellValue(v.text);
    if (v.error) return "";
    return "";
  }
  return String(v);
}
async function readXlsx(buffer, name) {
  const ExcelJS = require("exceljs"), wb = new ExcelJS.Workbook();
  try { await wb.xlsx.load(buffer); } catch { throw fail(400, `${name}: this spreadsheet can't be opened`); }
  const grids = [];
  for (const ws of wb.worksheets) {
    if (ws.state && ws.state !== "visible") continue;
    const rows = [], byRow = {};
    for (const img of ws.getImages()) {
      const media = wb.getImage(Number(img.imageId));
      const r = Math.floor(img.range?.tl?.nativeRow ?? img.range?.tl?.row ?? -1) + 1;
      if (media?.buffer && r > 0) (byRow[r] ||= []).push({ buffer: media.buffer, ext: media.extension, name: `${ws.name}-row${r}.${media.extension}` });
    }
    const width = Math.min(ws.columnCount || 0, 60);
    for (let r = 1; r <= Math.min(ws.rowCount || 0, MAX_ROWS + 200); r++) {
      const row = ws.getRow(r), cells = [];
      for (let c = 1; c <= width; c++) {
        const cell = row.getCell(c);
        cells.push(cell.isMerged && cell.master && cell.master.address !== cell.address ? "" : cellValue(cell.value));
      }
      rows.push({ n: r, cells, images: byRow[r] || [] });
    }
    // a picture anchored a row above or below the product it shows
    const orphans = Object.keys(byRow).map(Number).filter((r) => !rows[r - 1] || !rows[r - 1].cells.some((c) => oneLine(c)));
    for (const r of orphans) { const near = rows.find((x) => Math.abs(x.n - r) <= 1 && x.cells.some((c) => oneLine(c)) && x !== rows[r - 1]); if (near) near.images = [...near.images, ...byRow[r]]; }
    if (rows.some((r) => r.cells.some((c) => oneLine(c)))) grids.push({ source: wb.worksheets.length > 1 ? `${name} · ${ws.name}` : name, rows });
  }
  return { grids, text: "" };
}

// RFC 4180 CSV with the separator guessed (, ; tab |)
function parseDelimited(text) {
  const sample = text.split("\n").slice(0, 20);
  const sep = [",", "\t", ";", "|"].map((s) => [s, sample.map((l) => l.split(s).length - 1)]).filter(([, c]) => c.filter((x) => x > 0).length >= Math.min(3, sample.length))
    .sort((a, b) => Math.min(...b[1].filter((x) => x > 0)) - Math.min(...a[1].filter((x) => x > 0)))[0]?.[0];
  if (!sep) return null;
  const rows = []; let row = [], cell = "", quoted = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quoted) { if (ch === '"' && text[i + 1] === '"') { cell += '"'; i++; } else if (ch === '"') quoted = false; else cell += ch; continue; }
    if (ch === '"' && cell === "") quoted = true;
    else if (ch === sep) { row.push(cell); cell = ""; }
    else if (ch === "\n" || ch === "\r") { if (ch === "\r" && text[i + 1] === "\n") i++; row.push(cell); rows.push(row); row = []; cell = ""; }
    else cell += ch;
  }
  if (cell || row.length) { row.push(cell); rows.push(row); }
  return rows.map((cells, i) => ({ n: i + 1, cells }));
}
const decode = (buffer) => {
  if (buffer[0] === 0xff && buffer[1] === 0xfe) return buffer.slice(2).toString("utf16le");
  return buffer.toString("utf8").replace(/^\ufeff/, "");
};

// PDF price lists: the text positions are put back into columns under the header row
async function readPdf(buffer, name) {
  let doc;
  try { const { getDocumentProxy } = await import("unpdf"); doc = await getDocumentProxy(new Uint8Array(buffer)); } catch { throw fail(400, `${name}: this PDF can't be opened`); }
  const lines = [];
  for (let p = 1; p <= Math.min(doc.numPages, 200); p++) {
    const items = (await (await doc.getPage(p)).getTextContent()).items.filter((i) => i.str && i.str.trim())
      .map((i) => ({ s: i.str.trim(), x: i.transform[4], y: i.transform[5], w: i.width || i.str.length * 4 }));
    items.sort((a, b) => b.y - a.y || a.x - b.x);
    for (const it of items) {
      const line = lines.find((l) => l.page === p && Math.abs(l.y - it.y) <= 2);
      if (line) line.items.push(it); else lines.push({ page: p, y: it.y, items: [it] });
    }
  }
  lines.forEach((l) => l.items.sort((a, b) => a.x - b.x));
  const text = lines.map((l) => l.items.map((i) => i.s).join(" ")).join("\n");
  // the header: the line whose words name the most fields
  let head = null;
  for (const l of lines) {
    const roles = new Set(l.items.flatMap((i) => rolesOf(i.s)));
    if (roles.size >= 3 && (!head || roles.size > head.roles.size)) head = { line: l, roles };
  }
  if (!head) return { grids: [], text };
  const cols = head.line.items.map((i) => ({ label: i.s, left: i.x, right: i.x + i.w, roles: rolesOf(i.s) })).filter((c) => c.roles.length || c.label.length < 30);
  const bounds = cols.slice(1).map((c, k) => (cols[k].right + c.left) / 2);
  const colAt = (it) => { const mid = it.x + it.w / 2; let k = 0; while (k < bounds.length && mid > bounds[k]) k++; return k; };
  const first = cols[0].roles.filter((r) => ["category", "sku", "name"].includes(r)).length >= 2 || cols[0].roles.includes("sku"); // "Code & Name" in one column
  const headerCells = first ? ["Code", "Product Name", ...cols.slice(1).map((c) => c.label)] : cols.map((c) => c.label);
  const headY = new Map(); // page -> y of its header line (rows above it are titles)
  for (const l of lines) if (l.items.map((i) => i.s).join(" ").toLowerCase() === head.line.items.map((i) => i.s).join(" ").toLowerCase()) headY.set(l.page, l.y);
  const firstX = (l) => l.items.find((i) => colAt(i) === 0)?.x ?? Infinity;
  const xs = {};
  for (const l of lines) { const t = l.items.find((i) => colAt(i) === 0); if (t && /^\d{4,}\b/.test(t.s)) xs[Math.round(t.x)] = (xs[Math.round(t.x)] || 0) + 1; }
  const codeX = Number(Object.entries(xs).sort((a, b) => b[1] - a[1])[0]?.[0] ?? Infinity);
  const parsed = [];
  for (const l of lines) {
    if (headY.has(l.page) && l.y >= headY.get(l.page) - 1) continue;
    const parts = cols.map(() => []);
    for (const it of l.items) parts[colAt(it)].push(it.s);
    let cells = parts.map((p) => p.join(" "));
    if (first) {
      const m = /^(\S+)\s*(.*)$/.exec(cells[0] || "");
      cells = m && codeLike(m[1]) && firstX(l) <= codeX + 4 ? [m[1], m[2], ...cells.slice(1)] : ["", cells[0], ...cells.slice(1)];
    }
    parsed.push({ page: l.page, y: l.y, cells, code: first ? cells[0] : "" });
  }
  // a long name wraps over lines above and below the line with the code: those lines join the nearest code line
  // a line without a code and without prices continues the cells of the code line next to it
  const priceAt = headerCells.map((h, k) => (rolesOf(h).some((x) => ["costPrice", "price"].includes(x)) ? k : -1)).filter((k) => k >= 0);
  const isText = (r) => !r.code && priceAt.every((k) => !r.cells[k] || toNumber(r.cells[k]) == null);
  const codeRows = parsed.filter((r) => r.code), rows = [];
  for (const r of parsed) {
    if (!isText(r) || !codeRows.length) continue;
    const near = codeRows.filter((c) => c.page === r.page).sort((a, b) => Math.abs(a.y - r.y) - Math.abs(b.y - r.y))[0];
    if (near && Math.abs(near.y - r.y) <= 14 && near.code.length >= 4) (near.wrap ||= []).push(r), (r.joined = true);
  }
  for (const r of parsed) {
    if (r.joined) continue;
    if (r.wrap) {
      const all = [...r.wrap, r].sort((a, b) => b.y - a.y);
      r.cells = r.cells.map((c, k) => (k === 0 ? c : all.map((x) => x.cells[k]).filter(Boolean).join("\n")));
    }
    rows.push({ n: rows.length + 1, cells: r.cells, page: r.page });
  }
  return { grids: [{ source: name, rows: [{ n: 0, cells: headerCells }, ...rows] }], text };
}

// Word: every table is a grid (pictures inside a table row belong to that row); the rest is text
async function readDocx(buffer, name) {
  const mammoth = require("mammoth"), pictures = [];
  let html;
  try {
    html = (await mammoth.convertToHtml({ buffer }, { convertImage: mammoth.images.imgElement(async (image) => {
      const data = await image.read(); pictures.push({ buffer: data, ext: (image.contentType || "image/png").split("/")[1], name: `${name}-picture${pictures.length + 1}` });
      return { src: `img:${pictures.length - 1}` };
    }) })).value;
  } catch { throw fail(400, `${name}: this Word file can't be opened`); }
  const strip = (h) => cleanText(h.replace(/<br\s*\/?>|<\/p>/gi, "\n").replace(/<[^>]+>/g, "").replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&#39;/g, "'"));
  const grids = [];
  const tables = [...html.matchAll(/<table[\s\S]*?<\/table>/gi)].map((m) => m[0]);
  tables.forEach((t, k) => {
    const rows = [...t.matchAll(/<tr[\s\S]*?<\/tr>/gi)].map((m, i) => {
      const cells = [...m[0].matchAll(/<t[dh][^>]*>([\s\S]*?)<\/t[dh]>/gi)].map((c) => c[1]);
      const images = cells.flatMap((c) => [...c.matchAll(/src="img:(\d+)"/g)].map((x) => pictures[Number(x[1])]).filter(Boolean));
      return { n: i + 1, cells: cells.map(strip), images };
    });
    grids.push({ source: tables.length > 1 ? `${name} · table ${k + 1}` : name, rows });
  });
  const text = strip(html.replace(/<table[\s\S]*?<\/table>/gi, "\n"));
  return { grids, text, pictures: tables.length ? [] : pictures };
}

// JSON: a list of products (or { products: [...] }); the keys are read like a header row
function readJson(buffer, name) {
  let data;
  try { data = JSON.parse(decode(buffer)); } catch { throw fail(400, `${name}: this is not valid JSON`); }
  const list = Array.isArray(data) ? data : data.products || data.items || data.data || data.rows || Object.values(data).find(Array.isArray) || [];
  const objs = list.filter((x) => x && typeof x === "object" && !Array.isArray(x)).slice(0, MAX_ROWS);
  if (!objs.length) return { grids: [], text: "" };
  const keys = [...new Set(objs.flatMap((o) => Object.keys(o).filter((k) => typeof o[k] !== "object" || o[k] === null)))];
  const rows = [{ n: 0, cells: keys }];
  const variants = [];
  objs.forEach((o, i) => {
    rows.push({ n: i + 1, cells: keys.map((k) => (o[k] == null ? "" : String(o[k]))) });
    if (Array.isArray(o.variants)) variants.push({ row: i + 1, list: o.variants });
  });
  return { grids: [{ source: name, rows, variants }], text: "" };
}

/* ---------- free text: patterns, then the self-hosted AI ---------- */
function rowsFromTextPatterns(text, source) {
  const out = [];
  let category = "";
  for (const raw of cleanText(text).split("\n")) {
    const line = raw.trim();
    if (!line || line.length > 200) continue;
    const m = /^(.+?)[\s:|\-–=]+(?:৳|tk\.?|taka|bdt|rs\.?)?\s*([\d০-৯][\d০-৯,]*(?:\.\d+)?)\s*(?:৳|tk\.?|taka|টাকা|bdt|\/-)?\s*$/i.exec(line);
    const phone = m && (/^(\+?88)?0?1[3-9]\d{8}$/.test(m[2].replace(/,/g, "")) || m[2].replace(/\D/g, "").length >= 9);
    const notProduct = /\b(total|sub-?total|delivery|shipping|vat|discount|call|phone|mobile|hotline|whats ?app|contact|page)\b/i.test(line);
    if (m && !phone && !notProduct && toNumber(m[2]) != null && m[1].trim().length >= 3 && /[A-Za-zঀ-৿]{2}/.test(m[1])) {
      const nm = m[1].replace(/[\s:|\-–=]+$/, "").trim();
      const code = /^(\S+)\s+(.+)$/.exec(nm);
      const sku = code && codeLike(code[1]) && /^\d{3,}|[A-Z]+[-_]?\d+/.test(code[1]) ? code[1] : "";
      out.push({ sku, name: (sku ? code[2] : nm).slice(0, 200), category: category || "General", price: toNumber(m[2]), source, line: out.length + 1, info: [], via: "pattern" });
    } else if (line.length <= 60 && !/\d{3,}/.test(line) && /^[^a-z]*[A-Zঀ-৿]/.test(line) && line === line.toUpperCase()) category = tidyCategory(line);
  }
  return out;
}

const AI_PROMPT = `You read a product list or catalogue of a shop and return every product in it.
For each product: name, sku (code, if written), category (the heading it is under, if any), brand, packSize, price (selling price / MRP), costPrice (trade price / TP / purchase price, if written), description (short), variants (sizes / colours / options with their own price, if written).
Rules: copy names and numbers exactly as written. A price must be a number that is written in the text next to that product; if no price is written, use null. Never invent, estimate or calculate anything. Leave out delivery charges, totals and phone numbers.
Return JSON only: {"products":[{"name":"","sku":"","category":"","brand":"","packSize":"","price":null,"costPrice":null,"description":"","variants":[{"name":"","price":null}]}]}`;

async function rowsFromTextAI(org, text, source, warnings) {
  const gateway = require("../ai/gateway");
  const chunks = [];
  let buf = "";
  for (const line of cleanText(text).split("\n")) { if ((buf + line).length > 3000 && buf) { chunks.push(buf); buf = ""; } buf += line + "\n"; }
  if (buf.trim()) chunks.push(buf);
  const out = [];
  for (const chunk of chunks.slice(0, 12)) {
    const known = new Set(V.numbersIn(chunk));
    const grounded = (n) => n == null || known.has(Number(n));
    try {
      const r = await gateway.run({
        org, task: "knowledge.extract", json: true, schema: null, maxTokens: 1800, temperature: 0, cacheTags: ["products"],
        system: AI_PROMPT, user: V.untrusted(chunk, "catalogue"),
        validate: (d) => {
          if (!Array.isArray(d?.products)) return ["products is missing"];
          const bad = d.products.filter((p) => !grounded(toNumber(p?.price)) || !grounded(toNumber(p?.costPrice)));
          return bad.length ? [`prices not in the text: ${bad.slice(0, 3).map((p) => p.price).join(", ")}`] : [];
        },
        degraded: () => ({ products: [] }),
      });
      if (r.degraded) { warnings.push(`${source}: the AI is not available for this (${r.reason || "benchmark gate"}); rows come from simple patterns only`); return null; }
      for (const p of r.data.products || []) {
        const price = toNumber(p?.price), costPrice = toNumber(p?.costPrice);
        if (!p?.name || !grounded(price) || !grounded(costPrice)) continue; // never a made-up price
        out.push({
          sku: codeLike(oneLine(p.sku)) ? oneLine(p.sku).slice(0, 64) : "", name: oneLine(p.name).slice(0, 200), category: tidyCategory(p.category || "") || "General", brand: oneLine(p.brand).slice(0, 60), packSize: oneLine(p.packSize).slice(0, 60),
          price, costPrice, description: oneLine(p.description).slice(0, 1000), info: [], source, line: out.length + 1, via: "ai",
          variants: (Array.isArray(p.variants) ? p.variants : []).filter((v) => v?.name && grounded(toNumber(v.price))).slice(0, 20).map((v) => ({ name: oneLine(v.name).slice(0, 60), price: toNumber(v.price) })),
        });
      }
    } catch (e) {
      warnings.push(`${source}: the AI could not read part of this text (${e.message.slice(0, 80)}); rows come from simple patterns there`);
      return null;
    }
  }
  return out;
}

/* ---------- photos ---------- */
const sniffImage = (b) => (b[0] === 0x89 && b[1] === 0x50 ? "image/png" : b[0] === 0xff && b[1] === 0xd8 ? "image/jpeg" : b.slice(0, 4).toString() === "RIFF" && b.slice(8, 12).toString() === "WEBP" ? "image/webp" : null);
async function keepPhoto(org, img) {
  const type = sniffImage(img.buffer);
  if (!type) return { error: `${img.name}: not a JPG, PNG or WebP picture` };
  if (img.buffer.length > MAX_PHOTO) return { error: `${img.name}: the picture is too big (max 1.5 MB). Make it smaller and add it in the preview.` };
  const p = await Photo.create({ organizationId: org, kind: "import", mimeType: type, data: img.buffer.toString("base64"), size: img.buffer.length });
  return { url: `/photos/${p._id}` };
}

// Loose pictures -> rows: by SKU in the file name (101101.jpg, 101101-2.png), then by the product name, then by number (3.jpg = row 3)
function matchImages(rows, images) {
  const bySku = new Map(rows.filter((r) => r.sku).map((r) => [normKey(r.sku), r]));
  const left = [];
  const byFile = new Map(rows.filter((r) => r.imageRef).map((r) => [r.imageRef.split(/[\\/]/).pop().toLowerCase(), r]));
  for (const img of images) {
    const named = byFile.get(img.name.split("/").pop().toLowerCase());
    if (named) { (named.pending ||= []).push({ ...img, how: "file name" }); continue; }
    const stem = img.name.split("/").pop().replace(/\.[^.]+$/, "");
    const key = normKey(stem);
    let row = bySku.get(key) || bySku.get(normKey(stem.split(/[-_ (]/)[0]));
    let how = row ? "sku" : "";
    if (!row) {
      const w = new Set(words(stem));
      if (w.size) {
        const scored = rows.map((r) => { const rw = new Set(words(r.name)); const both = [...w].filter((x) => rw.has(x)).length; return { r, s: both / new Set([...w, ...rw]).size }; }).sort((a, b) => b.s - a.s);
        if (scored[0]?.s >= 0.5 && scored[0].s > (scored[1]?.s || 0)) { row = scored[0].r; how = "name"; }
      }
    }
    if (!row && /^\d{1,4}$/.test(stem) && rows[Number(stem) - 1]) { row = rows[Number(stem) - 1]; how = "order"; }
    if (row) (row.pending ||= []).push({ ...img, how }); else left.push(img);
  }
  return left;
}

/* ---------- photos for rows that came without one ---------- */
// In order: (1) a product the shop already has with a photo (same SKU, same model code, same name: "HS30" = "HS 30
// Hair Straightener"), (2) a picture uploaded for a post (MediaAsset, by its file name), (3) a post / photo / video on
// the shop's own Facebook Page or Instagram: its caption, then the model code OCR reads in the picture. The picture is
// copied into a new import photo (the original stays where it is); nothing is ever taken from another workspace.
const MAX_PAGE_READS = 20, MAX_PAGE_PICTURES = 40, MAX_FIND = 300;
const photoIdOf = (url) => /^\/photos\/([\w-]{6,40})$/.exec(String(url || ""))?.[1] || "";
async function copyPicture(org, url, name, reader) {
  const id = photoIdOf(url);
  if (id) {
    const ph = await Photo.findOne({ _id: id, organizationId: org }).select("data").lean();
    return ph?.data ? keepPhoto(org, { name, buffer: Buffer.from(ph.data, "base64") }) : null;
  }
  if (!/^https:\/\//.test(String(url || ""))) return null;
  const scan = require("./metaProductScan");
  const buffer = reader ? await scan.downloadPicture(reader, url) : await require("../lib/web").fetchImage(url).catch(() => null);
  return buffer ? keepPhoto(org, { name, buffer }) : null;
}
async function findPhotos(org, rows, deps = {}) {
  const scan = require("./metaProductScan");
  const want = rows.filter((r) => !r.images.length && r.name).slice(0, MAX_FIND);
  if (!want.length) return { found: 0 };
  const signs = new Map(want.map((r) => [r, scan.signOf(r.name, r.sku || "")]));
  let found = 0;
  const put = async (r, url, how, reader) => {
    const saved = await copyPicture(org, url, `${r.name}-photo`, reader).catch(() => null);
    if (!saved?.url) return false;
    r.images.push(saved.url); r.imageMatch = how; found++;
    return true;
  };
  // (1) the shop's own products that have a photo
  const own = (await Product.find({ organizationId: org, imageUrl: { $nin: ["", null] } }).select("name sku imageUrl").limit(20000).lean()).map((p) => ({ p, sign: scan.signOf(p.name, p.sku || "") }));
  for (const r of want) {
    const hit = own.find((x) => scan.sameProduct(signs.get(r), x.sign));
    if (hit) await put(r, hit.p.imageUrl, "existing product");
  }
  // (2) pictures uploaded for posts, by file name (kept a day; local files only)
  let left = want.filter((r) => !r.images.length);
  if (left.length) {
    const { MediaAsset } = require("../models");
    const assets = await MediaAsset.find({ organizationId: org, kind: "image", name: { $nin: ["", null] } }).select("name file").sort({ createdAt: -1 }).limit(500).lean();
    const dir = require("../config").UPLOADS_DIR, path = require("path"), fs = require("fs");
    for (const r of left) {
      const a = assets.find((m) => m.file && scan.sameProduct(signs.get(r), scan.signOf(String(m.name).replace(/\.[^.]+$/, "").replace(/[-_]+/g, " "))));
      if (!a) continue;
      const buffer = await fs.promises.readFile(path.join(dir, path.basename(a.file))).catch(() => null);
      if (buffer) { const saved = await keepPhoto(org, { name: a.name, buffer }); if (saved.url) { r.images.push(saved.url); r.imageMatch = "uploaded picture"; found++; } }
    }
  }
  // (3) the shop's own Pages: caption first, then the model code printed in the picture (a reading budget, cached 30 days)
  left = want.filter((r) => !r.images.length);
  if (left.length && deps.pages !== false) {
    const items = (await (deps.pagePictures || scan.pagePictures)(org).catch(() => [])).slice(0, 400);
    const reader = scan.pictureReader(org, MAX_PAGE_READS);
    let downloads = 0;
    const byText = (r, text) => {
      const sign = signs.get(r), codes = [...sign.codes];
      const textSign = scan.signOf(text);
      if (codes.length) return codes.some((c) => textSign.codes.has(c)) && textSign.codes.size <= 3; // a post naming many models is a list, not this product's photo
      const name = String(r.name).toLowerCase().replace(/\s+/g, " ").trim();
      return name.length >= 8 && String(text).toLowerCase().replace(/\s+/g, " ").includes(name);
    };
    for (const r of left) {
      if (downloads >= MAX_PAGE_PICTURES) break;
      const it = items.find((x) => x.text && byText(r, x.text));
      if (it) { it.used = true; downloads++; await put(r, it.picture, `${it.kind === "instagram" ? "Instagram" : "Facebook"} post`, reader); }
    }
    left = left.filter((r) => !r.images.length && signs.get(r).codes.size);
    const pending = items.filter((x) => !x.used);
    for (const it of pending) {
      if (!left.length || reader.reads.left <= 0 || downloads >= MAX_PAGE_PICTURES) break;
      const seen = await (deps.pictureWords || scan.pictureWords)(reader, it).catch(() => null);
      if (!seen?.text) continue;
      const r = left.find((x) => byText(x, seen.text));
      if (!r) continue;
      downloads++;
      if (await put(r, it.picture, "printed code in a post picture", reader)) left = left.filter((x) => x !== r);
    }
  }
  return { found };
}

/* ---------- parse: files -> preview ---------- */
const kindOf = (name, buffer) => {
  const ext = (name.match(/\.([a-z0-9]+)$/i)?.[1] || "").toLowerCase();
  if (buffer[0] === 0x50 && buffer[1] === 0x4b) return ["xlsx", "xlsm"].includes(ext) ? "xlsx" : ext === "docx" ? "docx" : ext === "zip" ? "zip" : ext === "xls" ? "xlsx" : ext || "zip";
  if (buffer.slice(0, 5).toString() === "%PDF-") return "pdf";
  if (sniffImage(buffer)) return "image";
  if (buffer[0] === 0xd0 && buffer[1] === 0xcf) return ext === "doc" ? "doc" : "xls-binary";
  if (["json"].includes(ext)) return "json";
  if (ext === "xls" || ext === "htm" || ext === "html") return /<table/i.test(buffer.slice(0, 20000).toString()) ? "html" : "csv";
  if (["csv", "tsv"].includes(ext)) return "csv";
  return "text";
};

async function readOne(file, ctx) {
  const { name, buffer } = file, kind = kindOf(name, buffer);
  ctx.files.push({ name, kind });
  if (kind === "image") return ctx.images.push({ name, buffer });
  if (kind === "zip") {
    const JSZip = require("jszip");
    let zip;
    try { zip = await JSZip.loadAsync(buffer); } catch { throw fail(400, `${name}: this .zip can't be opened`); }
    const entries = Object.values(zip.files).filter((e) => !e.dir && !/(^|\/)(__MACOSX|\.)/.test(e.name) && !e.name.includes(".."));
    if (entries.length > MAX_ZIP_ENTRIES) throw fail(400, `${name}: too many files in the .zip (max ${MAX_ZIP_ENTRIES})`);
    let total = 0;
    for (const e of entries) {
      total += e._data?.uncompressedSize || 0;
      if (total > MAX_ZIP_BYTES) throw fail(400, `${name}: the .zip is too big when unpacked`);
      const inner = await e.async("nodebuffer");
      if (inner.length > MAX_ZIP_BYTES) throw fail(400, `${name}: the .zip is too big when unpacked`);
      if (inner[0] === 0x50 && inner[1] === 0x4b && /\.zip$/i.test(e.name)) continue; // no zip inside a zip
      await readOne({ name: e.name, buffer: inner }, ctx);
    }
    return;
  }
  let r;
  if (kind === "xlsx") r = await readXlsx(buffer, name);
  else if (kind === "xls-binary") return ctx.warnings.push(`${name}: old Excel 97-2003 files can't be read. Open it in Excel and save as .xlsx (or .csv), then upload again.`);
  else if (kind === "doc") return ctx.warnings.push(`${name}: old Word .doc files can't be read. Save it as .docx and upload again.`);
  else if (kind === "pdf") r = await readPdf(buffer, name);
  else if (kind === "docx") r = await readDocx(buffer, name);
  else if (kind === "json") r = readJson(buffer, name);
  else if (kind === "html") {
    const html = decode(buffer);
    r = { grids: [...html.matchAll(/<table[\s\S]*?<\/table>/gi)].map((t, k) => ({ source: `${name} · table ${k + 1}`, rows: [...t[0].matchAll(/<tr[\s\S]*?<\/tr>/gi)].map((m, i) => ({ n: i + 1, cells: [...m[0].matchAll(/<t[dh][^>]*>([\s\S]*?)<\/t[dh]>/gi)].map((c) => cleanText(c[1].replace(/<[^>]+>/g, " ").replace(/&nbsp;/g, " ").replace(/&amp;/g, "&"))) })) })), text: "" };
  } else {
    const text = decode(buffer);
    const rows = kind === "csv" || /\t|;|,|\|/.test(text.split("\n").slice(0, 5).join("")) ? parseDelimited(text) : null;
    r = rows && rows.length > 1 && rows.slice(0, 10).filter((x) => x.cells.length > 1).length >= Math.min(3, rows.length) ? { grids: [{ source: name, rows }], text: "" } : { grids: [], text };
  }
  for (const pic of r.pictures || []) ctx.images.push(pic);
  let found = 0;
  for (const g of r.grids) {
    const { rows, warnings } = rowsFromGrid(g);
    ctx.warnings.push(...warnings);
    if (g.variants) for (const v of g.variants) { const row = rows.find((x) => x.line === v.row); if (row) row.variants = v.list.filter((x) => x && x.name).slice(0, 50).map((x) => ({ name: oneLine(x.name).slice(0, 60), sku: oneLine(x.sku).slice(0, 64), price: toNumber(x.price), stock: toInt(x.stock ?? x.qty) })); }
    ctx.rows.push(...rows); found += rows.length;
  }
  if (!found && r.text && r.text.trim().length > 10) ctx.texts.push({ name, text: r.text });
  if (!found && !(r.text || "").trim() && !r.grids.length && kind !== "image") ctx.warnings.push(`${name}: no products found`);
}

const STATUS = { ready: "Ready", duplicate: "Duplicate SKU", duplicateName: "Already in the catalogue", missing_price: "Missing Price", inFile: "Duplicate in file" };

async function parse(org, files = [], opts = {}) {
  if (!files.length) throw fail(400, "Choose one or more files");
  if (files.length > MAX_FILES) throw fail(400, `At most ${MAX_FILES} files at once`);
  const ctx = { rows: [], images: [], texts: [], warnings: [], files: [] };
  for (const f of files) await readOne({ name: String(f.originalname || f.name || "file").slice(0, 120), buffer: f.buffer }, ctx);
  // free text: simple patterns first, the AI for the rest (benchmark-gated, self-hosted only)
  for (const t of ctx.texts) {
    const pattern = rowsFromTextPatterns(t.text, t.name);
    const ai = opts.ai === false ? null : await rowsFromTextAI(org, t.text, t.name, ctx.warnings);
    ctx.rows.push(...(ai && ai.length >= pattern.length ? ai : pattern));
  }
  const rows = ctx.rows.slice(0, MAX_ROWS);
  // pictures: inside the spreadsheet / Word row first, then loose files and files in the .zip
  for (const r of rows) for (const img of r.embedded || []) (r.pending ||= []).push({ ...img, how: "file" });
  const unmatched = matchImages(rows, ctx.images);
  const unmatchedImages = [];
  for (const r of rows) {
    r.images = []; r.issues = [];
    for (const img of (r.pending || []).slice(0, 10)) {
      const saved = await keepPhoto(org, img);
      if (saved.url) r.images.push(saved.url); else r.issues.push(saved.error);
    }
    if ((r.pending || []).length) r.imageMatch = r.pending[0].how;
    delete r.pending; delete r.embedded;
  }
  for (const img of unmatched.slice(0, 200)) { const saved = await keepPhoto(org, img); if (saved.url) unmatchedImages.push({ name: img.name, url: saved.url }); }
  // rows without a photo: the shop's own photos, then its Pages (opts.findPhotos === false skips it)
  if (opts.findPhotos !== false) await findPhotos(org, rows, opts.photoDeps || {}).catch((e) => ctx.warnings.push(`Photos could not be looked for: ${String(e.message || e).slice(0, 120)}`));
  // prices and duplicates
  const priceFrom = opts.priceFrom === "tp" ? "tp" : "none";
  const skus = [...new Set(rows.map((r) => r.sku).filter(Boolean))];
  const existing = await Product.find({ organizationId: org, $or: [{ sku: { $in: skus } }, { "variants.sku": { $in: skus } }, { name: { $in: [...new Set(rows.map((r) => r.name))] } }] }).select("_id name sku variants.sku archived").lean();
  const bySku = new Map(), byName = new Map();
  for (const p of existing) { if (p.sku) bySku.set(p.sku.toLowerCase(), p); for (const v of p.variants || []) if (v.sku) bySku.set(v.sku.toLowerCase(), p); byName.set(p.name.toLowerCase(), p); }
  const seen = new Set();
  rows.forEach((r, i) => {
    r.key = `r${i + 1}`;
    if (r.price == null && r.costPrice != null && priceFrom === "tp") { r.price = r.costPrice; r.issues.push("No MRP: the TP is used as the price"); }
    if (r.price != null && r.costPrice != null && r.costPrice > r.price) r.issues.push("TP is higher than MRP");
    if (r.via === "ai") r.issues.push("Read by the AI from text: check the values");
    const dupKey = r.sku ? `s:${r.sku.toLowerCase()}` : `n:${r.name.toLowerCase()}|${(r.size || "")}|${r.colour || ""}`;
    const old = r.sku ? bySku.get(r.sku.toLowerCase()) : byName.get(r.name.toLowerCase());
    if (seen.has(dupKey) && !r.size && !r.colour && !r.variant) r.status = "inFile";
    else if (old) { r.status = r.sku ? "duplicate" : "duplicateName"; r.existingId = old._id; r.existingName = old.name; }
    else if (r.price == null) r.status = "missing_price";
    else r.status = "ready";
    if (r.status !== "missing_price" && r.price == null) r.issues.push("Missing price");
    r.statusLabel = STATUS[r.status];
    seen.add(dupKey);
  });
  // main category + subcategory for every row (the sheet group stays the subcategory); the person can change them
  productCategory.classifyMany(rows).forEach((c, i) => Object.assign(rows[i], c));
  const count = (s) => rows.filter((r) => s.includes(r.status)).length;
  return {
    files: ctx.files, rows, unmatchedImages, warnings: [...new Set(ctx.warnings)],
    summary: {
      total: rows.length, ready: count(["ready"]), missingPrice: rows.filter((r) => r.price == null).length, duplicates: count(["duplicate", "duplicateName", "inFile"]),
      categories: [...new Set(rows.map((r) => r.category))], mainCategories: [...new Set(rows.map((r) => r.mainCategory).filter(Boolean))], brands: [...new Set(rows.map((r) => r.brand).filter(Boolean))],
      images: { matched: rows.filter((r) => r.images.length).length, unmatched: unmatchedImages.length },
    },
  };
}

/* ---------- commit: confirmed rows -> products ---------- */
const MODES = ["skip", "update", "create"];
const money = (v) => { const n = toNumber(v); return n == null ? null : n; };
function cleanRow(r) {
  const name = oneLine(r.name).slice(0, 200);
  if (!name) return { error: "Product name is required" };
  const info = [];
  const add = (label, value) => { const v = oneLine(value).slice(0, 300); if (v && !info.some((i) => i.label === label)) info.push({ label, value: v }); };
  add("Brand", r.brand); add("Pack size", r.packSize);
  if (money(r.discountPrice) != null) add("Discount TP", `৳${money(r.discountPrice)}`);
  for (const i of Array.isArray(r.info) ? r.info : []) add(oneLine(i.label).slice(0, 40), i.value);
  if (r.notes) add("Remarks", r.notes);
  return {
    name, sku: oneLine(r.sku).slice(0, 64), category: tidyCategory(r.category || "General") || "General", price: money(r.price), costPrice: money(r.costPrice),
    ...productCategory.fromInput({ mainCategory: r.mainCategory ?? "", subCategory: r.subCategory ?? "", format: r.format ?? "", platform: r.platform ?? "", audience: r.audience ?? "" }),
    categoryManual: r.categoryManual === true || r.categoryManual === "1",
    description: cleanText(r.description || "").slice(0, 2000), info: info.slice(0, 20), size: oneLine(r.size).slice(0, 40), colour: oneLine(r.colour).slice(0, 40), variant: oneLine(r.variant).slice(0, 60),
    attributes: Object.fromEntries(Object.entries({ brand: oneLine(r.brand), packSize: oneLine(r.packSize), categoryCode: oneLine(r.categoryCode), discountPrice: money(r.discountPrice) }).filter(([, v]) => v != null && v !== "")),
    stock: r.stock === "" || r.stock == null ? null : Math.max(0, Math.min(1e7, parseInt(r.stock, 10) || 0)),
    images: [...new Set((Array.isArray(r.images) ? r.images : []).map(String).filter((u) => /^\/photos\/[\w-]{6,40}$/.test(u)))].slice(0, 10),
    variants: Array.isArray(r.variants) ? r.variants.slice(0, 50) : [],
    thumbnail: typeof r.thumbnail === "string" && r.thumbnail.startsWith("data:image/") ? r.thumbnail : null,
    metaSource: cleanMetaSource(r.metaSource),
    // a price read from a product picture (services/metaProductScan.js): kept, but the product waits as a draft until checked
    needsCheck: r.needsCheck === true && money(r.price) != null,
  };
}
// Where a row was found on the shop's own Meta assets (services/metaProductScan.js); anything else is dropped
function cleanMetaSource(m) {
  if (!m || typeof m !== "object" || !["catalogue", "post", "photo", "video", "instagram"].includes(m.kind)) return null;
  const id = oneLine(m.id).slice(0, 80);
  const metaId = (s) => /^[\w:.-]{1,80}$/.test(s) && !/^demo-/.test(s);
  if (!metaId(id)) return null;
  const permalink = /^https:\/\/(www\.|m\.)?(facebook|instagram)\.com\//.test(String(m.permalink || "")) ? String(m.permalink).slice(0, 300) : "";
  const postId = oneLine(m.postId).slice(0, 80);
  // every post / photo / video the product was found in: popularity counts their Meta engagement
  const postIds = [...new Set([postId, ...(Array.isArray(m.postIds) ? m.postIds : [])].map((x) => oneLine(x).slice(0, 80)).filter(metaId))].slice(0, 20);
  return { kind: m.kind, id, postId, postIds, permalink, priceFrom: m.priceFrom === "picture" ? "picture" : m.priceFrom === "text" ? "text" : "", scannedAt: new Date() };
}

// the category fields of a confirmed row: empty main category = sorted by its words when saved
const catOf = (r) => (r.mainCategory
  ? { mainCategory: r.mainCategory, subCategory: r.subCategory || "", format: r.format || "", platform: r.platform || "", audience: r.audience || "", categorySource: r.categoryManual ? "manual" : "auto" }
  : { ...productCategory.classify(r), categorySource: "auto" });

async function commit(org, body = {}, actor = null) {
  const rows = Array.isArray(body.rows) ? body.rows : [];
  if (!rows.length) throw fail(400, "No rows to import");
  if (rows.length > 200) throw fail(400, "At most 200 rows per batch");
  const mode = MODES.includes(body.mode) ? body.mode : "skip";
  const missing = body.missingPrice === "draft" ? "draft" : "skip";
  const defaultStock = Math.max(0, Math.min(1e7, parseInt(body.defaultStock, 10) || 0));
  const { savePhoto } = require("./photos");
  const result = { created: 0, updated: 0, skipped: 0, failed: [], ids: [] };
  const clean = rows.map((r) => ({ key: String(r.key || ""), ...cleanRow(r) }));
  // pictures: only this workspace's imported or product photos
  const photoIds = [...new Set(clean.flatMap((r) => (r.images || []).map((u) => u.split("/").pop())))];
  const okPhotos = new Set((await Photo.find({ _id: { $in: photoIds }, organizationId: org, kind: { $in: ["import", "product"] } }).select("_id").lean()).map((p) => `/photos/${p._id}`));
  const skus = clean.map((r) => r.sku).filter(Boolean);
  const metaIds = clean.map((r) => r.metaSource?.id).filter(Boolean);
  const existing = mode === "create" ? [] : await Product.find({ organizationId: org, $or: [{ sku: { $in: skus } }, { "variants.sku": { $in: skus } }, { name: { $in: clean.map((r) => r.name).filter(Boolean) } }, ...(metaIds.length ? [{ "metaSource.id": { $in: metaIds } }] : [])] });
  // the same Meta item first, then the SKU, then the name
  const findOld = (r) => (r.metaSource && existing.find((p) => p.metaSource?.id === r.metaSource.id)) || existing.find((p) => (r.sku ? p.sku === r.sku || p.variants.some((v) => v.sku === r.sku) : p.name.toLowerCase() === r.name.toLowerCase()));
  // rows of one product with sizes / colours / options become one product with variants
  const groups = new Map();
  for (const r of clean) {
    if (r.error) { result.failed.push({ key: r.key, error: r.error }); continue; }
    if (r.price == null && missing === "skip") { result.skipped++; continue; }
    const axis = [r.size, r.colour, r.variant].filter(Boolean).join(" / ");
    const g = axis ? `${r.name.toLowerCase()}|${r.category}` : `row:${r.key}`;
    if (!groups.has(g)) groups.set(g, []);
    groups.get(g).push({ ...r, axis });
  }
  const docs = [], moves = [], photoLinks = [], updates = [];
  for (const list of groups.values()) {
    const head = list[0];
    const old = findOld(head);
    const images = list.flatMap((r) => r.images).filter((u) => okPhotos.has(u));
    if (old && mode === "skip") { result.skipped += list.length; continue; }
    if (old && mode === "update") {
      const set = { name: head.name, category: head.category };
      if (old.categorySource !== "manual") Object.assign(set, catOf(head));
      if (head.price != null) set.price = head.price;
      if (head.costPrice != null) set.costPrice = head.costPrice;
      if (head.description && !old.description) set.description = head.description;
      const info = [...(old.info || []).map((i) => ({ label: i.label, value: i.value }))];
      for (const i of head.info) { const at = info.findIndex((x) => x.label === i.label); if (at >= 0) info[at] = i; else info.push(i); }
      set.info = info.slice(0, 20);
      set.attributes = { ...(old.attributes || {}), ...head.attributes };
      if (images.length && !old.imageUrl) { set.images = images; set.imageUrl = images[0]; photoLinks.push([old._id, images]); }
      if (old.status === "draft" && head.price != null) set.status = "active";
      if (head.metaSource && !old.metaSource) set.metaSource = head.metaSource;
      updates.push({ updateOne: { filter: { _id: old._id, organizationId: org }, update: { $set: set } } });
      result.updated += list.length; result.ids.push(old._id);
      continue;
    }
    const _id = newId();
    const variants = (list.length > 1 || head.axis ? list : [head]).map((r) => {
      const qty = r.stock ?? defaultStock;
      return { _id: newId(), name: r.axis || "Default", sku: r.sku || "", price: list.length > 1 && r.price != null && r.price !== head.price ? r.price : null, values: r.axis ? Object.fromEntries([["size", r.size], ["colour", r.colour], ["option", r.variant]].filter(([, v]) => v)) : undefined, onHand: qty, reserved: 0, available: qty };
    });
    if (head.variants.length && list.length === 1) {
      variants.splice(0, variants.length, ...head.variants.filter((v) => v?.name).map((v) => { const qty = toInt(v.stock) ?? defaultStock; return { _id: newId(), name: oneLine(v.name).slice(0, 60), sku: oneLine(v.sku).slice(0, 64), price: money(v.price), onHand: qty, reserved: 0, available: qty }; }));
    }
    const price = head.price ?? Math.min(...list.map((r) => r.price).filter((p) => p != null)) ?? null;
    const doc = {
      _id, organizationId: org, name: head.name, sku: list.length > 1 ? "" : head.sku, category: head.category, ...catOf(head), price: Number.isFinite(price) ? price : 0, costPrice: head.costPrice,
      description: head.description, info: head.info, attributes: head.attributes, images, imageUrl: images[0] || "",
      status: Number.isFinite(price) && !head.needsCheck ? "active" : "draft", source: head.metaSource ? "meta" : "import", variants,
      ...(head.metaSource ? { metaSource: head.metaSource } : {}),
    };
    docs.push({ doc, thumbnail: !images.length ? head.thumbnail : null, keys: list.map((r) => r.key) });
    for (const v of variants) if (v.onHand) moves.push({ organizationId: org, productId: _id, variantId: v._id, label: stock.labelOf(doc, v), onHandChange: v.onHand, reason: "initial", note: "bulk import" });
    if (images.length) photoLinks.push([_id, images]);
  }
  if (updates.length) await Product.bulkWrite(updates, { ordered: false });
  if (docs.length) {
    let why = "";
    try { await Product.insertMany(docs.map((d) => d.doc), { ordered: false }); } catch (e) { why = (e.writeErrors?.[0]?.errmsg || e.message || "could not be saved").slice(0, 160); }
    const createdIds = new Set((await Product.find({ organizationId: org, _id: { $in: docs.map((d) => d.doc._id) } }).select("_id").lean()).map((p) => p._id));
    result.created += createdIds.size;
    for (const d of docs) if (!createdIds.has(d.doc._id)) result.failed.push({ key: d.keys[0], error: why || "could not be saved" });
    result.ids.push(...createdIds);
    if (moves.length) await StockMovement.insertMany(moves.filter((m) => createdIds.has(m.productId)), { ordered: false });
    // a simple picture with the name and category, only when the person asked for it
    for (const d of docs.filter((x) => x.thumbnail && createdIds.has(x.doc._id))) {
      try { const url = await savePhoto(org, d.thumbnail, { kind: "product", productId: d.doc._id }); await Product.updateOne({ _id: d.doc._id, organizationId: org }, { $set: { imageUrl: url, images: [url] } }); } catch { /* a bad picture never stops the import */ }
    }
    const { emit } = require("../platform/events");
    for (const d of docs) if (createdIds.has(d.doc._id)) await emit(org, "product.created", { productId: d.doc._id, name: d.doc.name, source: "import" });
  }
  if (photoLinks.length) await Photo.bulkWrite(photoLinks.flatMap(([productId, urls]) => urls.map((u) => ({ updateOne: { filter: { _id: u.split("/").pop(), organizationId: org }, update: { $set: { kind: "product", productId } } } }))), { ordered: false });
  // the AI's answers and texts that used old prices are forgotten; the catalogue search sees the new products at once
  await require("../ai/gateway").invalidate(org, "products", ...result.ids.map((id) => `product:${id}`)).catch(() => {});
  const { audit } = require("../platform/audit");
  await audit(org, "product.import", { entity: "product", summary: `Bulk import${body.file ? ` from ${String(body.file).slice(0, 80)}` : ""}: ${result.created} created, ${result.updated} updated, ${result.skipped} skipped, ${result.failed.length} failed`, after: { created: result.created, updated: result.updated, skipped: result.skipped, failed: result.failed.length, mode, defaultStock, batch: body.batch || null }, actor });
  return result;
}

// Imported pictures that never became a product's picture: removed after a day
const sweepImportPhotos = () => Photo.deleteMany({ kind: "import", createdAt: { $lt: new Date(Date.now() - 86400e3) } });
// One picture added in the preview (made smaller in the browser): kept like an imported picture until commit
async function keepUploadedPhoto(org, dataUrl) {
  const m = /^data:(image\/(?:jpeg|png|webp));base64,([A-Za-z0-9+/=]+)$/.exec(String(dataUrl || ""));
  if (!m) throw fail(400, "Choose a JPG, PNG or WebP photo");
  const saved = await keepPhoto(org, { name: "photo", buffer: Buffer.from(m[2], "base64") });
  if (!saved.url) throw fail(400, saved.error);
  return saved.url;
}

module.exports = { parse, commit, sweepImportPhotos, keepUploadedPhoto, keepPhoto, rowsFromTextPatterns, rowsFromTextAI, toNumber, _test: { findPhotos, copyPicture, readOne, toNumber, cleanText, unmojibake, rowsFromGrid, readXlsx, readPdf, readDocx, readJson, parseDelimited, rowsFromTextPatterns, matchImages, kindOf, codeLike, tidyCategory } };
