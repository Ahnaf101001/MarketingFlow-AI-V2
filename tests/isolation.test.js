// FR-TEN-03: every write address of the API, and every address that reads one record, called by shop B with the real ids of shop A.   npm run test:isolation
// Shop A gets one record in every collection (copies of the demo shop, when it is there). Afterwards every record of A has to be
// exactly as before, and no answer may contain anything of A. Needs SANDBOX_MODE=on, ALLOW_SIGNUP=on.
const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { execFileSync } = require("child_process");
const { BASE, shop } = require("./workflowFixtures");
const { cleanup } = require("./cleanup");
const MONGO = process.env.MONGO_CONTAINER || "mf2-mongo";
const mongo = (js) => execFileSync("docker", ["exec", "-i", MONGO, "mongosh", "--quiet", "marketingflow_v2", "--eval", js], { maxBuffer: 256e6 }).toString().trim();
const A = shop("IsoA"), B = shop("IsoB"), MARK = `MARK${A.run}`;
let ids = {}, all = [];

before(async () => {
  await A.start();
  await new Promise((r) => setTimeout(r, 20));
  B.run = `${B.run}b`; // its own address and name
  await B.start();
  const made = await A.payload();
  mongo(`db.organizations.updateMany({_id:{$in:["${A.org}","${B.org}"]}},{$set:{plan:"agency","ai.enabled":false}})`);
  ids = JSON.parse(mongo(`
    const demo = (db.users.findOne({ email: "owner@demo.marketingflow.local" }) || {}).organizationId, out = {};
    for (const c of db.getCollectionNames().sort()) {
      if (/^(sessions|auditlogs|users|memberships|organizations|mfafactors|subscriptions|creditledgers|creditreservations|workflowruns|outboundmessages|pushsubscriptions|clientworkspaces|system\\.)/.test(c)) continue;
      const own = db[c].findOne({ organizationId: "${A.org}" });
      if (own) { out[c] = String(own._id); continue; }
      const d = demo && db[c].findOne({ organizationId: demo });
      if (!d) continue;
      d._id = "${A.run}".padStart(8, "0") + Math.random().toString(16).slice(2).padEnd(16, "0").slice(0, 16); d.organizationId = "${A.org}";
      for (const k of ["name", "title", "text", "message", "customerName", "note"]) if (typeof d[k] === "string") d[k] = "${MARK} " + c;
      for (const k of Object.keys(d)) if (k !== "_id" && /^(accountId|orderNo|slug|code|key|shareToken|token|metaId|phoneNumberId|pageId|idemKey|hash)$/.test(k) && typeof d[k] === "string") d[k] = d[k] + "-${A.run}";
      try { db[c].insertOne(d); out[c] = String(d._id); } catch (e) { /* unique: the demo record stays alone */ }
    }
    print(JSON.stringify(out));`));
  all = [...new Set([...Object.values(ids), made.orderId, made.productId, made.customerId, made.paymentId].filter((x) => typeof x === "string"))];
  mongo(`db.organizations.updateOne({_id:"${A.org}"},{$set:{status:"suspended"}})`); // nothing of its own runs meanwhile
});
after(() => { cleanup(A.run); cleanup(B.run); });

// everything of A, without what a clock writes
const picture = () => JSON.parse(mongo(`
  const out = {};
  for (const c of db.getCollectionNames().sort()) { if (/^(sessions|auditlogs|notifications|workflowruns|platformalerts|organizations|aiusagerecords|system\\.)/.test(c)) continue; for (const d of db[c].find({ organizationId: "${A.org}" }).sort({ _id: 1 }).toArray()) out[c + "/" + d._id] = EJSON.stringify(d); }
  print(JSON.stringify(out));`));

