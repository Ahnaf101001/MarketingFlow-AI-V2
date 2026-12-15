// Reads the words printed INSIDE a product picture (a sale banner: "Mesh Nebulizer", "Product Code : IH 50",
// "PRICE 10,715 TK") for services/metaProductScan.js. Self-hosted only (SRS AI-00):
//   1. a self-hosted vision model, when one with the "vision" capability is in the model registry (Super Admin → AI),
//      asked only to COPY the writing;
//   2. otherwise Tesseract OCR (Apache-2.0), English + Bangla: the tesseract program (installed in the Docker image), or
//      where it is not installed (the native Windows runtime) the same engine as WebAssembly (tesseract.js, Apache-2.0)
//      with its English + Bangla data kept in .cache/tessdata (TESSDATA_CACHE). Nothing leaves the server.
// The price, code and name are then taken from that copied text by the rules below (parse), never by a model, so a
// price is only ever a number printed in the picture (FR-COM-AR-02). The scanner still saves such a product as a draft
// ("price read from the picture: check it"), because reading a picture can be wrong.
const { spawn } = require("child_process");
const productCategory = require("./productCategory");

const TIMEOUT_MS = 25000;
let tesseractMissing = false;

// Tesseract reads the picture from stdin; --psm 11 finds scattered text (banners), not a page of lines. With "tsv" it
// also says where each word is (the second pass looks closer at the line of "Product Code").
function tesseract(buffer, { psm = "11", tsv = false, lang = "eng+ben" } = {}) {
  if (tesseractMissing) return Promise.resolve(null);
  return new Promise((resolve) => {
    let out = "", done = false;
    const finish = (v) => { if (!done) { done = true; clearTimeout(timer); resolve(v); } };
    const p = spawn("tesseract", ["stdin", "stdout", "-l", lang, "--psm", String(psm), ...(tsv ? ["tsv"] : [])], { stdio: ["pipe", "pipe", "ignore"] });
    const timer = setTimeout(() => { p.kill("SIGKILL"); finish(null); }, TIMEOUT_MS);
    p.on("error", (e) => { if (e.code === "ENOENT") tesseractMissing = true; finish(null); });
    p.stdout.on("data", (d) => { out += d; if (out.length > 20000) p.kill("SIGKILL"); });
    p.on("close", (code) => finish(code === 0 ? out : null));
    p.stdin.on("error", () => {});
    p.stdin.end(buffer);
  });
}

