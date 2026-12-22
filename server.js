// MarketingFlow AI: web server (dashboard + API). Background jobs run in worker.js.
// Folder map:
//   src/config.js      settings from .env
//   src/models/        MongoDB collections (models/domains/ = the bigger modules)
//   src/lib/           small tools (tenant isolation, money, errors, Facebook API, Bangladesh places, encryption)
//   src/ai/            AI Gateway: models, prompts, cache, credits, validation, paid lock, benchmark
//   src/platform/      permissions, MFA, audit, queue, storage, events, approvals, notifications
//   src/services/      business logic
//   src/routes/        URLs the dashboard calls (/api/…, also as /api/v1/…)
//   public/            the dashboard (HTML, CSS, one JS file per page)
require("./src/lib/log").install("web");
const path = require("path");
const express = require("express");
const config = require("./src/config");
const { connectDB } = require("./src/db");
const { requireLogin, requireAdmin } = require("./src/middleware/auth");
const { startJobs } = require("./src/jobs");
const { systemRoute, runSystem } = require("./src/lib/tenant");
const { enforcePolicy } = require("./src/platform/permissions");
const { auditRequests, requestId } = require("./src/platform/audit");
const { registerWebhooks } = require("./src/services/webhookSetup");
const { seedAll } = require("./src/seed");
const health = require("./src/health");
const meta = require("./src/routes/meta");
const W = require("./src/routes/workspace");
const C = require("./src/routes/commerce");
const K = require("./src/routes/marketing");

const app = express();
app.disable("x-powered-by");
// Behind a tunnel / nginx on a private address: read the real https + IP from it. Anybody else's X-Forwarded-For is not
// believed, so the login and rate limits can't be tricked with made-up addresses.
app.set("trust proxy", config.TRUST_PROXY);
app.set("query parser", (s) => Object.fromEntries(new URLSearchParams(s))); // ?a=… is always text, never an object
// Native runtime (no Caddy): what docker/Caddyfile did. A request through the tunnel carries X-Forwarded-For (ngrok
// always sets it); n8n on this computer calls 127.0.0.1 directly without it.
if (config.INTERNAL_LOCAL_ONLY) app.use("/internal", (req, res, next) => (req.headers["x-forwarded-for"] || req.headers["x-forwarded-host"] ? res.status(404).end() : next()));
if (config.HSTS) app.use((_req, res, next) => { res.setHeader("Strict-Transport-Security", "max-age=31536000"); next(); });
app.use((req, res, next) => { res.setHeader("X-Content-Type-Options", "nosniff"); res.setHeader("Referrer-Policy", "strict-origin-when-cross-origin"); if (!req.path.startsWith("/chat-test")) res.setHeader("X-Frame-Options", "SAMEORIGIN"); next(); });
// rawBody is needed to check webhook signatures
app.use(express.json({ limit: "2mb", verify: (req, _res, buf) => { req.rawBody = buf; } }));
app.use(require("./src/metrics").http);
app.use(requestId); // after the body is read (its callbacks lose the context)
// The versioned address of the API is the same API (FR-API-01)
app.use((req, _res, next) => { if (req.url.startsWith("/api/v1/")) req.url = "/api/" + req.url.slice(8); next(); });

// Public: dashboard files, uploaded media (Meta downloads it), legal pages, webhooks. They find their own shop.
app.get("/api/health", health.live);
app.get("/api/ready", health.ready);
app.get("/metrics", (req, res, next) => require("./src/metrics").route("web")(req, res).catch(next)); // Prometheus, with METRICS_TOKEN
app.get("/api/openapi.json", (_req, res) => res.json(require("./src/openapi").spec(app)));
app.get("/api/docs", (_req, res) => res.type("html").send(require("./src/openapi").html()));
app.get("/admin", (_req, res) => res.redirect("/#admin")); // the Super Admin portal
// The dashboard runs only its own script files (no inline code), talks only to this server, and can't be framed elsewhere
const DASHBOARD_CSP = ["default-src 'self'", "script-src 'self'", "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
  "font-src 'self' data: https://fonts.gstatic.com", "img-src 'self' data: blob: https: http:", "media-src 'self' data: blob: https:",
  "connect-src 'self'", "worker-src 'self'", "manifest-src 'self'", "frame-src 'self' https:", "object-src 'none'", "base-uri 'self'",
  "form-action 'self'", "frame-ancestors 'self'"].join("; ");
