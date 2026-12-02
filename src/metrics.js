// Numbers for Prometheus (SRS AI-INF-03): GET /metrics on the web server and on the worker.
// Only with METRICS_TOKEN (Authorization: Bearer …); without the setting the address does not exist.
const crypto = require("crypto");
const mongoose = require("mongoose");
const queue = require("./platform/queue");
const outbound = require("./lib/outbound");

const counters = new Map(); // name -> Map(labels -> number)
const HELP = { http_requests_total: "Requests by method, route group and status", ai_requests_total: "Answers of the AI Gateway by task, model, cache and result", ai_tokens_total: "Tokens by model and direction", ai_cost_bdt_total: "Estimated cost of self-hosted requests" };
const labels = (l) => Object.entries(l).map(([k, v]) => `${k}="${String(v).replace(/[\\"\n]/g, "_").slice(0, 80)}"`).join(",");
function inc(name, l = {}, by = 1) { const m = counters.get(name) || new Map(); counters.set(name, m); const k = labels(l); m.set(k, (m.get(k) || 0) + by); }
const BUCKETS = [0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, 30, 60];
const histograms = new Map();
function observe(name, l, seconds) {
  const m = histograms.get(name) || new Map(); histograms.set(name, m);
  const k = labels(l), h = m.get(k) || { counts: BUCKETS.map(() => 0), sum: 0, n: 0 };
  BUCKETS.forEach((b, i) => { if (seconds <= b) h.counts[i]++; });
  h.sum += seconds; h.n++; m.set(k, h);
}

// Express, first: time and result of every request. The group is the first part of the path, so ids make no new rows.
function http(req, res, next) {
  const started = process.hrtime.bigint();
  res.on("finish", () => {
    const p = req.originalUrl.split("?")[0].replace(/^\/api\/v1\//, "/api/").split("/").slice(1, 3);
    const group = p[0] === "api" ? `/api/${res.statusCode !== 404 && /^[a-z-]+$/.test(p[1] || "") ? p[1] : ""}` : /^(webhooks|internal|photos|uploads|assets|pay|feedback)$/.test(p[0]) ? `/${p[0]}` : "static";
    inc("http_requests_total", { method: req.method, group, status: res.statusCode });
    observe("http_request_seconds", { group }, Number(process.hrtime.bigint() - started) / 1e9);
  });
  next();
}
// One answer of the AI Gateway (src/ai/gateway.js)
function ai(row) {
  inc("ai_requests_total", { task: row.task, model: row.model || row.costType || "none", cache: row.cache || "off", ok: row.success ? 1 : 0 });
  if (row.inputTokens) inc("ai_tokens_total", { model: row.model || "", dir: "in" }, row.inputTokens);
  if (row.outputTokens) inc("ai_tokens_total", { model: row.model || "", dir: "out" }, row.outputTokens);
  if (row.estimatedCost) inc("ai_cost_bdt_total", {}, row.estimatedCost);
  if (row.ms) observe("ai_request_seconds", { task: row.task, model: row.model || "" }, row.ms / 1000);
  if (row.firstTokenMs) observe("ai_first_token_seconds", { model: row.model || "" }, row.firstTokenMs / 1000);
}

async function text(service) {
  const out = [], registry = require("./ai/registry"), gateway = require("./ai/gateway");
  const rows = (name, list, type = "gauge") => { out.push(`# TYPE mf_${name} ${type}`); for (const [l, v] of list) out.push(`mf_${name}${l ? `{${l}}` : ""} ${v}`); };
  for (const [name, m] of counters) { if (HELP[name]) out.push(`# HELP mf_${name} ${HELP[name]}`); rows(name, [...m], "counter"); }
  for (const [name, m] of histograms) {
    out.push(`# TYPE mf_${name} histogram`);
    for (const [l, h] of m) { const pre = l ? `${l},` : "", own = l ? `{${l}}` : ""; BUCKETS.forEach((b, i) => out.push(`mf_${name}_bucket{${pre}le="${b}"} ${h.counts[i]}`)); out.push(`mf_${name}_bucket{${pre}le="+Inf"} ${h.n}`, `mf_${name}_sum${own} ${h.sum}`, `mf_${name}_count${own} ${h.n}`); }
  }
  rows("outbound_calls_total", Object.entries(outbound.counts).flatMap(([provider, c]) => Object.entries(c).map(([result, n]) => [labels({ provider, result }), n])), "counter");
  rows("up", [[labels({ service }), 1]]);
  rows("database_up", [["", mongoose.connection.readyState === 1 ? 1 : 0]]);
  rows("redis_up", [["", !queue.redis || queue.redis.status === "ready" ? 1 : 0]]);
  const jobs = await queue.health().catch(() => ({}));
  rows("queue_jobs", Object.entries(jobs).flatMap(([q, c]) => Object.entries(c || {}).map(([s, n]) => [labels({ queue: q, state: s }), n])));
  const reg = registry.snapshot();
  rows("ai_provider_up", Object.entries(reg.providers).map(([provider, p]) => [labels({ provider, kind: p.kind }), p.ok ? 1 : 0]));
  rows("ai_models_ready", [["", reg.models.length]]);
  rows("ai_model_active", gateway.load().map((x) => [labels({ model: x.model }), x.active]));
  rows("ai_model_waiting", gateway.load().map((x) => [labels({ model: x.model }), x.waiting]));
  const mem = process.memoryUsage();
  rows("process_memory_bytes", [[labels({ kind: "rss" }), mem.rss], [labels({ kind: "heap" }), mem.heapUsed]]);
  rows("process_uptime_seconds", [["", Math.round(process.uptime())]]);
  return out.join("\n") + "\n";
}

function allowed(header, token = process.env.METRICS_TOKEN || "") {
  const a = Buffer.from(String(header || "").replace(/^Bearer\s+/i, "")), b = Buffer.from(token);
  return token.length >= 16 && a.length === b.length && crypto.timingSafeEqual(a, b);
}
const route = (service) => async (req, res) => {
  if (!process.env.METRICS_TOKEN) { res.statusCode = 404; return res.end("Not found"); }
  if (!allowed(req.headers.authorization)) { res.statusCode = 401; return res.end("Unauthorized"); }
  res.setHeader("Content-Type", "text/plain; version=0.0.4");
  res.end(await text(service));
};

module.exports = { inc, observe, http, ai, text, route, allowed };
