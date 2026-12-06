// Headless Chromium for designs (PNG) and reports (PDF). It shapes Bangla text correctly; SVG libraries don't.
// The page has no JavaScript and no network: only the HTML we give it, with pictures as data.
const fs = require("fs");

const PATHS = [process.env.CHROMIUM_PATH, "/usr/bin/chromium", "/usr/bin/chromium-browser", "/usr/bin/google-chrome", "C:/Program Files/Google/Chrome/Application/chrome.exe", "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe"].filter(Boolean);
const executable = () => PATHS.find((p) => fs.existsSync(p)) || null;

let browser = null, idle = null, queue = Promise.resolve();
async function open() {
  clearTimeout(idle);
  // timeout: on a busy computer Chromium needed more than puppeteer's 30 s to start, and designs / PDF reports failed with
  // "Timed out … waiting for the WS endpoint". It may take 90 s; a started browser is kept for the next minute anyway.
  // Tried once more when the start times out: on a computer short of memory the first start pages Chromium in from the
  // disk (a report export failed after 90 s); the second finds it in the cache.
  const launch = () => require("puppeteer-core").launch({ executablePath: executable(), headless: true, timeout: 90000, args: ["--no-sandbox", "--disable-dev-shm-usage", "--disable-gpu", "--disable-extensions", "--font-render-hinting=none"] });
  if (!browser?.connected) browser = await launch().catch((e) => { if (!/Timed out/i.test(e.message)) throw e; console.warn("browser: start timed out, trying once more"); return launch(); });
  idle = setTimeout(() => { browser?.close().catch(() => {}); browser = null; }, 60000); // memory goes back when nobody draws
  idle.unref?.();
  return browser;
}

// One at a time, so many designs at once can't use up the memory
function withPage(fn) {
  const run = queue.catch(() => {}).then(async () => {
    const page = await (await open()).newPage();
    try {
      await page.setJavaScriptEnabled(false);
      await page.setRequestInterception(true);
      page.on("request", (r) => (/^(data:|about:)/.test(r.url()) ? r.continue() : r.abort()));
      return await fn(page);
    } finally { await page.close().catch(() => {}); }
  });
  queue = run;
  return run;
}

const FONTS = `"Noto Sans Bengali","Noto Sans",system-ui,sans-serif`;
const png = (svg, width, height, type = "png") => withPage(async (page) => {
  await page.setViewport({ width, height, deviceScaleFactor: 1 });
  await page.setContent(`<!doctype html><meta charset="utf-8"><style>*{margin:0;padding:0}svg{display:block}text{font-family:${FONTS}}</style>${svg}`, { waitUntil: "load", timeout: 30000 });
  return Buffer.from(await page.screenshot({ type, ...(type === "png" ? {} : { quality: 90 }), clip: { x: 0, y: 0, width, height } }));
});
const pdf = (html) => withPage(async (page) => {
  await page.setContent(html, { waitUntil: "load", timeout: 30000 });
  return Buffer.from(await page.pdf({ format: "A4", printBackground: true, margin: { top: "16mm", bottom: "16mm", left: "14mm", right: "14mm" } }));
});

module.exports = { ready: () => !!executable(), png, pdf, FONTS, close: async () => { await browser?.close().catch(() => {}); } };