// Tesseract as WebAssembly: one worker, made once and kept while pictures come (made again after 10 idle minutes)
const path = require("path");
const TESS_CACHE = process.env.TESSDATA_CACHE || path.join(__dirname, "..", "..", ".cache", "tessdata");
let wasm = null, wasmIdle = null, wasmBroken = false;
function wasmWorker() {
  if (wasmBroken) return null;
  if (!wasm) {
    let createWorker;
    try { ({ createWorker } = require("tesseract.js")); } catch { wasmBroken = true; return null; }
    wasm = createWorker(["eng", "ben"], 1, { cachePath: TESS_CACHE, logger: () => {}, errorHandler: () => {} })
      .then(async (w) => { await w.setParameters({ tessedit_pageseg_mode: "11", debug_file: "/dev/null" }); return w; })
      .catch((e) => { console.warn("OCR (tesseract.js):", e.message); wasm = null; return null; });
  }
  clearTimeout(wasmIdle);
  wasmIdle = setTimeout(async () => { const w = await wasm; wasm = null; await w?.terminate().catch(() => {}); }, 600e3);
  wasmIdle.unref?.();
  return wasm;
}
// One picture at a time on the one worker: a pass sets its page mode and reads, and no other picture's pass can change
// the mode in between
let wasmTurn = Promise.resolve();
function tesseractWasm(buffer, { psm = "11", words = false } = {}) {
  const job = wasmTurn.then(async () => {
    const w = await wasmWorker();
    if (!w) return null;
    const read = (async () => { await w.setParameters({ tessedit_pageseg_mode: String(psm) }); return w.recognize(buffer, {}, words ? { text: true, blocks: true } : { text: true }); })();
    const r = await Promise.race([read, new Promise((resolve) => setTimeout(() => resolve(null), TIMEOUT_MS).unref?.())]).catch(() => null);
    if (!r?.data) return null;
    if (!words) return { text: r.data.text ?? "" };
    const list = [];
    for (const b of r.data.blocks || []) for (const p of b.paragraphs || []) for (const l of p.lines || []) for (const wd of l.words || []) list.push({ text: wd.text, box: wd.bbox });
    return { text: r.data.text ?? "", words: list };
  });
  wasmTurn = job.catch(() => null);
  return job;
}
// the program's TSV: one row per word with its box (level 5)
function wordsOfTsv(tsv) {
  const list = [], lines = [];
  for (const row of String(tsv || "").split(/\r?\n/).slice(1)) {
    const c = row.split("\t");
    if (c.length < 12 || c[0] !== "5" || !c[11].trim()) continue;
    const [left, top, width, height] = c.slice(6, 10).map(Number);
    list.push({ text: c[11], box: { x0: left, y0: top, x1: left + width, y1: top + height } });
    const key = c.slice(1, 5).join(":");
    if (lines.at(-1)?.key === key) lines.at(-1).words.push(c[11]); else lines.push({ key, words: [c[11]] });
  }
  return { text: lines.map((l) => l.words.join(" ")).join("\n"), words: list };
}
// the program first (faster), the WebAssembly engine where the program is not installed
async function ocrPass(buffer, opts = {}) {
  if (!tesseractMissing) {
    const out = await tesseract(buffer, { psm: opts.psm, tsv: !!opts.words });
    if (out != null) return opts.words ? wordsOfTsv(out) : { text: out };
  }
  return tesseractWasm(buffer, opts);
}
const ocr = async (buffer) => (await ocrPass(buffer))?.text ?? null;
// made ready before the first customer photo (the worker calls it at start)
// ends the WebAssembly worker now (tests, shutdown): the next picture makes it again
async function stop() { clearTimeout(wasmIdle); const w = await wasm; wasm = null; await w?.terminate().catch(() => {}); }
const warm = () => (tesseractMissing || process.platform === "win32" ? wasmWorker() : null);

async function vision(buffer) {
  const gateway = require("../ai/gateway");
  if (!gateway.ready("vision")) return null;
  const { askAI } = require("../lib/ai");
  const type = buffer[0] === 0x89 ? "image/png" : buffer[0] === 0x52 ? "image/webp" : "image/jpeg";
  const r = await askAI({
    task: "vision", temperature: 0, maxTokens: 400, timeoutMs: 40000, images: [`data:${type};base64,${buffer.toString("base64")}`],
    system: `Copy every written word and number in this product picture exactly as printed, one line per line of text, in its own language and script. Do not describe the picture, do not add, translate or correct anything. Return JSON only: {"writing":""}`,
    user: "The picture is attached.",
  }).catch(() => null);
  return r && typeof r.writing === "string" ? r.writing.slice(0, 2000) : null;
}

