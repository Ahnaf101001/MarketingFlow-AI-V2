// Meta Graph API client: GET params go in the URL, POST bodies are sent as JSON.
const { META } = require("../config");
const { currentOrg } = require("./tenant");
const { fail } = require("./errors");
const outbound = require("./outbound");

const GRAPH = `${process.env.FB_GRAPH_URL || "https://graph.facebook.com"}/${META.GRAPH_VERSION}`; // FB_GRAPH_URL is only for automated tests
const GRAPH_VIDEO = `https://graph-video.facebook.com/${META.GRAPH_VERSION}`;

// Accounts of the demo shop (scripts/seed-demo.js) look connected, but nothing is ever sent to Meta for them
const isDemo = (idOrToken) => /^demo-/.test(String(idOrToken || ""));
const refuseDemo = (token) => { if (isDemo(token)) throw fail(400, "This is a demo account: nothing is sent to Meta"); };

async function graph(path, { token, params = {}, method = "GET", body, base = GRAPH } = {}) {
  refuseDemo(token);
  await outbound.take("meta");
  const url = new URL(path.startsWith("http") ? path : base + path);
  for (const [k, v] of Object.entries({ ...params, access_token: token })) {
    if (v != null) url.searchParams.set(k, typeof v === "object" ? JSON.stringify(v) : String(v));
  }
  const options = { method, signal: AbortSignal.timeout(60000) }; // give up after 60s instead of hanging
  if (body && method !== "GET") {
    options.headers = { "Content-Type": "application/json" };
    options.body = JSON.stringify(body);
  }
  const res = await fetch(url, options).catch((e) => { throw fail(502, e.name === "TimeoutError" ? "Facebook took too long to answer" : "Could not reach Facebook"); });
  outbound.watchMeta(res.headers);
  const json = await res.json().catch(() => ({}));
  if (!res.ok || json.error) {
    if ([4, 17, 32, 613, 80000, 80001, 80002, 80003, 80004, 80006, 80014].includes(json.error?.code)) await outbound.pause("meta", currentOrg(), 60); // Meta: too many calls
    const e = json.error || {};
    throw Object.assign(fail(502, e.error_user_msg || e.message || `Facebook API error ${res.status}`), { refused: res.status < 500 && ![4, 17, 32, 613].includes(e.code) }); // refused = Meta answered "no" (a wrong token or id)
  }
  return json;
}

// Follows "paging.next" links and returns all rows (up to max)
async function graphAll(path, options = {}, max = 500) {
  let page = await graph(path, options);
  const rows = [...(page.data || [])];
  while (page.paging?.next && rows.length < max) {
    page = await graph(page.paging.next);
    rows.push(...(page.data || []));
  }
  return rows;
}

module.exports = { graph, graphAll, isDemo, refuseDemo, GRAPH, GRAPH_VIDEO };