test("every write address and every read of one record, with every id of another shop: nothing changes, nothing is shown", { timeout: 1800000 }, async () => {
  const spec = await (await fetch(`${BASE}/api/openapi.json`)).json();
  const skip = /^\/api\/(v1\/)?(auth|widget|docs|health|ready|admin)(\/|$)|^\/(internal|webhooks)|simulate|\/learn|\/settings\/(ai|security)|\/billing\//; // own login, Super Admin (tests/admin.test.js), signed doors, the model
  const writes = [];
  for (const [p, ms] of Object.entries(spec.paths)) for (const m of Object.keys(ms)) if ((m !== "get" || p.includes("{")) && !skip.test(p)) writes.push([m.toUpperCase(), p]);
  assert.ok(writes.length > 180, `only ${writes.length} write addresses`);
  const first = Object.fromEntries(Object.entries(ids)), of = (re) => Object.entries(first).find(([c]) => re.test(c))?.[1] || all[0];
  const refs = { orderId: of(/^orders$/), productId: of(/^products$/), variantId: all[0], customerId: of(/^customers$/), leadId: of(/^leadsub/), campaignId: of(/^campaigns$/), adSetId: of(/^adsets$/), adAccountId: of(/^adaccounts$/), assetId: of(/^creativeassets$/), accountIds: [of(/^socialaccounts$/)], warehouseId: of(/^warehouses$/), branchId: of(/^branches$/), brandId: of(/^brands$/), conversationId: of(/^conversations$/), paymentId: of(/^payments$/), shipmentId: of(/^shipments$/), returnId: of(/^returnrequests$/), supplierId: of(/^suppliers$/), segmentId: of(/^segments$/), contentId: of(/^contentitems$/), briefId: of(/^contentbriefs$/), clientOrgId: A.org, organizationId: A.org, org: A.org, ids: all.slice(0, 60), items: [{ productId: of(/^products$/), qty: 1 }], lines: [{ productId: of(/^products$/), qty: 1 }], name: "hacked", title: "hacked", text: "hacked", status: "cancelled", approve: true, qty: 1, change: 1, reason: "restock", amount: 1, reference: "HACK", note: "hacked", decision: "approve" };
  // shop A's own work that was already queued (a comment the worker reads, …) must be finished first: the picture is
  // taken when it stays the same for 5 s
  // and no AI request of A still waits for the model: its held credits were taken during the test (up to 240 s, AI.REQUEST_MS)
  const held = () => Number(mongo(`print(db.creditreservations.countDocuments({ organizationId: "${A.org}", status: "held" }))`));
  let before_ = picture();
  for (let n = 0; n < 60; n++) { await new Promise((r) => setTimeout(r, 5000)); const again = picture(); if (JSON.stringify(again) === JSON.stringify(before_) && !held()) break; before_ = again; }
  assert.ok(Object.keys(before_).length >= 30, "shop A has records to protect");
  const jobs = [];
  for (const [m, p] of writes) { const n = (p.match(/\{/g) || []).length; if (!n) { jobs.push([m, p, p]); continue; } for (const id of all) jobs.push([m, p, p.replace(/\{\w+\}/g, id)]); }
  const leaks = [], crashed = new Map(), codes = {}, no403 = {};
  let i = 0;
  await Promise.all(Array.from({ length: 24 }, async () => {
    while (i < jobs.length) {
      const [m, p, url] = jobs[i++];
      const go = () => fetch(BASE + url, { method: m, headers: { "Content-Type": "application/json", Cookie: B.cookie }, redirect: "manual", body: m === "DELETE" || m === "GET" ? undefined : JSON.stringify(refs), signal: AbortSignal.timeout(420000) });
      // 420 s: the addresses that make B's own AI text wait their turn for the one model (up to 150 s) and answer within two
      // rounds; 24 at once on one GPU took longer than the earlier 90 s. A real hang still ends as status 0.
      // a kept connection that the server closed meanwhile: asked once more
      const r = await go().catch(go).catch((e) => ({ status: 0, text: async () => `${e.message} ${e.cause?.code || ""}` }));
      const t = await r.text();
      codes[r.status] = (codes[r.status] || 0) + 1;
      if (t.includes(MARK) || t.includes(`IsoA Shop`)) leaks.push(`${m} ${p}: ${t.slice(0, 160)}`);
      if (r.status === 403) { const k = t.slice(0, 90); no403[k] = (no403[k] || 0) + 1; }
      if (r.status === 0 || r.status === 500) crashed.set(`${m} ${p}`, t.slice(0, 160));
      if (r.status === 401) throw new Error(`B was logged out by ${m} ${p}`);
    }
  }));
  console.log(`    ${writes.filter(([m]) => m !== "GET").length} write addresses, ${writes.filter(([m]) => m === "GET").length} read addresses with an id, ${all.length} ids, ${jobs.length} calls`, JSON.stringify(codes), process.env.SHOW403 ? no403 : "");
  assert.deepEqual(leaks, []);
  assert.deepEqual([...crashed], []);
  const after_ = picture(), changed = Object.keys(before_).filter((k) => after_[k] !== before_[k]);
  // the fields that changed, with their old and new value
  const fields = (k) => { const b = JSON.parse(before_[k]), a = after_[k] ? JSON.parse(after_[k]) : {}; return [...new Set([...Object.keys(b), ...Object.keys(a)])].filter((f) => JSON.stringify(a[f]) !== JSON.stringify(b[f])).map((f) => `${f}: ${String(JSON.stringify(b[f])).slice(0, 120)} -> ${String(JSON.stringify(a[f])).slice(0, 120)}`).join("; "); };
  assert.deepEqual(changed.map((k) => `${k}: ${fields(k)}`), []);
  assert.deepEqual(Object.keys(after_).filter((k) => !before_[k]), [], "nothing new appears in shop A");
});