// -> { text, via: "vision" | "ocr" } or null when nothing could read it (no model and no Tesseract)
async function read(buffer) {
  if (!Buffer.isBuffer(buffer) || !buffer.length) return null;
  const v = await vision(buffer).catch(() => null);
  if (v != null) return { text: v, via: "vision" };
  const t = await ocr(buffer);
  return t == null ? null : { text: t, via: "ocr" };
}
// OCR only (no vision model): the photo matcher reads codes and names with it, and a vision model only adds to that.
// One pass reads most banners. When it finds no model code or no price, it looks again, closer (customer photos are
// often small, 590 px, with the code in white on a thin strip: "Product Code : IH 21" came out as nothing at all):
//   2. the whole picture grey and twice as big, with where each word is;
//   3. each line with "Product / Model / Item code" or "Price" in it, four times as big, read as one line.
// The texts of all passes are kept together; the rules below and lib/productMatch.js take the code and price from them.
const ANCHOR = /^(?:product|prod|model|item|code|sku|price|mrp|দাম|মূল্য)/i;
async function readText(buffer, { deep = true } = {}) {
  if (!Buffer.isBuffer(buffer) || !buffer.length) return null;
  const t = await ocr(buffer);
  if (t == null) return null;
  if (!deep || complete(t)) return { text: t, via: "ocr", passes: 1 };
  const px = require("../lib/pixels").decode(buffer);
  if (!px) return { text: t, via: "ocr", passes: 1 };
  const texts = [t];
  const scale = px.w < 1200 ? 2 : 1;
  const big = require("../lib/pixels").greyCrop(px, {}, scale);
  const second = big ? await ocrPass(big, { psm: "11", words: true }).catch(() => null) : null;
  if (second?.text) texts.push(second.text);
  // the lines around "Product Code" / "Price": first the code, then the price
  const anchors = (second?.words || []).filter((w) => ANCHOR.test(String(w.text || "").trim())).sort((a, b) => (/price|mrp|দাম|মূল্য/i.test(a.text) ? 1 : 0) - (/price|mrp|দাম|মূল্য/i.test(b.text) ? 1 : 0));
  const seenLines = new Set();
  for (const a of anchors.slice(0, 3)) {
    if (complete(texts.join("\n"))) break;
    const b = a.box, h = (b.y1 - b.y0) / scale, y0 = b.y0 / scale - h * 0.6, y1 = b.y1 / scale + h * 0.6;
    const key = Math.round(y0 / Math.max(4, h));
    if (seenLines.has(key)) continue;
    seenLines.add(key);
    // a price is often printed under its label ("PRICE" / "7,286 TK"): that box is taller
    const priceBox = /price|mrp|দাম|মূল্য/i.test(a.text);
    const line = require("../lib/pixels").greyCrop(px, { x0: b.x0 / scale - 4, x1: px.w, y0, y1: priceBox ? y1 + h * 2.2 : y1 }, 4, { sharp: true });
    if (!line) continue;
    const r = await ocrPass(line, { psm: priceBox ? "6" : "7" }).catch(() => null);
    if (r?.text?.trim()) texts.push(r.text.trim());
  }
  return { text: texts.join("\n"), via: "ocr", passes: texts.length };
}
// a model code and a price were read: nothing more to look for
const complete = (text) => { const p = parse(text); return /\d{2,}/.test(p.code) && p.prices.length > 0; };

