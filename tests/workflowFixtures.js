// One shop with real data for all 36 workflows. Used by n8n.test.js and bullmq.test.js, so both engines do the same work.
const assert = require("node:assert/strict");
const crypto = require("crypto");
const path = require("path");
const { execFileSync } = require("child_process");
require("dotenv").config({ path: path.join(__dirname, "..", ".env"), quiet: true });
const BASE = process.env.BASE_URL || "http://localhost:3100";
const MONGO = process.env.MONGO_CONTAINER || "mf2-mongo";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const mongo = (js) => execFileSync("docker", ["exec", MONGO, "mongosh", "--quiet", "marketingflow_v2", "--eval", js]).toString().trim();

function shop(label) {
  const s = { run: Date.now().toString(36), cookie: "", org: "" };
  s.call = async (method, url, body) => {
    const go = () => fetch(BASE + url, { method, headers: { "Content-Type": "application/json", Connection: "close", Cookie: s.cookie }, body: body ? JSON.stringify(body) : undefined });
    // the tests wait for minutes, a kept connection would be closed by then: every call has its own
    const res = await go().catch((e) => { if (e.cause?.code !== "ECONNRESET" || method !== "GET") throw e; return go(); });
    if (res.headers.get("set-cookie")) s.cookie = res.headers.get("set-cookie").split(";")[0];
    const json = await res.json().catch(() => ({}));
    assert.ok(res.ok, `${method} ${url} ${res.status} ${JSON.stringify(json).slice(0, 200)}`);
    return json;
  };
  s.start = async () => {
    await s.call("POST", "/api/auth/signup", { name: label, email: `${label.toLowerCase()}.${s.run}@example.com`, password: "Passw0rd!x", business: `${label} Shop ${s.run}` });
    s.org = (await s.call("GET", "/api/auth/me")).org;
    await s.call("POST", "/api/onboarding/generate", { categoryKey: "e_commerce_online_retail", subcategoryKey: "fashion_clothing", businessName: `${label} Shop ${s.run}`, businessModels: ["B2C"] });
    mongo(`db.organizations.updateOne({_id:"${s.org}"},{$set:{plan:"pro"}})`);
  };
  s.stop = () => require("./cleanup").cleanup(s.run);
  s.runs = async () => (await s.call("GET", "/api/automation")).runs;
  s.runById = (id) => JSON.parse(mongo(`print(JSON.stringify(db.workflowruns.findOne({_id:"${id}"})))`));
  s.finished = async (id, ms = 180000) => { const end = Date.now() + ms; for (;;) { const r = s.runById(id); if (!r || ["succeeded", "failed"].includes(r.status) || Date.now() > end) return r; await sleep(1500); } };
  // a run put into the database in a given state
  s.insertRun = (workflowKey, extra = {}) => {
    const _id = crypto.randomBytes(12).toString("hex"), { updatedAt = "new Date()", ...rest } = extra;
    mongo(`db.workflowruns.insertOne({...${JSON.stringify({ _id, organizationId: s.org, workflowKey, event: "test", payload: {}, status: "sent", steps: [], attempts: 1, engine: "n8n", ...rest })}, createdAt: new Date(), updatedAt: ${updatedAt}})`);
    return _id;
  };
  // real things for every workflow
  s.payload = async () => {
    const { call, run, org } = s;
    const p = await call("POST", "/api/products", { name: `Shirt ${run}`, price: 500, stock: 50 });
    const o = await call("POST", "/api/orders", { customerName: "Flow Buyer", phone: "01788888888", address: "House 1, Road 2, Mirpur, Dhaka", district: "Dhaka", items: [{ productId: p._id, qty: 1 }] });
    const pay = await call("POST", "/api/payments/confirm", { orderId: o._id, reference: `N8N-${run}` });
    const lead = await call("POST", "/api/leads", { name: "Lead", phone: "01799999999", message: "I want to buy 20 pieces today, please call me" });
    const customer = await call("POST", "/api/crm", { name: "Seg", phone: "01712121212" });
    const brief = await call("POST", "/api/marketing/briefs", { title: `Eid ${run}`, goal: "sales", platforms: ["Facebook"], language: "en", productIds: [p._id] });
    const experiment = await call("POST", "/api/experiments", { name: "CTA", hypothesis: "Order now is better", metric: "ctr", minSample: 1000, variants: [{ label: "A", x: 120, n: 2000 }, { label: "B", x: 80, n: 2000 }], startAt: new Date(Date.now() - 5 * 864e5) });
    await call("POST", `/api/experiments/${experiment._id}/start`);
    const post = await call("POST", "/api/content", { text: "Hello from the shop" });
    const comment = await call("POST", "/api/comments/simulate", { message: "Do you people ship to a village near the river?" });
    const chat = await call("POST", "/api/inbox/simulate", { text: "hello there" });
    await call("POST", `/api/inbox/${chat.conversationId}/ai`, { on: true });
    const campaignId = crypto.randomBytes(12).toString("hex"), returnId = crypto.randomBytes(12).toString("hex"), approvalId = crypto.randomBytes(12).toString("hex");
    mongo(`const at={createdAt:new Date(Date.now()-9e8),updatedAt:new Date()}; db.campaigns.insertOne({_id:"${campaignId}",organizationId:"${org}",name:"Ended ${run}",objective:"OUTCOME_SALES",adAccountId:"none",status:"ended",startAt:new Date(Date.now()-8e8),...at}); db.returnrequests.insertOne({_id:"${returnId}",organizationId:"${org}",number:"RET-T-${run}",orderId:"${o._id}",eligible:true,eligibility:[],items:[],status:"requested",...at}); db.approvals.insertOne({_id:"${approvalId}",organizationId:"${org}",kind:"content",refId:"${post._id}",title:"T",status:"pending",...at})`);
    return { orderId: o._id, orderNo: o.orderNo, total: o.total, paymentId: pay._id, amount: pay.amount, submissionId: lead._id, customerId: customer._id, score: 20, productId: p._id, name: p.name, available: 3, title: "test", error: "(#190) token expired", contentId: post._id, to: "x@example.com", subject: "Hi", body: "Hello", reason: "test", number: `RET-T-${run}`, returnId, conversationId: chat.conversationId, campaignId, approvalId, briefId: brief._id, experimentId: experiment._id, commentId: comment._id, event: "", template: "t" };
  };
  return s;
}

module.exports = { BASE, sleep, mongo, shop };
