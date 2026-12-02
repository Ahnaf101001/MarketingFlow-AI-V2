// OpenAPI description of the API (FR-API-01), read from the real routes, so it can't be out of date.
const { permissionFor } = require("./platform/permissions");

function routes(stack, base = "", out = []) {
  for (const layer of stack) {
    if (layer.route) { for (const m of Object.keys(layer.route.methods)) if (m !== "_all") for (const p of [].concat(layer.route.path)) out.push([m.toUpperCase(), (base + p).replace(/\/+$/, "") || "/"]); } else if (layer.handle?.stack) {
      const m = layer.regexp?.source.match(/^\^((?:\\\/[\w-]+)*)/);
      routes(layer.handle.stack, base + (m ? m[1].replace(/\\\//g, "/") : ""), out);
    }
  }
  return out;
}
function list(app) {
  const seen = new Set();
  return routes(app._router.stack).filter(([m, p]) => p.startsWith("/api") && !seen.has(m + p) && seen.add(m + p)).sort((a, b) => a[1].localeCompare(b[1]));
}

const PUBLIC = /^\/api\/(auth|widget|health|ready|openapi|docs|meta)/;
function spec(app) {
  const paths = {};
  for (const [method, path] of list(app)) {
    const key = path.replace(/^\/api/, "/api/v1").replace(/:(\w+)/g, "{$1}");
    const need = PUBLIC.test(path) ? null : permissionFor(method, path.replace(/^\/api/, "").replace(/:\w+/g, "x"));
    (paths[key] ||= {})[method.toLowerCase()] = {
      tags: [path.split("/")[2]], summary: `${method} ${path}`, ...(PUBLIC.test(path) ? { security: [] } : { description: path.startsWith("/api/admin") ? "Super Admin" : `Permission: ${need || "owner"}` }),
      parameters: [...path.matchAll(/:(\w+)/g)].map((m) => ({ name: m[1], in: "path", required: true, schema: { type: "string" } })),
      ...(["POST", "PUT"].includes(method) ? { requestBody: { content: { "application/json": { schema: { type: "object" } } } } } : {}),
      responses: { 200: { description: "OK" }, 400: { description: "Wrong input: { error, code }" }, 401: { description: "Log in first" }, 403: { description: "No permission, or another workspace" }, 404: { description: "Not found" }, 409: { description: "Not possible in this state" }, 429: { description: "Too many requests" } },
    };
  }
  return { openapi: "3.0.3", info: { title: "MarketingFlow AI API", version: "1.0.0", description: "Every call works only on the workspace of the logged-in person. Errors: { error, code }." }, servers: [{ url: "/" }], components: { securitySchemes: { session: { type: "apiKey", in: "cookie", name: "mf_session" } } }, security: [{ session: [] }], paths };
}
const html = () => `<!doctype html><meta charset="utf-8"><title>MarketingFlow API</title><style>body{font-family:system-ui;max-width:1000px;margin:30px auto;padding:0 20px}h2{margin:28px 0 6px;text-transform:capitalize}code{font-size:13px}.m{display:inline-block;width:62px;font-weight:700;color:#4f46e5}.d{color:#667085;font-size:12px}</style><h1>MarketingFlow AI API</h1><p><a href="/api/openapi.json">openapi.json</a></p><div id="x"></div><script>fetch("/api/openapi.json").then(r=>r.json()).then(s=>{const g={};for(const[p,ms]of Object.entries(s.paths))for(const[m,o]of Object.entries(ms))(g[o.tags[0]]??=[]).push([m,p,o.description||"public"]);const x=document.getElementById("x");for(const[t,l]of Object.entries(g)){const h=document.createElement("h2");h.textContent=t;x.append(h);for(const[m,p,d]of l){const e=document.createElement("div");const a=document.createElement("span");a.className="m";a.textContent=m.toUpperCase();const c=document.createElement("code");c.textContent=p;const n=document.createElement("span");n.className="d";n.textContent="  "+d;e.append(a,c,n);x.append(e)}}})</script>`;

module.exports = { spec, list, html };