// OCR mistakes in a model code: "1H 21" / "lH 21" / "|H 21" is "IH 21", "IH 2l" / "IH 2I" is "IH 21", "HS3O" is "HS30".
// The fixed codes are ADDED to the text (the original stays), so a code that was read right is never changed.
function fixCodes(text) {
  const s = String(text || ""), extra = new Set();
  for (const m of s.matchAll(/(?<![\p{L}\p{N}])[1l|]([A-Z]{1,3})[\s-]?(\d[\dlIoO]{1,4})(?![\p{L}\p{N}])/gu)) extra.add(`I${m[1]} ${digits(m[2])}`);
  for (const m of s.matchAll(/(?<![\p{L}\p{N}])([A-Z]{1,4})[\s-]?(\d[\dlIoO]{1,4})(?![\p{L}\p{N}])/gu)) if (/[lIoO]/.test(m[2])) extra.add(`${m[1]} ${digits(m[2])}`);
  for (const m of s.matchAll(/(?:product|item|model)\s*code\s*[:;.\-#]?\s*([A-Za-z1l|]{1,5})\s?-?([\dlIoO]{2,5})\b/gi)) extra.add(`${m[1].replace(/^[1l|]/, "I").toUpperCase()} ${digits(m[2])}`);
  return [...extra].filter((c) => /\d{2,}/.test(c));
}
const digits = (s) => String(s).replace(/[lI]/g, "1").replace(/[oO]/g, "0");
const available = () => !tesseractMissing || !wasmBroken;

/* ---------- from the copied text: name, code, price ---------- */
const BN = "০১২৩৪৫৬৭৮৯";
const latinDigits = (s) => String(s || "").replace(/[০-৯]/g, (d) => String(BN.indexOf(d)));
const num = (s) => {
  const t = latinDigits(s).replace(/(\d)\.(\d{3})(?!\d)/g, "$1$2").replace(/,/g, ""); // "10.000" printed with a dot is ten thousand
  const n = Number(t);
  return Number.isFinite(n) && n >= 10 && n < 10e6 ? n : null;
};
const PRICE_LABEL = /(?:price|mrp|dam|দাম|মূল্য|মাত্র|only)\s*[:;.\-=]?\s*(?:৳|tk\.?|bdt)?\s*([\d০-৯][\d০-৯,.]*)/gi;
const PRICE_UNIT = /([\d০-৯][\d০-৯,.]*)\s*(?:৳|tk\b\.?|taka|টাকা|bdt)/gi;
const CODE = /(?:product|item|model)\s*code\s*[:;.\-#]?\s*([A-Za-z]{1,5}\s?-?\d{1,5}[A-Za-z]?)\b/i;
const NOT_NAME = /^(new arrival|arrival|sale|order( now)?|call|price|product code|mrp|off|offer|only|hotline|free delivery|cash on delivery|limited|stock|www|http|buy now|shop now|discount|new)\b|%|\d{5,}|(\+?88)?01[3-9]\d{2}/i;

// OCR misreads a banner's stock words ("Yew Avrival" for "New Arrival"): a line within two letters of one is not a name
const STOCK_WORDS = ["new arrival", "new arrivals", "arrival", "best seller", "hot sale", "big sale", "flash sale", "mega sale", "order now", "buy now", "shop now", "free delivery", "cash on delivery", "coming soon", "limited offer", "special offer", "stock out", "in stock", "sold out"];
function near(a, b) {
  if (Math.abs(a.length - b.length) > 2) return false;
  let prev = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    const cur = [i];
    for (let j = 1; j <= b.length; j++) cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    prev = cur;
  }
  return prev[b.length] <= 2;
}
const stockWords = (l) => { const t = l.toLowerCase().replace(/[^a-z ]/g, "").replace(/\s+/g, " ").trim(); return t.length >= 5 && STOCK_WORDS.some((w) => near(t, w)); };

function parse(text, { exclude = [] } = {}) {
  const lines = String(text || "").split(/\r?\n/).map((s) => s.replace(/[|_~`"“”‘’^*•»«©®™<>{}[\]]+/g, " ").replace(/\s+/g, " ").trim()).filter(Boolean);
  const joined = lines.join("\n");
  const prices = new Set();
  for (const re of [PRICE_LABEL, PRICE_UNIT]) for (const m of joined.matchAll(re)) { const n = num(m[1]); if (n != null) prices.add(n); }
  // the first whole code ("IH 21"), not a cut one from a weaker pass ("IH 2")
  const codes = [...joined.matchAll(new RegExp(CODE.source, "gi"))].map((m) => m[1].toUpperCase().replace(/\s+/g, " ").trim());
  const code = codes.find((c) => /\d{2,}/.test(c)) || codes[0] || "";
  const skip = exclude.map((x) => String(x || "").toLowerCase()).filter(Boolean);
  const names = lines.filter((l) => {
    const letters = (l.match(/\p{L}/gu) || []).length;
    return l.length >= 4 && l.length <= 50 && letters >= 4 && letters / l.replace(/\s/g, "").length >= 0.6 && !NOT_NAME.test(l) && !stockWords(l) && !CODE.test(l) && !skip.includes(l.toLowerCase());
  });
  // a line that names a known kind of product wins ("Mesh Nebulizer"), otherwise the first readable line
  const name = names.find((l) => productCategory.classify({ name: l }).subCategory) || names[0] || "";
  return { name: name.slice(0, 120), code: code.slice(0, 40), price: prices.size === 1 ? [...prices][0] : null, prices: [...prices] };
}

module.exports = { read, readText, parse, fixCodes, available, warm, stop, _test: { stockWords, wordsOfTsv, complete } };