app.use((req, res, next) => {
  if (req.path === "/" || req.path === "/index.html") res.setHeader("Content-Security-Policy", DASHBOARD_CSP);
  // shops' websites load the chat and its public pictures (on a free ngrok address with fetch and the skip header)
  if (req.path === "/widget.js" || req.path.startsWith("/photos/") || req.path.startsWith("/uploads/")) {
    res.setHeader("Access-Control-Allow-Origin", "*");
    res.setHeader("Access-Control-Allow-Methods", "GET, OPTIONS");
    res.setHeader("Access-Control-Allow-Headers", "ngrok-skip-browser-warning");
    res.setHeader("Access-Control-Max-Age", "86400");
    if (req.method === "OPTIONS") return res.status(204).end();
  }
  next();
});
// The dashboard's own script and style files are served under /v/<build>/ (a hash of their content): the browser keeps
// them for a year and asks nothing again, and a new build gets new addresses. Before, every page load asked again
// for each of the ~40 module files (max-age=0), one round trip each over the internet. index.html itself is never kept.
const PUBLIC = path.join(__dirname, "public");
const BUILD = (() => {
  const h = require("crypto").createHash("sha1");
  const walk = (d) => { for (const f of require("fs").readdirSync(d, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) { const p = path.join(d, f.name); if (f.isDirectory()) walk(p); else h.update(p.slice(PUBLIC.length)).update(require("fs").readFileSync(p)); } };
  for (const d of ["js", "css"]) walk(path.join(PUBLIC, d));
  return h.digest("hex").slice(0, 10);
})();
const INDEX = require("fs").readFileSync(path.join(PUBLIC, "index.html"), "utf8").replace(/(href|src)="\/(js|css)\//g, `$1="/v/${BUILD}/$2/`);
app.get(["/", "/index.html"], (req, res) => { res.setHeader("Cache-Control", "no-cache"); res.type("html").send(INDEX); });
const staticKept = express.static(PUBLIC, { maxAge: "365d", immutable: true }), staticNow = express.static(PUBLIC);
app.use("/v/:build", (req, res, next) => {
  if (!/^\/(js|css)\//.test(req.path)) return res.status(404).end();
  // an old build's address (a tab opened before a deploy) gets today's file, but not for keeps
  return (req.params.build === BUILD ? staticKept : staticNow)(req, res, next);
});
app.use(staticNow);
app.use("/uploads", (req, res, next) => {
  let p;
  try { p = path.posix.normalize(decodeURIComponent(req.path).replace(/\\/g, "/")); } catch { return res.status(400).end(); }
  if (/^\/*tenants(\/|$)/i.test(p)) return res.status(404).end(); // private files are never served from here, however the address is written
  res.setHeader("Content-Security-Policy", "default-src 'none'; sandbox"); // a file is only a file: nothing in it may run
  next();
});
app.use("/uploads", express.static(config.UPLOADS_DIR, { maxAge: "7d" }));
app.get("/photos/:id", systemRoute, (req, res, next) => require("./src/services/photos").servePhoto(req, res).catch(next)); // product + chat photos (Meta downloads them)
app.use(systemRouteFor(["/privacy", "/terms", "/data-deletion", "/api/meta/data-deletion", "/api/meta/deauthorize"]), require("./src/routes/legal"));
app.use(["/webhooks/meta", "/api/webhooks/meta"], systemRoute, require("./src/routes/webhooks")); // both addresses work in the Meta app
app.use("/internal", systemRoute, require("./src/routes/internal"));
app.use(systemRouteFor(["/pay/", "/webhooks/payments/", "/webhooks/courier/", "/feedback/", "/assets/", "/d/", "/shop/", "/track/"]), require("./src/routes/publicPages"));
app.use("/api/auth", noOperators, auditRequests, systemRoute, require("./src/routes/auth"));
// The chat bubble on shops' own websites (public/widget.js) + a page to try it
app.use("/api/widget", systemRoute, require("./src/routes/widget"));
// DIT-AISA-SRS-001 M23: signed wallet top-up callbacks (provider signature, not a member login)
app.post("/api/aisa/webhooks/payments/:gateway", systemRoute, (req, res) => require("./src/aisa/wallet").paymentCallback(String(req.params.gateway), req.rawBody ? req.rawBody.toString("utf8") : "", req.headers["x-signature"])
  .then((data) => res.json({ ok: true, data, error: null, request_id: req.requestId || null }))
  .catch((e) => res.status(e.status || 500).json({ ok: false, data: null, error: { code: e.code || "ERROR", message: e.status ? e.message : "Something went wrong", retryable: !e.status }, request_id: req.requestId || null })));
app.get("/chat-test/:key", (req, res) => { res.setHeader("Content-Type", "text/html; charset=utf-8"); res.end(`<!doctype html><html lang="bn"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><link rel="icon" href="data:,"><title>Website chat test</title>
<style>body{font-family:system-ui,sans-serif;max-width:640px;margin:60px auto;padding:0 20px;color:#334;line-height:1.6}code{background:#f1f2f6;padding:2px 6px;border-radius:6px}</style></head>
<body><h2>Your website chat</h2><p>This page shows the chat bubble the way your website will. Press the button at the bottom right and write like a customer.</p>
<p class="small">Messages appear in MarketingFlow → Inbox as <b>Website</b>.</p>
<script src="/widget.js" data-shop="${String(req.params.key).replace(/[^a-z0-9]/gi, "")}" async></script></body></html>`); });

// Facebook Login (browser redirects, the session cookie identifies the workspace)
app.get("/api/meta/connect", meta.startConnect);
app.get(["/auth/facebook/callback", "/api/meta/callback"], meta.finishConnect); // FB_REDIRECT_URI names the one in use

// Everything below needs a logged-in user (req.user, req.org), the right permission, and stays in the workspace
app.use("/api", noOperators, requireLogin, auditRequests, enforcePolicy);
app.use("/api", require("./src/routes/overview"));
app.use("/api", require("./src/routes/growth")); // cart recovery, digest, waitlist, bundles, TrxID checks, tracking links
app.use("/api", require("./src/routes/orderAi")); // Order AI on an order: risk, suggested courier, clear / approve; Home alerts
app.get("/api/later/:id", (req, res, next) => require("./src/lib/later").answer(req, res).catch(next));
app.use("/api/me", W.me);
app.use("/api/workspaces", W.workspaces);
app.use("/api/onboarding", W.onboarding);
app.use("/api/team", W.team);
app.use("/api/agency", W.agency);
app.use("/api/billing", W.billing);
app.use("/api/approvals", W.approvalRoutes);
app.use("/api/automation", W.automation);
app.use("/api/audit", W.auditRoutes);
app.use("/api/governance", W.governanceRoutes);
app.use(["/api/commerce/products/import", "/api/products/import"], require("./src/routes/productImport")); // bulk import from any file
app.use("/api/products", require("./src/routes/products"));
app.use("/api/catalogue", C.catalogue);
app.use("/api/regulated", C.regulated);
app.use("/api/inventory", C.inventory);
app.use("/api/orders", require("./src/routes/orders"));
app.use("/api/payments", C.pay);
app.use("/api/fulfilment", C.fulfilment);
app.use("/api/returns", C.ret);
app.use("/api/risk", C.riskRoutes);
app.use("/api/customers", require("./src/routes/customers"));
app.use("/api/crm", C.crmRoutes);
app.use("/api/leads", C.leadRoutes);
app.use("/api/support", C.supportRoutes);
app.use("/api/knowledge", C.kb);
app.use("/api/inbox", require("./src/routes/inbox"));
app.use("/api/comments", require("./src/routes/comments"));
app.use("/api/brand", K.brand);
app.use("/api/marketing", K.marketing);
app.use("/api/creative", K.creativeRoutes);
app.use("/api/content", require("./src/routes/content"));
app.use("/api/media", require("./src/routes/media"));
app.use("/api/ads", K.adsRoutes);
app.use("/api/budget", K.budget);
app.use("/api/experiments", K.exp);
app.use("/api/analytics", K.analytics);
app.use("/api/competitors", K.comp);
app.use("/api/accounts", K.health, meta.router);
app.use("/api/learn", require("./src/routes/learn"));
app.use("/api/admin/aisa", requireAdmin, require("./src/routes/adminAisa")); // DIT-AISA-SRS-001 platform side
app.use("/api/admin", requireAdmin, require("./src/routes/admin"), require("./src/routes/adminBilling"), require("./src/routes/adminPlatform")); // Super Admin only
app.use("/api/settings", require("./src/routes/settings"));
app.use(["/api/push", "/api/notifications/push"], require("./src/routes/push")); // phone / computer alerts
app.use("/api/store", require("./src/routes/store")); // the shop's WooCommerce / Shopify website
app.use("/api/aisa", require("./src/routes/aisa")); // DIT-AISA-SRS-001 workspace API (also /api/v1/aisa)
app.use("/api", (req, res) => res.status(404).json({ error: `Unknown API: ${req.method} ${req.originalUrl}` }));
// Errors nobody caught: never a stack trace for the browser
app.use((err, req, res, _next) => {
  if (err.status && err.status < 500) return res.status(err.status).json({ error: err.message, code: err.code });
  if (err.name === "MulterError" && err.code !== "LIMIT_FILE_SIZE") return res.status(400).json({ error: "This upload is not allowed" });
  if (err.type === "entity.parse.failed" || err.code === "LIMIT_FILE_SIZE") return res.status(400).json({ error: err.code === "LIMIT_FILE_SIZE" ? "The file is too big" : "The request is not valid JSON" });
  console.error(`${req.method} ${req.originalUrl}:`, err);
  res.status(500).json({ error: "Something went wrong on the server", requestId: req.requestId });
});

// Text from outside can never become a database operator ({ "$ne": … }). A null character can't be searched or saved.
function noOperators(req, res, next) {
  const has = (v, depth = 0) => (typeof v === "string" ? v.includes("\0") : !!v && typeof v === "object" && depth < 20 && Object.values(v).some((x) => has(x, depth + 1)));
  if (/%00/.test(req.originalUrl) || has(req.body)) return res.status(400).json({ error: "The text has a character that is not allowed" });
  const bad = (v, depth = 0) => v && typeof v === "object" && depth < 20 && Object.entries(v).some(([k, x]) => k.startsWith("$") || bad(x, depth + 1));
  if (bad(req.body)) return res.status(400).json({ error: "Field names can't start with $" });
  next();
}
function systemRouteFor(starts) {
  return (req, res, next) => (starts.some((s) => req.path === s || req.path.startsWith(s)) ? systemRoute(req, res, next) : next());
}

if (require.main === module) {
  process.on("unhandledRejection", (e) => console.error("unhandled:", e)); // one forgotten promise must not stop the shop
  connectDB()
    .then(async () => {
      await seedAll();
      const server = app.listen(config.PORT, config.LISTEN_HOST, () => {
        console.log(`🚀 Running on http://localhost:${config.PORT}`);
        runSystem(registerWebhooks); // tells Meta where to send messages/comments (no manual dashboard step)
        require("./src/aisa/agents").seedModels().catch((e) => console.warn("aisa models:", e.message)); // self-hosted allowed, paid listed but off
        health.started();
      });
      // longer than proxies and n8n keep a connection: otherwise it is closed just when they use it again (ECONNRESET)
      server.keepAliveTimeout = 75e3;
      server.headersTimeout = 80e3;
      require("./src/aisa/realtime").attach(server); // Socket.IO at /api/v1/socket (tenant rooms, catch-up cursor, revocation)
      require("./src/ai/registry").watch();
      if (config.JOBS_ON) await startJobs();
    })
    .catch((e) => {
      console.error("❌ Could not start:", e.message);
      process.exit(1);
    });
  for (const s of ["SIGTERM", "SIGINT"]) process.on(s, async () => { await require("./src/platform/queue").stop().catch(() => {}); process.exit(0); });
}

module.exports = app;
