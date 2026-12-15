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

// Tesseract reads the picture from stdin; --psm 11 finds scattered text (banners), not a page of lines
function tesseract(buffer) {
  if (tesseractMissing) return Promise.resolve(null);
  return new Promise((resolve) => {
    let out = "", done = false;
    const finish = (v) => { if (!done) { done = true; clearTimeout(timer); resolve(v); } };
    const p = spawn("tesseract", ["stdin", "stdout", "-l", "eng+ben", "--psm", "11"], { stdio: ["pipe", "pipe", "ignore"] });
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
async function tesseractWasm(buffer) {
  const w = await wasmWorker();
  if (!w) return null;
  const r = await Promise.race([w.recognize(buffer), new Promise((resolve) => setTimeout(() => resolve(null), TIMEOUT_MS).unref?.())]).catch(() => null);
  return r?.data?.text ?? null;
}
// the program first (faster), the WebAssembly engine where the program is not installed
const ocr = async (buffer) => (tesseractMissing ? null : await tesseract(buffer)) ?? tesseractWasm(buffer);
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
// OCR only (no vision model): the photo matcher reads codes and names with it, and a vision model only adds to that
async function readText(buffer) {
  if (!Buffer.isBuffer(buffer) || !buffer.length) return null;
  const t = await ocr(buffer);
  return t == null ? null : { text: t, via: "ocr" };
}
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
  const code = (CODE.exec(joined)?.[1] || "").toUpperCase().replace(/\s+/g, " ").trim();
  const skip = exclude.map((x) => String(x || "").toLowerCase()).filter(Boolean);
  const names = lines.filter((l) => {
    const letters = (l.match(/\p{L}/gu) || []).length;
    return l.length >= 4 && l.length <= 50 && letters >= 4 && letters / l.replace(/\s/g, "").length >= 0.6 && !NOT_NAME.test(l) && !stockWords(l) && !CODE.test(l) && !skip.includes(l.toLowerCase());
  });
  // a line that names a known kind of product wins ("Mesh Nebulizer"), otherwise the first readable line
  const name = names.find((l) => productCategory.classify({ name: l }).subCategory) || names[0] || "";
  return { name: name.slice(0, 120), code: code.slice(0, 40), price: prices.size === 1 ? [...prices][0] : null, prices: [...prices] };
}

module.exports = { read, readText, parse, available, warm, stop, _test: { stockWords } };
