// Reading public web pages (used by services/learn.js to read a shop's website).
//   fetchPage(url)  -> { url, html }   safe: only public http(s) addresses, 1.5 MB max, 12 s max
//   textOf(html)    -> readable text without tags, scripts and styles
//   linksOf(html, pageUrl) -> absolute links on the same website
//   titleOf(html)   -> the page title
const dns = require("dns").promises;
const net = require("net");
const { fail } = require("./errors");

const MAX_BYTES = 1.5e6;

// Never let a user make our server read its own network (localhost, 10.x, 192.168.x, cloud metadata...)
// Addresses are compared as numbers, so other spellings (::ffff:7f00:1 = 127.0.0.1) don't get through.
const blocked = new net.BlockList();
for (const [a, n] of [["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8], ["169.254.0.0", 16], ["172.16.0.0", 12], ["192.0.0.0", 24], ["192.168.0.0", 16], ["198.18.0.0", 15], ["224.0.0.0", 3]]) blocked.addSubnet(a, n, "ipv4");
for (const [a, n] of [["::", 96], ["64:ff9b::", 96], ["2002::", 16], ["fc00::", 7], ["fe80::", 9], ["ff00::", 8]]) blocked.addSubnet(a, n, "ipv6");
function isPrivate(ip) {
  if (net.isIPv4(ip)) return blocked.check(ip, "ipv4");
  if (!net.isIPv6(ip)) return true;
  const hex = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/i.exec(ip), dotted = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(ip);
  if (hex) { const [h, l] = [parseInt(hex[1], 16), parseInt(hex[2], 16)]; return isPrivate([h >> 8, h & 255, l >> 8, l & 255].join(".")); }
  return dotted ? isPrivate(dotted[1]) : blocked.check(ip, "ipv6");
}

async function checkAddress(url, { anyPort = false } = {}) {
  const u = new URL(url);
  if (!["http:", "https:"].includes(u.protocol)) throw fail(400, "Only http and https websites can be read");
  if (process.env.ALLOW_LOCAL_WEBSITES === "1") return; // automated tests only
  if (!anyPort && u.port && !["80", "443"].includes(u.port)) throw fail(400, "This website address is not allowed");
  const host = u.hostname.replace(/^\[|\]$/g, "");
  const ips = net.isIP(host) ? [host] : (await dns.lookup(host, { all: true }).catch(() => [])).map((x) => x.address);
  if (!ips.length) throw fail(400, `Website not found: ${u.hostname}`);
  if (ips.some(isPrivate)) throw fail(400, "This website address is not allowed");
}

async function fetchPage(url) {
  let current = url;
  for (let hop = 0; hop < 5; hop++) { // follow redirects by hand so every hop is checked
    await checkAddress(current);
    const res = await fetch(current, {
      redirect: "manual",
      signal: AbortSignal.timeout(12000),
      headers: { "User-Agent": "Mozilla/5.0 (compatible; MarketingFlowBot/1.0)", Accept: "text/html,application/xhtml+xml,application/json;q=0.9,*/*;q=0.5", "Accept-Language": "bn,en;q=0.8" },
    }).catch((e) => { throw fail(502, e.name === "TimeoutError" ? "The website took too long to answer" : "Could not open the website"); });

    if (res.status >= 300 && res.status < 400 && res.headers.get("location")) { current = new URL(res.headers.get("location"), current).href; continue; }
    if (!res.ok) throw fail(502, `The website answered with error ${res.status}`);
    if (!/html|json|text/i.test(res.headers.get("content-type") || "text/html")) throw fail(415, "Not a web page");

    // read at most MAX_BYTES
    const chunks = []; let size = 0;
    for await (const chunk of res.body) { chunks.push(chunk); size += chunk.length; if (size > MAX_BYTES) break; }
    return { url: current, html: Buffer.concat(chunks).toString("utf8") };
  }
  throw fail(502, "Too many redirects");
}

const ENTITIES = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ", "#39": "'", "#x27": "'", "#8217": "’", "#2547": "৳" };
const decode = (s) => String(s || "").replace(/&(#x?[0-9a-f]+|\w+);/gi, (m, code) => {
  if (ENTITIES[code.toLowerCase()]) return ENTITIES[code.toLowerCase()];
  if (code[0] === "#") { const n = code[1].toLowerCase() === "x" ? parseInt(code.slice(2), 16) : parseInt(code.slice(1), 10); return n > 0 && n < 0x10ffff ? String.fromCodePoint(n) : " "; }
  return m;
});

function textOf(html) {
  return decode(
    String(html || "")
      .replace(/<(head|script|style|noscript|svg|template|iframe)\b[\s\S]*?<\/\1>/gi, " ")
      .replace(/<!--[\s\S]*?-->/g, " ")
      .replace(/<\/(p|div|li|ul|h[1-6]|tr|section|article|nav|header|footer)\s*>|<br\s*\/?>/gi, "\n")
      .replace(/<[^>]+>/g, " ")
  ).replace(/[ \t\r]+/g, " ").replace(/\n\s*\n+/g, "\n").replace(/^ +| +$/gm, "").trim();
}

const sameSite = (a, b) => a.hostname.replace(/^www\./, "") === b.hostname.replace(/^www\./, "");

function linksOf(html, pageUrl) {
  const base = new URL(pageUrl), found = new Map();
  for (const m of String(html || "").matchAll(/<a\b[^>]*?href\s*=\s*["']([^"'#]+)["'][^>]*>([\s\S]*?)<\/a>/gi)) {
    try {
      const u = new URL(decode(m[1]), base);
      if (!sameSite(u, base) || !/^https?:$/.test(u.protocol)) continue;
      if (/\.(jpe?g|png|gif|webp|svg|pdf|zip|css|js|mp4)$/i.test(u.pathname)) continue;
      u.hash = "";
      if (!found.has(u.href)) found.set(u.href, textOf(m[2]).slice(0, 80));
    } catch { /* not a link */ }
  }
  return [...found].map(([url, label]) => ({ url, label }));
}

const metaTag = (html, name) => {
  const m = html.match(new RegExp(`<meta[^>]+(?:property|name)\\s*=\\s*["']${name}["'][^>]*>`, "i"));
  return m ? decode((m[0].match(/content\s*=\s*["']([^"']*)["']/i) || [])[1] || "") : "";
};

// Finds a schema.org Product inside <script type="application/ld+json"> (many shop platforms add it)
function jsonLdProduct(html) {
  for (const m of html.matchAll(/<script[^>]+application\/ld\+json[^>]*>([\s\S]*?)<\/script>/gi)) {
    try {
      const list = [].concat(JSON.parse(m[1].trim())).flatMap((x) => (x && x["@graph"]) || x);
      const p = list.find((x) => x && [].concat(x["@type"]).includes("Product"));
      if (!p) continue;
      const offer = [].concat(p.offers || [])[0] || {};
      return { name: decode(p.name), description: textOf(p.description || "").slice(0, 600), image: [].concat(p.image || [])[0] || "", price: Number(offer.price ?? offer.lowPrice) || null, category: decode(p.category || "") };
    } catch { /* broken JSON: ignore */ }
  }
  return null;
}

function metaOf(html) {
  const h = String(html || "");
  return {
    title: metaTag(h, "og:title") || decode((h.match(/<title[^>]*>([\s\S]*?)<\/title>/i) || [])[1] || "").trim(),
    description: metaTag(h, "og:description") || metaTag(h, "description"),
    image: metaTag(h, "og:image"),
    price: Number(metaTag(h, "product:price:amount") || metaTag(h, "og:price:amount")) || null,
    product: jsonLdProduct(h),
  };
}

// fetch() to an address a shop typed (its own website): never into our own network, redirects are checked too
async function safeFetch(url, options = {}) {
  let current = String(url);
  await require("./outbound").take("store");
  for (let hop = 0; hop < 4; hop++) {
    await checkAddress(current, { anyPort: true });
    const res = await fetch(current, { ...options, redirect: "manual" });
    if (!(res.status >= 300 && res.status < 400 && res.headers.get("location"))) return res;
    const next = new URL(res.headers.get("location"), current), host = (u) => new URL(u).host.replace(/^www\./, "");
    // the shop's key never goes to another website, and an order is never sent on
    if ((options.method || "GET") !== "GET" || host(next.href) !== host(current)) throw fail(502, `The address sends on to ${next.host}. Write the final address.`);
    current = next.href;
  }
  throw fail(502, "Too many redirects");
}

// A product picture from a public address (Meta's CDN): every redirect hop is checked like a website, at most 1.5 MB,
// only JPG / PNG / WebP. Returns a Buffer or null (a picture never stops what asked for it).
async function fetchImage(url, maxBytes = 1.5e6) {
  try {
    let current = String(url || "");
    if (!/^https:\/\//i.test(current)) return null;
    for (let hop = 0; hop < 4; hop++) {
      await checkAddress(current);
      const res = await fetch(current, { redirect: "manual", signal: AbortSignal.timeout(12000), headers: { "User-Agent": "Mozilla/5.0 (compatible; MarketingFlowBot/1.0)", Accept: "image/jpeg,image/png,image/webp" } });
      if (res.status >= 300 && res.status < 400 && res.headers.get("location")) { current = new URL(res.headers.get("location"), current).href; if (!/^https:\/\//i.test(current)) return null; continue; }
      if (!res.ok || !/^image\/(jpeg|png|webp)/i.test(res.headers.get("content-type") || "")) return null;
      if (Number(res.headers.get("content-length") || 0) > maxBytes) return null;
      const chunks = []; let size = 0;
      for await (const chunk of res.body) { size += chunk.length; if (size > maxBytes) return null; chunks.push(chunk); }
      return Buffer.concat(chunks);
    }
  } catch { /* blocked address, timeout, bad answer */ }
  return null;
}

module.exports = { safeFetch, isPrivate, checkAddress, fetchImage, fetchPage, textOf, linksOf, metaOf };
