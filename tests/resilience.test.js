// Acceptance criteria 21, 23, 24 and 25 (SRS 19.2) against the running Docker stack:   npm run test:resilience
// It stops the AI server (mf2-ollama) for a moment and starts it again. It makes its own workspaces.
const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { execFileSync } = require("child_process");
const { cleanup, openGate } = require("./cleanup");
const fs = require("fs");
const path = require("path");
const BASE = process.env.BASE_URL || "http://localhost:3100";
const OLLAMA = process.env.OLLAMA_CONTAINER || "mf2-ollama";
const env = Object.fromEntries(fs.readFileSync(path.join(__dirname, "..", ".env"), "utf8").split(/\r?\n/).filter((l) => /^\w+=/.test(l)).map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1)]));
const run = Date.now().toString(36);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const docker = (...a) => execFileSync("docker", a, { stdio: "pipe" }).toString();

function client() {
  let cookie = "";
  const call = async (method, url, body) => {
    const r = await fetch(BASE + url, { method, headers: { "Content-Type": "application/json", ...(cookie ? { Cookie: cookie } : {}) }, body: body ? JSON.stringify(body) : undefined });
    if (r.headers.get("set-cookie")) cookie = r.headers.get("set-cookie").split(";")[0];
    return { status: r.status, json: await r.json().catch(() => null) };
  };
  const ok = async (...a) => { const r = await call(...a); assert.ok(r.status < 300, `${a[0]} ${a[1]} -> ${r.status} ${JSON.stringify(r.json)}`); return r.json; };
  return { call, get: (u) => ok("GET", u), post: (u, b = {}) => ok("POST", u, b), put: (u, b = {}) => ok("PUT", u, b) };
}
const A = client(), B = client(), admin = client();
const ask = (topic) => ({ kind: "caption", platform: "Facebook", language: "en", topic });
const credits = async (c) => (await c.get("/api/billing")).available;

before(async () => {
  for (const [c, n] of [[A, "Alpha"], [B, "Beta"]]) await c.post("/api/auth/signup", { name: n, email: `${n.toLowerCase()}.r${run}@example.com`, password: "Passw0rd!x", business: `${n} Resilience ${run}` });
  await admin.post("/api/auth/login", { email: env.SUPER_ADMIN_EMAILS.split(",")[0], password: env.SEED_ADMIN_PASSWORD });
});
// AC 23 and AC 21 need a model for texts. The benchmark gate of this computer stays as it is: it is opened for the test only.
let closeGate = () => {};
before(() => { closeGate = openGate("content\\."); });
after(() => { closeGate(); docker("start", OLLAMA); cleanup(run); });

test("AC 23: the cache of one shop never answers another shop", async () => {
  const q = ask(`Free gift wrapping ${run}`);
  const one = await A.post("/api/marketing/generate", q);
  assert.ok(!one.degraded, "the model answered");
  assert.ok((await A.post("/api/marketing/generate", q)).cached);
  assert.ok(!(await B.post("/api/marketing/generate", q)).cached);
});

test("AC 21: the model is changed by configuration only", async () => {
  const ai = await admin.get("/api/admin/ai");
  const route = ai.routes.find((r) => r.task === "content.caption");
  const now = (await A.post("/api/marketing/generate", ask(`Opening day ${run}`))).model;
  const other = ai.models.find((m) => m.enabled && m.capabilities.includes("generate") && m.name !== now);
  assert.ok(other, "a second model is registered");
  await admin.put("/api/admin/ai/routes/content.caption", { modelIds: [other._id] });
  try {
    let r;
    // a small model's answer may break a rule (then the next model answers, as it should): it gets three topics
    for (const topic of ["Closing day", "New shop hours", "Thank you, customers"]) { r = await A.post("/api/marketing/generate", ask(`${topic} ${run}`)); if (r.model === other.name) break; }
    console.log(`    ${now} -> ${r.model}`);
    assert.equal(r.model, other.name);
  } finally { await admin.put("/api/admin/ai/routes/content.caption", { modelIds: route?.modelIds || [] }); }
});

test("AC 24 + 25: the AI server is down: no credits are taken, the shop works", async () => {
  const was = await credits(A);
  docker("stop", "-t", "2", OLLAMA);
  await sleep(3000);
  const r = await A.call("POST", "/api/marketing/generate", ask(`While the model is down ${run}`));
  console.log(`    without a model: ${r.status} ${r.json.degraded ? "template text" : r.json.error || ""}`);
  assert.ok(r.json.degraded || (r.status >= 400 && r.status < 600), "a template or a clear error");
  assert.equal(await credits(A), was, "nothing is charged");
  for (const u of ["/api/ready", "/api/orders", "/api/products", "/api/analytics/overview", "/api/payments"]) { const x = await A.call("GET", u); assert.ok(x.status < 300 || x.status === 404, `${u} ${x.status}`); }
  const p = await A.post("/api/products", { name: "Clay cup", price: 250, stock: 5 });
  assert.ok(p._id, "the catalogue works");
  docker("start", OLLAMA);
  let up = false;
  for (let i = 0; i < 40 && !up; i++) { await sleep(3000); const x = await A.call("POST", "/api/marketing/generate", ask(`Back again ${run} ${i}`)); up = x.status < 300 && !x.json.degraded; }
  assert.ok(up, "the model is used again by itself");
});
