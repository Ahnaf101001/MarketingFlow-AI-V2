// Everything that talks to Meta, against a small server that answers like the Graph API (and remembers what it was asked).
// Real database, real services, no internet. It runs inside the worker container:   npm run test:meta
// Own workspaces; they are deleted again at the end.
const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const http = require("http");

const PORT = 18080;
process.env.FB_GRAPH_URL = `http://127.0.0.1:${PORT}`;
process.env.PUBLIC_BASE_URL = "https://shop.example";
process.env.LOG_FORMAT = "text";
process.env.OUTBOUND_META = "0";
const calls = [];
const answers = []; // [method, regex, fn(req) -> json]
const on = (method, re, fn) => answers.unshift([method, re, fn]);
const asked = (method, re) => calls.filter((c) => c.method === method && re.test(c.path));
const server = http.createServer((req, res) => {
  const chunks = [];
  req.on("data", (c) => chunks.push(c));
  req.on("end", () => {
    const u = new URL(req.url, "http://x"), raw = Buffer.concat(chunks), path = u.pathname.replace(/^\/v[\d.]+/, "");
    let body; try { body = JSON.parse(raw.toString()); } catch { body = raw.length ? { form: raw.length } : null; }
    const call = { method: req.method, path, query: Object.fromEntries(u.searchParams), body };
    calls.push(call);
    const hit = answers.find(([m, re]) => m === req.method && re.test(path));
    const out = hit ? hit[2](call) : req.method === "GET" ? { data: [] } : { id: `x${calls.length}` };
    res.writeHead(out?.error ? 400 : 200, { "Content-Type": "application/json", ...(out?.headers || {}) });
    res.end(JSON.stringify(out));
  });
});

const M = require("../src/models");
const { connectDB } = require("../src/db");
const { runTenant, runSystem } = require("../src/lib/tenant");
const { encrypt } = require("../src/lib/crypto");
const storage = require("../src/platform/storage");
const ads = require("../src/services/ads");
const meta = require("../src/services/adsMeta");
const org = `metatest-${Date.now().toString(36)}`;
const inShop = (fn) => runTenant(org, fn);
const user = { id: "u1", name: "Tester" };
const S = {};
// the smallest JPEG / MP4 the app accepts
const jpg = (w, h) => { const b = Buffer.alloc(60); b.set([0xff, 0xd8, 0xff, 0xe0, 0, 16]); b.set([0xff, 0xc0, 0, 17, 8, h >> 8, h & 255, w >> 8, w & 255], 20); return b; };

before(async () => {
  await new Promise((ok) => server.listen(PORT, ok));
  await connectDB();
  await runSystem(() => M.Organization.create({ _id: org, name: "Meta test", timezone: "Asia/Dhaka" }));
  await inShop(async () => {
    S.conn = await M.MetaConnection.create({ organizationId: org, metaUserId: "777", name: "Owner", token: encrypt("user-token"), scopes: ["ads_management", "catalog_management", "business_management"], status: "Connected" });
    await M.BusinessPortfolio.create({ organizationId: org, businessId: "900", name: "Shop Ltd", verification: "verified" });
    S.account = await M.AdAccount.create({ organizationId: org, accountId: "111", name: "Ads", currency: "BDT", state: "Connected", connectionId: S.conn._id, businessId: "900", selected: true, access: ["ADVERTISE"] });
    S.page = await M.SocialAccount.create({ organizationId: org, platform: "Facebook", accountId: `5${Date.now()}`, accountName: "Shop", accessToken: encrypt("page-token") });
    S.ig = await M.SocialAccount.create({ organizationId: org, platform: "Instagram", accountId: `6${Date.now()}`, accountName: "@shop", pageId: S.page.accountId, accessToken: encrypt("page-token") });
    const put = async (kind, mime, bytes, more = {}) => M.CreativeAsset.create({ organizationId: org, kind, mimeType: mime, name: `${kind}.x`, size: bytes.length, file: await storage.put(org, "assets", bytes, mime), hash: `${Math.random()}`, approval: "approved", rights: { licence: "own" }, ...more });
    S.img = await put("image", "image/jpeg", jpg(1080, 1080), { width: 1080, height: 1080 });
    S.img2 = await put("image", "image/jpeg", jpg(1080, 1080), { width: 1080, height: 1080 });
    S.video = await put("video", "video/mp4", Buffer.concat([Buffer.from([0, 0, 0, 24]), Buffer.from("ftypisom"), Buffer.alloc(40)]), { durationSec: 20, width: 1080, height: 1920 });
    S.form = await M.LeadForm.create({ organizationId: org, formId: "f1", name: "Form" });
  });
});
after(async () => {
  await runSystem(async () => { for (const m of Object.values(M)) if (m.schema?.path("organizationId") && m.modelName !== "AuditLog") await m.collection.deleteMany({ organizationId: org }); await M.Organization.deleteOne({ _id: org }); });
  server.close();
  setTimeout(() => process.exit(), 300);
});

test("sync: campaigns, ad sets and ads come from Meta, with a snapshot of the account", () => inShop(async () => {
  on("GET", /^\/act_111\/campaigns$/, () => ({ data: [{ id: "c1", name: "Old campaign", objective: "OUTCOME_SALES", status: "ACTIVE", effective_status: "ACTIVE", daily_budget: "50000" }] }));
  on("GET", /^\/act_111\/adsets$/, () => ({ data: [{ id: "s1", name: "Women", campaign_id: "c1", status: "ACTIVE", daily_budget: "20000", optimization_goal: "LINK_CLICKS", targeting: { geo_locations: { countries: ["BD"] }, age_min: 20, age_max: 40, locales: [81], flexible_spec: [{ interests: [{ id: "i1", name: "Saree" }] }] } }, { id: "s9", name: "Of another account", campaign_id: "zz" }] }));
  on("GET", /^\/act_111\/ads$/, () => ({ data: [{ id: "a1", name: "Ad one", adset_id: "s1", status: "PAUSED", creative: { id: "cr1", object_story_spec: { page_id: "5", link_data: { message: "Hello", name: "Head", link: "https://shop.example", child_attachments: [{ name: "A", link: "https://a", image_hash: "h1" }, { name: "B", link: "https://b", image_hash: "h2" }] } } } }] }));
  on("GET", /^\/act_111$/, () => ({ account_status: 1, spend_cap: "1000000", amount_spent: "250000", balance: "0", currency: "BDT", timezone_name: "Asia/Dhaka" }));
  on("GET", /^\/act_111\/insights$/, (c) => ({ data: c.query.level === "ad" ? [{ campaign_id: "c1", adset_id: "s1", ad_id: "a1", spend: "100", impressions: "1000", reach: "900", clicks: "30", date_start: new Date().toISOString().slice(0, 10), account_currency: "BDT" }] : [] }));
  await ads.syncInsights(org, S.account._id);
  await ads.syncInsights(org, S.account._id); // again: nothing twice
  const c = await M.Campaign.findOne({ organizationId: org, metaId: "c1" }).lean(), sets = await M.AdSet.find({ organizationId: org, campaignId: c._id }).lean(), list = await M.Ad.find({ organizationId: org, campaignId: c._id }).lean();
  assert.equal(sets.length, 1); assert.equal(list.length, 1);
  assert.equal(sets[0].budget, 200); assert.equal(sets[0].audience.interests[0].name, "Saree"); assert.deepEqual(sets[0].audience.locales, ["81"]);
  assert.equal(list[0].format, "carousel"); assert.equal(list[0].headline, "Head");
  const snap = await M.AdAccountSnapshot.find({ organizationId: org }).lean();
  assert.equal(snap.length, 1, "one per day"); assert.equal(snap[0].amountSpent, 2500);
  assert.deepEqual(JSON.parse(asked("GET", /insights/)[0].query.action_attribution_windows), ["7d_click", "1d_view"]);
  Object.assign(S, { c, set: sets[0], ad: list[0] });
}));

test("targeting: languages, cities, interests are looked up and sent; an unknown name stops it", () => inShop(async () => {
  on("GET", /^\/search$/, (c) => ({ data: c.query.q === "Nowhere" ? [] : { adinterest: [{ id: "i7", name: "Fashion" }], adlocale: [{ key: 81, name: "Bengali" }], adgeolocation: [{ key: "g1", name: "Dhaka", region: "Dhaka Division" }] }[c.query.type] || [] }));
  const t = await meta.targeting("tok", { countries: ["BD"], cities: [{ name: "Dhaka", radius: 20 }], locales: [{ name: "Bengali" }], interests: [{ name: "Fashion" }], ageMin: 21, ageMax: 45, excludedAudiences: ["9"] }, { list: ["instagram_story", "facebook_feed"] });
  assert.deepEqual(t.geo_locations, { cities: [{ key: "g1", radius: 20, distance_unit: "kilometer" }] });
  assert.deepEqual(t.locales, [81]);
  assert.deepEqual(t.flexible_spec, [{ interests: [{ id: "i7", name: "Fashion" }] }]);
  assert.deepEqual(t.publisher_platforms, ["instagram", "facebook"]);
  assert.deepEqual(t.excluded_custom_audiences, [{ id: "9" }]);
  await assert.rejects(meta.targeting("tok", { interests: [{ name: "Nowhere" }] }), /does not know/);
}));

test("create at Meta, paused: picture, video, carousel and lead form", () => inShop(async () => {
  on("POST", /\/adimages$/, () => ({ images: { x: { hash: "hash1" } } }));
  on("POST", /\/advideos$/, () => ({ id: "v1" }));
  on("GET", /^\/v1$/, () => ({ status: { video_status: "ready" }, picture: "https://img/thumb.jpg" }));
  const c = await ads.saveCampaign(org, null, { adAccountId: S.account._id, objective: "OUTCOME_LEADS", budget: 500, name: "All formats", landingUrl: "https://shop.example/p" }, user);
  const s = await ads.saveAdSet(org, null, { campaignId: c._id, name: "Set", audience: { countries: ["BD"], interests: ["Fashion"], locales: ["Bengali"] } });
  const base = { adSetId: s._id, pageId: S.page.accountId, primaryText: "Text", headline: "Head", cta: "SIGN_UP" };
  await ads.saveAd(org, null, { ...base, name: "pic", assetId: S.img._id });
  await ads.saveAd(org, null, { ...base, name: "vid", format: "video", assetId: S.video._id });
  await ads.saveAd(org, null, { ...base, name: "car", format: "carousel", cards: [{ assetId: S.img._id, headline: "One" }, { assetId: S.img2._id, headline: "Two" }] });
  await ads.saveAd(org, null, { ...base, name: "lead", assetId: S.img._id, leadFormId: "f1" });
  await assert.rejects(ads.saveAd(org, null, { ...base, format: "video", assetId: S.img._id }), /not a video/);
  await assert.rejects(ads.saveAd(org, null, { ...base, format: "carousel", cards: [{ assetId: S.img._id }] }), /2 to 10/);
  calls.length = 0;
  await ads.createAtMeta(org, c._id, "Tester");
  const creatives = asked("POST", /adcreatives$/).map((x) => [x.body.name, x.body.object_story_spec]);
  const of = (n) => creatives.find(([name]) => name === n)[1];
  assert.equal(of("pic").link_data.image_hash, "hash1");
  assert.equal(of("vid").video_data.video_id, "v1"); assert.equal(of("vid").video_data.image_url, "https://img/thumb.jpg");
  assert.equal(of("car").link_data.child_attachments.length, 2); assert.equal(of("car").link_data.child_attachments[1].name, "Two");
  assert.equal(of("lead").link_data.call_to_action.value.lead_gen_form_id, "f1");
  const set = asked("POST", /adsets$/)[0].body;
  assert.equal(set.status, "PAUSED"); assert.equal(set.destination_type, "ON_AD"); assert.deepEqual(set.targeting.locales, [81]); assert.equal(set.attribution_spec[0].window_days, 7);
  assert.ok(asked("POST", /\/ads$/).every((x) => x.body.status === "PAUSED"));
  const n = calls.length;
  await ads.createAtMeta(org, c._id, "Tester");
  assert.ok(calls.length - n === 0, "asked again: nothing is made twice");
  S.leadCampaign = c;
}));

test("live changes of ad sets and ads wait for approval, reach Meta, and can be rolled back", () => inShop(async () => {
  const propose = (entity, entityId, changes) => ads.proposeChange(org, { entity, entityId, changes }, user);
  await assert.rejects(propose("AdSet", S.set._id, { campaignId: "x" }), /Nothing to change/);
  await assert.rejects(propose("AdSet", S.set._id, { audience: { interests: ["muslim women"] } }), /sensitive/);
  const a = await propose("AdSet", S.set._id, { budget: 300, audience: { ageMin: 25 }, bidStrategy: "COST_CAP", bidAmount: 40, status: "paused" });
  assert.equal(a.status, "pending");
  calls.length = 0;
  await ads.applyChange(org, `AdSet:${S.set._id}`, a.after, "Boss");
  const sent = asked("POST", /^\/s1$/)[0].body;
  assert.equal(sent.daily_budget, 30000); assert.equal(sent.targeting.age_min, 25); assert.deepEqual(sent.targeting.locales, [81]); assert.equal(sent.status, "PAUSED"); assert.equal(sent.bid_amount, 4000);
  await ads.applyChange(org, `Ad:${S.ad._id}`, { primaryText: "New words" }, "Boss");
  assert.equal(asked("POST", /^\/act_111\/adcreatives$/).length, 1, "new words are a new creative");
  assert.deepEqual(asked("POST", /^\/act_111\/adcreatives$/)[0].body.object_story_spec.link_data.child_attachments.map((x) => x.image_hash), ["h1", "h2"], "the pictures of an imported ad stay");
  assert.ok(asked("POST", /^\/a1$/)[0].body.creative.creative_id);
  const ch = await M.CampaignChange.findOne({ organizationId: org, entityId: S.set._id, action: "change" }).lean();
  await ads.rollback(org, ch._id, "Boss");
  assert.equal((await M.AdSet.findOne({ organizationId: org, _id: S.set._id }).lean()).budget, 200);
  await assert.rejects(ads.rollback(org, ch._id, "Boss"), /can't be undone/);
}));

test("budget suggestions go down as well as up", () => inShop(async () => {
  assert.equal(ads.newBudget(500, -20), 400); assert.equal(ads.newBudget(500, 20), 600); assert.equal(ads.newBudget(99.99, -20), 79.99);
  const [x, y] = [await M.Campaign.create({ organizationId: org, adAccountId: S.account._id, name: "Dear", objective: "OUTCOME_LEADS", metaId: "cx" }), await M.Campaign.create({ organizationId: org, adAccountId: S.account._id, name: "Cheap", objective: "OUTCOME_LEADS", metaId: "cy" })];
  for (const [c, spend, leads] of [[x, 1450, 10], [y, 1000, 12]]) for (let d = 0; d < 6; d++) await M.InsightSnapshot.create({ organizationId: org, level: "ad", metaId: `ad-${c._id}`, campaignId: c._id, adAccountId: S.account._id, day: new Date(Date.now() - d * 86400e3).toISOString().slice(0, 10), kind: "paid", spend: spend / 6, leads: leads / 6, impressions: 3000, reach: 2500, clicks: 60 });
  const found = await ads.detect(org, { days: 14 });
  const dec = found.find((f) => f.kind === "decrease_budget" && f.campaignId === x._id);
  assert.equal(dec?.proposed.budgetDelta, -20, JSON.stringify(found.map((f) => [f.kind, f.title])));
}));

test("saved and lookalike audiences are made at Meta; a refusal leaves nothing behind", () => inShop(async () => {
  calls.length = 0;
  on("POST", /\/saved_audiences$/, () => ({ id: "sa1" }));
  on("POST", /\/customaudiences$/, () => ({ id: "lk1" }));
  on("GET", /\/reachestimate$/, () => ({ data: { users_lower_bound: 1000, users_upper_bound: 2000, estimate_ready: true } }));
  const a = await ads.createAudience(org, { adAccountId: S.account._id, name: "Dhaka women", kind: "saved", consentBasis: "own targeting", spec: { countries: ["BD"], cities: [{ name: "Dhaka" }], interests: [{ name: "Fashion" }] } }, user);
  assert.equal(a.metaId, "sa1"); assert.equal(a.sizeEstimate.high, 2000);
  assert.equal(asked("POST", /saved_audiences/)[0].body.targeting.geo_locations.cities[0].key, "g1");
  const origin = await M.AudienceReference.create({ organizationId: org, adAccountId: S.account._id, name: "Buyers", kind: "custom", metaId: "ca1" });
  const l = await ads.createAudience(org, { adAccountId: S.account._id, name: "Like buyers", kind: "lookalike", consentBasis: "consent", originId: origin._id, ratio: 2 }, user);
  assert.equal(l.metaId, "lk1");
  assert.equal(asked("POST", /customaudiences/)[0].body.lookalike_spec.ratio, 0.02);
  await assert.rejects(ads.createAudience(org, { adAccountId: S.account._id, name: "No origin", kind: "lookalike", consentBasis: "x" }, user), /already at Meta/);
  assert.ok(!(await M.AudienceReference.exists({ organizationId: org, name: "No origin" })));
}));

test("pixels: found, checked, problems are listed", () => inShop(async () => {
  on("GET", /\/adspixels$/, () => ({ data: [{ id: "123456", name: "Shop pixel", last_fired_time: new Date(Date.now() - 3 * 86400e3).toISOString() }] }));
  on("GET", /^\/123456\/stats$/, () => ({ data: [{ data: [{ value: "PageView", count: 40 }] }] }));
  on("GET", /^\/123456\/da_checks$/, () => ({ data: [{ key: "x", title: "Content id missing", result: "failed" }] }));
  assert.equal(await meta.discoverPixels(org, S.account, "tok"), 1);
  const p = await M.PixelAsset.findOne({ organizationId: org, pixelId: "123456" }).lean();
  await M.ConversionEvent.create({ organizationId: org, pixelId: "123456", eventName: "Purchase", eventId: `e-${org}`, status: "failed" });
  const d = await meta.diagnosePixel(org, p, "tok"), text = d.diagnostics.map((x) => x.text).join(" | ");
  assert.equal(d.events.PageView, 40);
  for (const t of [/No Purchase/, /Content id missing/, /24 hours/, /1 server events failed/]) assert.match(text, t);
}));

test("Meta split test, and warnings about overlap and contamination", () => inShop(async () => {
  const E = require("../src/services/experiments");
  const set2 = await M.AdSet.create({ organizationId: org, campaignId: S.c._id, metaId: "s2", name: "Same people", audience: S.set.audience, budget: 900 });
  const ad2 = await M.Ad.create({ organizationId: org, adSetId: set2._id, campaignId: S.c._id, metaId: "a2", name: "Ad two" });
  const make = (more) => M.Experiment.create({ organizationId: org, name: "T", hypothesis: "h", kind: "ad_copy", variants: [{ label: "A", adId: S.ad._id }, { label: "B", adId: ad2._id }], ...more });
  const one = await make({ status: "running", startAt: new Date() }), two = await make({ name: "T2" });
  const w = (await E.warnings(org, two.toObject())).join(" | ");
  assert.match(w, /Audience overlap/); assert.match(w, /Contamination/); assert.match(w, /budgets are not equal/);
  assert.ok(one);
  on("POST", /^\/900\/ad_studies$/, () => ({ id: "study1" }));
  calls.length = 0;
  const n = await make({ name: "Native", native: true, endAt: new Date(Date.now() + 8 * 86400e3) });
  const r = await E.start(org, n._id);
  assert.equal(r.metaStudyId, "study1");
  assert.deepEqual(asked("POST", /ad_studies/)[0].body.cells.map((c) => [c.treatment_percentage, c.adsets[0]]), [[50, "s1"], [50, "s2"]]);
  const same = await make({ native: true, endAt: new Date(Date.now() + 8 * 86400e3), variants: [{ label: "A", adId: S.ad._id }, { label: "B", adId: S.ad._id }] });
  await assert.rejects(E.start(org, same._id), /one ad set per variant/);
}));

test("attribution: the windows are sent, own records follow the chosen model", () => inShop(async () => {
  await assert.rejects(meta.saveAttribution(org, { clickDays: 28, viewDays: 1 }), /1 or 7/);
  const now = Date.now(), c = await M.Customer.create({ organizationId: org, name: "A", phone: "01711000001", touches: [{ campaignId: "k1", campaign: "First", at: new Date(now - 5 * 86400e3) }, { campaignId: "k2", campaign: "Last", at: new Date(now - 86400e3) }] });
  await M.Order.create({ organizationId: org, orderNo: "T-1", status: "confirmed", customerName: "A", phone: "01711000001", address: "Dhaka road 1", items: [], total: 1001, customerId: c._id, attribution: { campaignId: "k1", campaign: "First" } });
  const metrics = require("../src/services/metrics2"), p = { from: new Date(now - 86400e3), to: new Date(now + 3600e3) };
  assert.equal((await metrics.attributed(org, p))[0]._id, "k1");
  await meta.saveAttribution(org, { clickDays: 1, viewDays: 0, crmModel: "last", crmDays: 30 }, user);
  assert.deepEqual((await metrics.attributed(org, p)).map((r) => [r._id, r.revenue]), [["k2", 1001]]);
  await meta.saveAttribution(org, { clickDays: 1, viewDays: 0, crmModel: "linear", crmDays: 30 }, user);
  assert.deepEqual((await metrics.attributed(org, p)).map((r) => [r._id, r.revenue]).sort(), [["k1", 500.5], ["k2", 500.5]]);
  assert.deepEqual(meta.windows(await meta.attribution(org)), ["1d_click"]);
}));

test("preview: Meta's own after creation, ours before", () => inShop(async () => {
  on("GET", /^\/a1\/previews$/, () => ({ data: [{ body: '<iframe src="https://business.facebook.com/ads/api/preview_iframe.php?d=1&amp;t=2" width="1"></iframe>' }] }));
  const p = await meta.preview(org, await M.Ad.findOne({ organizationId: org, _id: S.ad._id }).lean(), S.account.toObject(), ads.tokenFor, "instagram_feed");
  assert.equal(p.iframe, "https://business.facebook.com/ads/api/preview_iframe.php?d=1&t=2");
  on("GET", /^\/a1\/previews$/, () => ({ data: [{ body: '<iframe src="https://evil.example/x"></iframe>' }] }));
  assert.equal((await meta.preview(org, { ...S.ad }, S.account.toObject(), ads.tokenFor)).iframe, null, "only Facebook's address");
}));

test("Instagram: scheduled with its pictures, published at the time, then the files go", () => inShop(async () => {
  const publisher = require("../src/services/publisher"), { UPLOAD_DIR } = require("../src/services/tempMedia"), fs = require("fs"), path = require("path");
  fs.writeFileSync(path.join(UPLOAD_DIR, `${org}.jpg`), jpg(1080, 1080));
  const media = await M.MediaAsset.create({ organizationId: org, name: "p.jpg", kind: "image", mimeType: "image/jpeg", size: 60, width: 1080, height: 1080, file: `${org}.jpg`, url: `/uploads/${org}.jpg` });
  const item = await M.ContentItem.create({ organizationId: org, title: "Both", text: "Hello", mediaIds: [media._id], targets: [{ accountId: S.page._id, platform: "Facebook", accountName: "Shop" }, { accountId: S.ig._id, platform: "Instagram", accountName: "@shop" }] });
  assert.deepEqual(await publisher.checkItem(item), [], "no 'Publish now only' any more");
  on("POST", new RegExp(`^/${S.page.accountId}/photos$`), () => ({ id: "ph1", post_id: "fbpost1" }));
  calls.length = 0;
  await publisher.scheduleOnFacebook(item, new Date(Date.now() + 3600e3));
  assert.deepEqual(item.targets.map((t) => t.status), ["on_facebook", "pending"]);
  assert.equal(item.mediaIds.length, 1, "kept for Instagram");
  await publisher.moveOnFacebook(item, new Date(Date.now() + 7200e3));
  assert.ok(asked("POST", /^\/fbpost1$/)[0].body.scheduled_publish_time > Date.now() / 1000 + 3600, "moved at Facebook as well");
  Object.assign(item, { status: "Scheduled", scheduledAt: new Date(Date.now() - 1000) });
  item.targets[0].status = "published"; item.markModified("targets");
  await item.save();
  on("POST", new RegExp(`^/${S.ig.accountId}/media$`), () => ({ id: "cont1" }));
  on("GET", /^\/cont1$/, () => ({ status_code: "FINISHED" }));
  on("POST", /media_publish$/, () => ({ id: "igpost1" }));
  on("GET", /^\/igpost1$/, () => ({ permalink: "https://instagram.com/p/1" }));
  await runSystem(() => publisher.publishDuePosts());
  const done = await M.ContentItem.findOne({ organizationId: org, _id: item._id }).lean();
  assert.equal(done.status, "Published", done.lastError); assert.equal(done.targets[1].permalink, "https://instagram.com/p/1");
  assert.equal(asked("POST", new RegExp(`^/${S.ig.accountId}/media$`))[0].body.image_url, `https://shop.example/uploads/${org}.jpg`);
  assert.ok(!fs.existsSync(path.join(UPLOAD_DIR, `${org}.jpg`)));
  const bad = { ...item.toObject(), mediaIds: [], assetIds: [] };
  const wide = [{ name: "w.jpg", kind: "image", mimeType: "image/jpeg", size: 10, width: 3000, height: 1000, url: "https://x/y.jpg" }];
  assert.match(publisher.checkPost(bad, "Instagram", wide).join(), /shape 3:1/);
}));

test("mentions of the Page and on Instagram become work for a person, once", () => inShop(async () => {
  const { handleEvents } = require("../src/routes/webhooks");
  const id = Date.now();
  const page = { object: "page", entry: [{ id: S.page.accountId, changes: [{ field: "mention", value: { verb: "add", item: "post", post_id: `p${id}`, sender_id: "3", sender_name: "Rina", message: "Love @Shop" } }] }] };
  await handleEvents(page); await handleEvents(page);
  on("GET", new RegExp(`^/${S.ig.accountId}$`), () => ({ mentioned_comment: { id: `k${id}`, text: "@shop price?", username: "karim", media: { id: "m5", permalink: "https://instagram.com/p/5" } } }));
  await handleEvents({ object: "instagram", entry: [{ id: S.ig.accountId, changes: [{ field: "mentions", value: { media_id: "m5", comment_id: `k${id}` } }] }] });
  const rows = await M.Comment.find({ organizationId: org, kind: "mention" }).sort({ createdAt: 1 }).lean();
  assert.deepEqual(rows.map((r) => [r.platform, r.fromName, r.status]), [["Facebook", "Rina", "needs_human"], ["Instagram", "@karim", "needs_human"]]);
  const c = await M.Comment.findOne({ organizationId: org, commentId: `k${id}` });
  calls.length = 0;
  await require("../src/services/comments").postPublicReply(org, c, "Thank you!");
  assert.deepEqual(asked("POST", /mentions$/)[0].body, { media_id: "m5", comment_id: `k${id}`, message: "Thank you!" });
}));

test("video watch time is read for Facebook and Instagram", () => inShop(async () => {
  const social = require("../src/services/social");
  const list = (o) => ({ data: Object.entries(o).map(([name, value]) => ({ name, values: [{ value }] })) });
  on("GET", /^\/vid1\/video_insights$/, () => list({ total_video_views: 200, total_video_view_total_time: 900000, total_video_avg_time_watched: 4500 }));
  on("GET", /^\/reel1\/insights$/, () => list({ views: 50, ig_reels_video_view_total_time: 300000, ig_reels_avg_watch_time: 6000 }));
  assert.deepEqual(await social.watchTime("Facebook", "vid1", "t"), { videoViews: 200, watchTimeSec: 900, avgWatchSec: 4.5 });
  assert.deepEqual(await social.watchTime("Instagram", "reel1", "t"), { videoViews: 50, watchTimeSec: 300, avgWatchSec: 6 });
}));

test("Messenger: after 24 hours only a person may answer, with Meta's Human Agent tag, for 7 days", () => inShop(async () => {
  const messenger = require("../src/services/messenger");
  const conv = (h) => ({ psid: "42", channel: "Messenger", pageId: S.page.accountId, messages: [], lastCustomerAt: new Date(Date.now() - h * 3600e3) });
  calls.length = 0;
  await messenger.sendText(org, conv(1), "hi");
  await messenger.sendText(org, conv(48), "hi", [], { human: true });
  const [a, b] = asked("POST", /messages$/).map((c) => c.body);
  assert.equal(a.messaging_type, "RESPONSE"); assert.equal(a.tag, undefined);
  assert.equal(b.messaging_type, "MESSAGE_TAG"); assert.equal(b.tag, "HUMAN_AGENT");
  await assert.rejects(messenger.sendText(org, conv(48), "from the AI"), /24-hour/);
  await assert.rejects(messenger.sendText(org, conv(24 * 8), "too late", [], { human: true }), /24-hour/);
  assert.deepEqual([1, 48, 200].map((h) => messenger.replyWindow(conv(h))), ["open", "human_agent", "closed"]);
}));

test("Meta catalogue: every field has a source of truth, the rest waits for a person", () => inShop(async () => {
  const cat = require("../src/services/metaCatalogue");
  const p = await M.Product.create({ organizationId: org, name: "Saree", price: 1200, description: "Ours", imageUrl: "https://img/1.jpg", variants: [{ name: "Default", sku: `SKU-${org}`, onHand: 5, available: 5 }] });
  await M.Product.create({ organizationId: org, name: "New one", price: 100, imageUrl: "https://img/2.jpg", variants: [{ name: "Default", sku: `NEW-${org}`, onHand: 0, available: 0 }] });
  on("GET", /^\/55555\/products$/, () => ({ data: [{ id: "1", retailer_id: `SKU-${org}`, name: "Saree", price: "BDT1,000.00", availability: "in stock", image_url: "https://scontent.fbcdn.net/1.jpg", description: "Theirs" }, { id: "2", retailer_id: "GHOST", name: "Only there" }] }));
  await cat.save(org, { catalogId: "55555", on: true, fieldTruth: { name: "here", price: "here", stock: "here", images: "here", description: "ask" } });
  calls.length = 0;
  const r = await cat.sync(org);
  assert.deepEqual([r.sent, r.conflicts, r.unknown], [2, 1, 1], JSON.stringify(r));
  const batch = asked("POST", /items_batch$/)[0].body.requests;
  assert.equal(batch.find((x) => x.method === "UPDATE").data.price, "1200 BDT"); assert.equal(batch.find((x) => x.method === "UPDATE").data.description, "Theirs", "a field that waits is not overwritten");
  assert.equal(batch.find((x) => x.method === "CREATE").data.availability, "out of stock");
  const c = await M.CatalogueConflict.findOne({ organizationId: org, field: "description", status: "open" });
  assert.deepEqual([c.ours, c.theirs], ["Ours", "Theirs"]);
  await cat.resolveConflict(org, c._id, { use: "theirs" }, user);
  assert.equal((await M.Product.findOne({ organizationId: org, _id: p._id }).lean()).description, "Theirs");
  await assert.rejects(cat.resolveConflict(org, c._id, { use: "ours" }, user), /already decided/);
  await cat.save(org, { fieldTruth: { name: "here", price: "meta", stock: "here", images: "here", description: "here" } });
  await cat.sync(org);
  assert.equal((await M.Product.findOne({ organizationId: org, _id: p._id }).lean()).price, 1000, "Meta's price was taken over");
}));

test("limits per shop on calls to Meta, and Meta's own 'slow down'", () => inShop(async () => {
  const out = require("../src/lib/outbound");
  for (let i = 0; i < 3; i++) await out.take("meta", { org, limit: 3, maxWait: 0 });
  await assert.rejects(out.take("meta", { org, limit: 3, maxWait: 0 }), /Too many meta calls/);
  await out.take("meta", { org: `${org}-b`, limit: 3, maxWait: 0 }); // another shop is not affected
  await out.watchMeta(new Headers({ "x-business-use-case-usage": JSON.stringify({ 1: [{ call_count: 97, total_time: 3, estimated_time_to_regain_access: 1 }] }) }), `${org}-c`);
  assert.ok(await out.isPaused("meta", `${org}-c`));
  assert.ok(!(await out.isPaused("meta", `${org}-b`)));
}));

test("chat messages are rows of their own; a deleted chat takes them along", () => inShop(async () => {
  const messenger = require("../src/services/messenger");
  const c = new M.Conversation({ organizationId: org, psid: `sim_${org}`, channel: "Simulator" });
  messenger.addMessage(c, "customer", "জামদানি শাড়ির দাম কত"); messenger.addMessage(c, "ai", "৳1,200");
  await c.save();
  const again = await M.Conversation.findOne({ organizationId: org, _id: c._id });
  again.messages[1].error = "x"; again.markModified("messages"); messenger.addMessage(again, "customer", "ok"); await again.save();
  const rows = await M.Message.find({ organizationId: org, conversationId: c._id }).sort({ at: 1 }).lean();
  const row = (i) => rows.find((r) => r._id === again.messages[i].id);
  assert.equal(rows.length, 3); assert.equal(row(1).error, "x"); assert.equal(row(0).from, "customer");
  assert.equal((await M.Message.find({ organizationId: org, $text: { $search: '"জামদানি"' } }).lean()).length, 1);
  await runTenant("another-shop", async () => assert.equal((await M.Message.find({ $text: { $search: '"জামদানি"' } }).lean()).length, 0));
  await assert.rejects(runTenant("another-shop", () => M.Message.bulkWrite([{ updateOne: { filter: { _id: rows[0]._id, organizationId: org }, update: { $set: { text: "stolen" } } } }])), /another workspace/);
  await M.Conversation.deleteOne({ organizationId: org, _id: c._id });
  assert.equal(await M.Message.countDocuments({ organizationId: org, conversationId: c._id }), 0);
}));

test("courier: a parcel is cancelled and fetched back by its adapter, or by hand where there is no address for it", () => inShop(async () => {
  const couriers = require("../src/services/couriers"), seen = [];
  const s = http.createServer((req, res) => { let b = ""; req.on("data", (x) => (b += x)); req.on("end", () => { seen.push([req.url, JSON.parse(b || "{}")]); res.end(JSON.stringify(req.url.includes("token") ? { access_token: "t" } : { id: 77, data: { consignment_id: "R9" } })); }); });
  await new Promise((ok) => s.listen(18081, ok));
  const keep = [couriers.ADAPTERS.steadfast.host, couriers.ADAPTERS.pathao.host];
  couriers.ADAPTERS.steadfast.host = couriers.ADAPTERS.pathao.host = "http://127.0.0.1:18081";
  try {
    const cred = (o) => ({ credentials: encrypt(JSON.stringify(o)) }), parent = { providerId: "55", trackingNo: "TR" };
    const to = { name: "Shop (Main)", phone: "01711000000", address: "House 1, Road 2, Mirpur, Dhaka" }, order = { orderNo: "RF-1", customerName: "A", phone: "01712345678", address: "House 9, Banani", district: "Dhaka", items: [{ qty: 2 }] }, ship = { _id: "abcdef123456", items: [] };
    await couriers.ADAPTERS.steadfast.cancel(cred({ api_key: "a", secret_key: "b" }), parent);
    assert.equal((await couriers.ADAPTERS.steadfast.returnPickup(cred({ api_key: "a", secret_key: "b" }), ship, order, parent, to)).providerId, "77");
    assert.deepEqual(seen.map((x) => x[0]), ["/create_return_request", "/create_return_request"]);
    await assert.rejects(couriers.ADAPTERS.pathao.returnPickup(cred({ client_id: "1", return_path: "/r/{id}" }), ship, order, parent, null), /return address/, "no return address: no guess");
    const none = cred({ client_id: "1", client_secret: "2" });
    assert.match((await couriers.ADAPTERS.pathao.cancel(none, parent)).byHand, /panel/);
    const own = cred({ client_id: "1", cancel_path: "/orders/{id}/cancel", return_path: "/orders/{id}/return" });
    await couriers.ADAPTERS.pathao.cancel(own, parent);
    assert.equal((await couriers.ADAPTERS.pathao.returnPickup(own, ship, order, parent, to)).trackingNo, "R9");
    const sent = seen.find((x) => x[0] === "/orders/55/return")[1];
    assert.deepEqual([sent.pickup_phone, sent.recipient_phone, sent.recipient_address, sent.item_quantity], ["01712345678", "01711000000", to.address, 2], "from the customer to the shop");
    assert.ok(seen.some((x) => x[0] === "/orders/55/cancel") && seen.some((x) => x[0] === "/orders/55/return"));
    await assert.rejects(couriers.ADAPTERS.pathao.cancel(cred({ cancel_path: "https://evil/x" }), parent));
  } finally { s.close(); [couriers.ADAPTERS.steadfast.host, couriers.ADAPTERS.pathao.host] = keep; }
}));

test("archive: old messages and AI usage move to the archive and stay readable; the audit log never moves (FR-DATA-02)", () => runSystem(async () => {
  const gov = require("../src/services/governance"), old = new Date(Date.now() - 400 * 86400e3), db = M.Message.db.db;
  const conv = `arch-${org}`;
  await M.Message.collection.insertMany([{ _id: `m1-${org}`, organizationId: org, conversationId: conv, at: old, text: "old one" }, { _id: `m2-${org}`, organizationId: org, conversationId: conv, at: new Date(), text: "new one" }]);
  await M.AiUsageRecord.collection.insertOne({ _id: `u1-${org}`, organizationId: org, task: "support.reply", createdAt: old, credits: 1 });
  await M.AuditLog.collection.insertOne({ _id: `a1-${org}`, organizationId: org, action: "test.old", createdAt: old });
  const moved = await gov.archive();
  assert.ok(moved.Message >= 1 && moved.AiUsageRecord >= 1 && !("AuditLog" in moved));
  assert.equal(await M.Message.collection.countDocuments({ organizationId: org, conversationId: conv }), 1, "the new message stays");
  assert.deepEqual((await gov.archived(org, "Message")).map((m) => m.text), ["old one"]);
  assert.equal(await M.AuditLog.collection.countDocuments({ _id: `a1-${org}` }), 1, "audit rows are never moved");
  await assert.rejects(gov.archived(org, "AuditLog"));
  for (const c of ["messages_archive", "aiusagerecords_archive"]) await db.collection(c).deleteMany({ organizationId: org });
  await M.AuditLog.collection.deleteOne({ _id: `a1-${org}` }).catch(() => {});
}));

test("benchmark: a run where the AI server was down never changes the gate; a stopped run does not start again (AI-BENCH-04)", () => runSystem(async () => {
  const bench = require("../src/ai/benchmark");
  const before = (await M.AiTaskRoute.find().select("task passed note").lean()).map((r) => [r.task, r.passed, r.note]).sort();
  const run = await M.BenchmarkRun.create({ model: "test-model", providerKey: "ollama", runtime: "ollama", status: "running", gates: bench.GATES });
  const rows = bench.CASES.slice(0, 110).map((c, i) => ({ runId: run._id, caseId: c.id, family: c.family, ok: i % 2 === 0, valid: i % 2 === 0, ms: 100, firstTokenMs: 10, score: { correct: true } }));
  await M.BenchmarkResult.insertMany(rows);
  const out = await bench.summarise(run._id);
  assert.equal(out.summary.valid, false, "half of the requests failed");
  assert.match(out.summary.invalidReason, /50% of the requests failed/);
  assert.deepEqual((await M.AiTaskRoute.find().select("task passed note").lean()).map((r) => [r.task, r.passed, r.note]).sort(), before, "the gate is untouched");
  await M.BenchmarkRun.updateOne({ _id: run._id }, { status: "interrupted" });
  const n = await M.BenchmarkResult.countDocuments({ runId: run._id });
  await bench.execute({ id: run._id, modelId: (await M.AiModel.findOne().lean())?._id, limit: 132 }).catch(() => {});
  assert.equal(await M.BenchmarkResult.countDocuments({ runId: run._id }), n, "a stopped run adds nothing");
  await M.BenchmarkResult.deleteMany({ runId: run._id }); await M.BenchmarkRun.deleteOne({ _id: run._id });
}));

test("retention: each segment has its own message; consent, pause and once a week are kept", () => inShop(async () => {
  const { STEPS } = require("../src/services/workflowSteps"), crm = require("../src/services/crm");
  const mk = async (phone, more) => M.Customer.create({ organizationId: org, name: `C${phone.slice(-2)}`, phone, orderCount: 3, totalSpent: 5000, firstOrderAt: new Date(Date.now() - 100 * 86400e3), lastOrderAt: new Date(Date.now() - 40 * 86400e3), ...more });
  const a = await mk("01711000011"), b = await mk("01711000012"), fresh = await mk("01711000013", { lastOrderAt: new Date(Date.now() - 5 * 86400e3) });
  for (const c of [a, fresh]) await crm.setConsent(org, { customerId: c._id, address: c.phone, channel: "all", granted: true });
  const rules = [{ field: "repeatDue", op: "gte", value: 0.9 }];
  assert.deepEqual((await crm.segmentMembers(org, rules)).map((c) => c._id).sort(), [a._id, b._id].sort(), "their own rhythm decides");
  assert.ok(crm.matchesSegment(a.toObject(), rules) && !crm.matchesSegment(fresh.toObject(), rules));
  await M.Segment.create({ organizationId: org, name: "Again", rules, retention: { on: true, channel: "whatsapp", template: "repeat", text: "{name}, again?", everyDays: 30 } });
  await M.Segment.create({ organizationId: org, name: "Off", rules: [], retention: { on: false, text: "x" } });
  const r = await STEPS["retention.run"](org, {});
  assert.deepEqual(r.segments, { Again: 1 }, JSON.stringify(r));
  const out = await M.OutboundMessage.find({ organizationId: org, refId: /^retention:/ }).lean();
  assert.deepEqual(out.map((m) => [m.to, m.status === "blocked"]).sort(), [["01711000011", false], ["01711000012", true]]);
  assert.equal((await STEPS["retention.run"](org, {})).sent, 0, "not again");
}));

test("product discovery: asked, never silent; preview copies only written prices; the approval is used once (Meta assets)", () => inShop(async () => {
  const scan = require("../src/services/metaProductScan"), { STEPS } = require("../src/services/workflowSteps");
  const mine = await M.Product.create({ organizationId: org, name: "Shop Own Item", price: 500, variants: [{ name: "Default", onHand: 1, available: 1 }] });
  on("GET", new RegExp(`^/${S.page.accountId}/posts$`), () => ({ data: [
    { id: "p1", message: "Cotton Panjabi\nPrice: 1450 tk\n#eid", created_time: "2026-12-01T10:00:00+0000", permalink_url: "https://www.facebook.com/shop/posts/p1", full_picture: "https://127.0.0.1/p1.jpg", reactions: { summary: { total_count: 180 } }, comments: { summary: { total_count: 12 } }, shares: { count: 4 } },
    { id: "p2", message: "Silk Saree\nNew stock, inbox for price", created_time: "2026-12-02T10:00:00+0000", full_picture: "https://169.254.169.254/x.jpg", reactions: { summary: { total_count: 3 } }, comments: { summary: { total_count: 0 } } },
    { id: "p3", message: "Eid Mubarak to all our customers!", created_time: "2026-12-03T10:00:00+0000", full_picture: "https://x.example/e.jpg" },
  ] }));
  on("GET", new RegExp(`^/${S.ig.accountId}/media$`), () => ({ data: [{ id: "m1", caption: "Kids Frock 780 tk 👗", media_type: "IMAGE", media_url: "https://127.0.0.1/m1.jpg", permalink: "https://www.instagram.com/p/m1/", timestamp: "2026-12-04T10:00:00+0000", like_count: 40, comments_count: 5 }] }));
  on("GET", /^\/900\/owned_product_catalogs$/, () => ({ data: [{ id: "7770001" }] }));
  on("GET", /^\/7770001\/products$/, () => ({ data: [
    { id: "c1", retailer_id: "SKU-WAL-9", name: "Leather Wallet", price: "1,200.00 BDT", availability: "in stock", product_type: "Accessories" },
    { id: "c2", retailer_id: `${mine._id}_v1`, name: "Shop Own Item", price: "500.00 BDT", availability: "in stock" }, // sent there by MarketingFlow: not taken back
  ] }));
  const before = await M.Product.countDocuments({ organizationId: org });

  // connecting asks; nothing is read or added by asking
  assert.equal(await scan.ask(org, "page"), true);
  let st = await scan.state(org);
  assert.equal(st.pending, true);
  assert.equal(asked("GET", /\/posts$/).length, 0, "asking reads nothing");
  // the workflow step without a person's approval does nothing
  assert.deepEqual(await STEPS["products.discover_meta"](org, {}), { stop: true, reason: "no approval from a person" });
  assert.deepEqual(await STEPS["products.discover_meta"](org, { approvalId: "made-up" }), { stop: true, reason: "no approval from a person" });
  assert.equal(await M.Product.countDocuments({ organizationId: org }), before, "no silent import");

  // preview: rows only
  await scan.decide(org, "preview", user);
  const p = await scan.preview(org, { useAI: false });
  assert.equal(await M.Product.countDocuments({ organizationId: org }), before, "a preview saves no product");
  const row = (n) => p.rows.find((r) => r.name === n);
  assert.deepEqual([row("Cotton Panjabi")?.price, row("Silk Saree")?.price, row("Silk Saree")?.priceMissing, row("Kids Frock")?.price, row("Leather Wallet")?.price, row("Leather Wallet")?.sku], [1450, null, true, 780, 1200, "SKU-WAL-9"], JSON.stringify(p.rows.map((r) => [r.name, r.price])));
  assert.ok(!row("Eid Mubarak to all our customers!") && !p.rows.some((r) => /Shop Own Item/.test(r.name)), "a greeting and our own catalogue item are not products to add");
  assert.equal(row("Cotton Panjabi").mainCategory, "Fashion & Apparel");
  assert.equal(row("Kids Frock").metaSource.kind, "instagram");
  assert.ok(p.rows.every((r) => !r.images.length), "pictures from internal / metadata / plain addresses are never fetched");
  assert.equal((await M.Organization.findById(org).lean()).productDiscovery.pending, false, "answered: not asked again on reload");

  // "Scan & add automatically": only with the approval made by the person, and only once
  const approvalId = await scan.decide(org, "auto", user);
  const r = await scan.addApproved(org, { approvalId, useAI: false });
  assert.deepEqual([r.created, r.drafts], [p.summary.new, p.rows.filter((x) => !x.duplicate && x.price == null).length], JSON.stringify([r, p.rows.map((x) => [x.name, x.price, x.from, x.duplicate])])); // with the catalogue of the earlier sync test
  const saree = await M.Product.findOne({ organizationId: org, name: "Silk Saree" }).lean(), panjabi = await M.Product.findOne({ organizationId: org, name: "Cotton Panjabi" }).lean();
  assert.deepEqual([saree.status, saree.price, saree.source, saree.metaSource.id], ["draft", 0, "meta", "p2"], "no written price: a draft, never a guessed price");
  assert.deepEqual([panjabi.status, panjabi.price, panjabi.metaSource.permalink, panjabi.mainCategory], ["active", 1450, "https://www.facebook.com/shop/posts/p1", "Fashion & Apparel"]);
  assert.deepEqual(await scan.addApproved(org, { approvalId, useAI: false }), { stop: true, reason: "this approval was already used" });
  assert.equal((await M.Product.findById(mine._id).lean()).price, 500, "existing products are never changed");
  assert.ok(await M.AuditLog.exists({ organizationId: org, action: "product.meta_scan" }));
  // a second scan finds the same items as already there
  const again = await scan.preview(org, { useAI: false });
  assert.equal(again.summary.new, 0, JSON.stringify(again.summary));

  // popularity: the found post's own Meta counts + an order, counted in code
  await M.Order.create({ organizationId: org, orderNo: `T-${Date.now()}`, status: "confirmed", customerName: "R", phone: "01711000001", address: "Road 1, Mirpur, Dhaka", items: [{ productId: panjabi._id, name: panjabi.name, qty: 2, price: 1450 }], subtotal: 2900, total: 2900 });
  const out = await STEPS["products.popularity"](org, {});
  assert.ok(out.popular >= 1, JSON.stringify(out));
  const hot = await M.Product.findById(panjabi._id).lean();
  assert.deepEqual([hot.isPopular, hot.popularityTag, hot.popularityReasons, hot.popularityScore], [true, "Most popular", "1 order · 2 sold · 180 reactions · 12 comments · 4 shares", 10 + 4 + 180 + 24 + 12]);
  const saree2 = await M.Product.findById(saree._id).lean();
  assert.deepEqual([saree2.isPopular, saree2.popularityReasons, saree2.popularityScore], [true, "3 reactions", 3], "a small Page: 3 reactions reach the threshold (3 points)");
  const wallet = await M.Product.findOne({ organizationId: org, name: "Leather Wallet" }).lean();
  assert.deepEqual([wallet.isPopular, wallet.popularityScore], [false, 0], "no signal, no badge");
}));

// A Page like "Youth Extract": Bangla marketing copy, a price list in one post, one photo per product with the name and
// price in its caption, a sale banner whose name / code / price are printed only INSIDE the picture, a photo without any
// price, old posts (2025). Pictures are drawn here and read by the real Tesseract OCR of the image.
test("product discovery: a Page with old posts, photos and price banners (OCR); no price = draft; popularity from the Page", { timeout: 300000 }, () => inShop(async () => {
  const scan = require("../src/services/metaProductScan"), { STEPS } = require("../src/services/workflowSteps"), { png } = require("../src/lib/browser");
  const banner = (lines, bg = "#2b2ea8") => png(`<svg xmlns="http://www.w3.org/2000/svg" width="900" height="600"><rect width="900" height="600" fill="${bg}"/>${lines.map((l, i) => `<text x="60" y="${110 + i * 105}" font-size="${l[1] || 64}" font-weight="700" fill="#ffffff">${l[0]}</text>`).join("")}</svg>`, 900, 600);
  const pictures = {
    "https://cdn.test/ih60.png": await banner([["New Arrival", 48], ["Nebulizer"], ["Product Code : IH 60", 54], ["PRICE 10,000 TK", 70]]),
    "https://cdn.test/mirror.png": await banner([["New Arrival", 48], ["Illuminated Mirror"], ["Product Code : BS 49", 54], ["PRICE 3,500 TK", 70]]),
    "https://cdn.test/ks32.png": await banner([["Kitchen Scale"], ["Germany quality", 48]], "#0f5132"),
    "https://cdn.test/logo.png": await banner([["Youth Extract"], ["Health & Beauty", 48]], "#000000"),
  };
  scan._deps.fetchImage = async (url) => pictures[url] || null;
  on("GET", new RegExp(`^/${S.page.accountId}/posts$`), () => ({ data: [
    { id: "ye_list", created_time: "2025-02-03T11:15:00+0000", permalink_url: "https://www.facebook.com/ye/posts/1", reactions: { summary: { total_count: 9 } }, comments: { summary: { total_count: 2 } },
      message: "🌬️শ্বাস নিন স্বস্তিতে, নেবুলাইজারে থাকুক সুরক্ষা! 🌬️\n\n🔥আপনার প্রয়োজনের জন্য সেরা নেবুলাইজার সমূহ:\n\n💨IH 18 Nebulizer (Beurer) – মাত্র৪,২৮৬৳\n💨Air Family Nebulizer (Pic Solution) – মাত্র২,৮৫৮৳\n📞 01537-570379" },
    { id: "ye_ks59", created_time: "2025-01-05T09:00:00+0000", reactions: { summary: { total_count: 2 } },
      message: "🌟 উচ্চ ক্ষমতাসম্পন্ন ডিজিটাল ওজন মাপার যন্ত্র 🌟\n✅ ব্রান্ডঃ Beurer\n✅ মডেলঃ KS 59\n✅ ডিসকাউন্ট দামঃ 4,572 টাকা  (15% OFF)\n#অর্ডার কনফার্ম করতে ইনবক্স করুন অথবা কল করুন 📞+880 1537-570379\n#সারাদেশে ডেলিভারি 150 টাকা\nঢাকার মধ্যে ডেলিভারি চার্জ ৮০ টাকা" },
    { id: "ye_brand", created_time: "2025-01-26T12:18:49+0000", message: "🌟 Youth Extract: Your Health & Beauty Partner 🌟\nStay tuned!", full_picture: "https://cdn.test/logo.png", reactions: { summary: { total_count: 40 } } },
  ] }));
  on("GET", new RegExp(`^/${S.page.accountId}/photos$`), (req) => (req.query.type === "uploaded" ? { data: [
    { id: "ye_ph18", name: "IH 18 Nebulizer (Beurer) – মাত্র ৪,২৮৬৳", images: [{ width: 900, source: "https://cdn.test/ih60.png" }], created_time: "2025-02-03T11:15:49+0000", likes: { summary: { total_count: 4 } }, comments: { summary: { total_count: 1 } } },
    { id: "ye_ph60", name: "", images: [{ width: 900, source: "https://cdn.test/ih60.png" }], created_time: "2025-02-03T11:15:49+0000", likes: { summary: { total_count: 1 } } },
    { id: "ye_mirror", images: [{ width: 900, source: "https://cdn.test/mirror.png" }], created_time: "2025-02-03T11:15:49+0000" },
    { id: "ye_ks32", name: "Kitchen Scale KS 32\n• Origin Germany\n• Brand Beurer", images: [{ width: 900, source: "https://cdn.test/ks32.png" }], created_time: "2025-01-20T10:00:00+0000" },
    { id: "ye_logo", name: "", images: [{ width: 900, source: "https://cdn.test/logo.png" }], created_time: "2025-01-10T10:00:00+0000" },
  ] } : { data: [] }));
  on("GET", new RegExp(`^/${S.page.accountId}/videos$`), () => ({ data: [{ id: "ye_v1", title: "Beurer HC 25 Travel Hair Dryer", views: 190, created_time: "2025-02-03T11:16:24+0000", permalink_url: "/ye/videos/1/" }] }));
  try {
    const p = await scan.preview(org, { useAI: false });
    const row = (n) => p.rows.find((r) => r.name === n);
    const show = JSON.stringify(p.rows.map((r) => [r.name, r.price, r.needsCheck, r.sku, r.via, r.metaSource.kind]));
    // the list post and the product's own photo are one product, with the written price and the photo's picture
    assert.deepEqual([row("IH 18 Nebulizer (Beurer)")?.price, row("IH 18 Nebulizer (Beurer)")?.needsCheck, row("IH 18 Nebulizer (Beurer)")?.images.length, row("IH 18 Nebulizer (Beurer)")?.metaSource.postIds.sort()], [4286, false, 1, ["ye_list", "ye_ph18"]], show);
    assert.equal(row("Air Family Nebulizer (Pic Solution)")?.price, 2858, show);
    // printed only in the picture: name, code and price read by OCR; the price waits for a person (draft)
    const mirror = row("Illuminated Mirror"), neb = p.rows.find((r) => r.sku === "IH 60");
    assert.deepEqual([mirror?.price, mirror?.needsCheck, mirror?.sku, mirror?.metaSource.priceFrom, mirror?.images.length], [3500, true, "BS 49", "picture", 1], show);
    assert.deepEqual([neb?.price, neb?.needsCheck, neb?.mainCategory, neb?.subCategory], [10000, true, "Health & Wellness", "Nebulizers"], show);
    // no price written anywhere: a draft with price 0, never a guess; the model number is not a price
    assert.deepEqual([row("Kitchen Scale KS 32")?.price, row("Kitchen Scale KS 32")?.mainCategory], [null, "Kitchen & Appliances"], show);
    assert.ok(row("Beurer HC 25 Travel Hair Dryer"), show);
    const ks59 = p.rows.find((r) => r.sku === "KS 59");
    assert.deepEqual([ks59?.name, ks59?.price, ks59?.needsCheck, ks59?.subCategory], ["Beurer KS 59 – উচ্চ ক্ষমতাসম্পন্ন ডিজিটাল ওজন মাপার যন্ত্র", 4572, false, "Weight & Body Scales"], show);
    assert.ok(!p.rows.some((r) => /ডেলিভারি|চার্জ|^\W*price\W*$|মূল্য$/i.test(r.name)), `delivery charges and price labels are not products: ${show}`);
    assert.ok(!p.rows.some((r) => /Youth Extract|Health & Beauty|শ্বাস/.test(r.name)), `the logo, the brand post and the Bangla headline are not products: ${show}`);
    assert.ok(p.summary.picturesRead >= 3 && p.summary.fromPictures >= 2, JSON.stringify(p.summary));

    // "Scan & add automatically" adds them all at once; WF-COM-017 then counts popularity (its next step)
    const approvalId = await scan.decide(org, "auto", user);
    const added = await STEPS["products.discover_meta"](org, { approvalId });
    assert.ok(added.created >= 7, JSON.stringify(added));
    const get = (q) => M.Product.findOne({ organizationId: org, ...q }).lean();
    const [ih18, mirrorP, ks32] = [await get({ name: "IH 18 Nebulizer (Beurer)" }), await get({ name: "Illuminated Mirror" }), await get({ name: "Kitchen Scale KS 32" })];
    assert.deepEqual([ih18.status, ih18.price, ih18.source, !!ih18.imageUrl], ["active", 4286, "meta", true]);
    assert.deepEqual([mirrorP.status, mirrorP.price, mirrorP.sku, !!mirrorP.imageUrl], ["draft", 3500, "BS 49", true], "a price read from a picture: kept as a draft to check");
    assert.deepEqual([ks32.status, ks32.price], ["draft", 0], "no price written: a draft at 0");
    const counted = await STEPS["products.popularity"](org, {});
    assert.ok(counted.popular >= 2, JSON.stringify(counted));
    const hot = await get({ name: "IH 18 Nebulizer (Beurer)" }), dryer = await get({ name: "Beurer HC 25 Travel Hair Dryer" });
    assert.deepEqual([hot.isPopular, hot.popularityTag, hot.popularityReasons], [true, "Most popular", "13 reactions · 3 comments"], "the list post and its own photo both count");
    assert.deepEqual([dryer.isPopular, dryer.popularityReasons, dryer.popularityScore], [true, "190 views", 9.5]);
    assert.equal((await get({ name: "Kitchen Scale KS 32" })).isPopular, false, "no engagement, no badge");
  } finally { scan._deps.fetchImage = require("../src/lib/web").fetchImage; }
}));

// 13 Dec: "Beurer HM 16 thermo hygrometer" (a post) and "Beurer HM16 Thermo-Hygrometer" (a photo) were added as two
// products. Model codes written any way are one code; a product already in Products is matched the same way and only
// gets the new posts linked; two different codes stay two products; a picture read once is remembered on the next scan.
test("product discovery: near-duplicates merge (HM 16 = HM16), existing products are matched and linked, pictures are remembered", { timeout: 300000 }, () => inShop(async () => {
  const scan = require("../src/services/metaProductScan"), { png } = require("../src/lib/browser");
  const banner = await png(`<svg xmlns="http://www.w3.org/2000/svg" width="900" height="600"><rect width="900" height="600" fill="#2b2ea8"/><text x="60" y="160" font-size="64" font-weight="700" fill="#fff" font-family="Arial">Bath Scale</text><text x="60" y="290" font-size="54" font-weight="700" fill="#fff" font-family="Arial">Product Code : BF 105</text><text x="60" y="420" font-size="70" font-weight="700" fill="#fff" font-family="Arial">PRICE 6,500 TK</text></svg>`, 900, 600);
  scan._deps.fetchImage = async (url) => (url === "https://cdn.test/bf105.png" ? banner : null);
  const ih18 = await M.Product.findOne({ organizationId: org, name: "IH 18 Nebulizer (Beurer)" }).lean();
  assert.ok(ih18, "made by the test before");
  on("GET", new RegExp(`^/${S.page.accountId}/posts$`), () => ({ data: [
    { id: "hm_post", message: "Beurer HM 16 thermo hygrometer\nPrice: 1,715 tk", created_time: "2026-12-10T10:00:00+0000", reactions: { summary: { total_count: 5 } } },
    { id: "ih_again", message: "Beurer IH18 Nebulizer\nPrice: 4,286 tk", created_time: "2026-12-11T10:00:00+0000" },
    { id: "po40", message: "Beurer PO 40 Pulse Oximeter\nPrice: 3,000 tk", created_time: "2026-12-11T11:00:00+0000" },
  ] }));
  on("GET", new RegExp(`^/${S.page.accountId}/photos$`), () => ({ data: [
    { id: "hm_photo", name: "Beurer HM16 Thermo-Hygrometer – ১,৭১৫৳", images: [{ width: 900, source: "https://cdn.test/none.png" }], created_time: "2026-12-10T10:05:00+0000", likes: { summary: { total_count: 2 } } },
    { id: "po30", name: "Beurer PO 30 Pulse Oximeter – 2,500 tk", images: [], created_time: "2026-12-11T11:05:00+0000" },
    { id: "bf105", name: "", images: [{ width: 900, source: "https://cdn.test/bf105.png" }], created_time: "2026-12-12T10:00:00+0000" },
  ] }));
  on("GET", new RegExp(`^/${S.page.accountId}/videos$`), () => ({ data: [] }));
  try {
    const only = { accountIds: [S.page._id], useAI: false };
    const p = await scan.preview(org, only);
    const show = JSON.stringify(p.rows.map((r) => [r.name, r.sku, r.price, r.duplicate, r.metaSource.postIds]));
    const hm = p.rows.filter((r) => /HM ?16/i.test(r.name));
    assert.equal(hm.length, 1, `one product for HM 16 and HM16: ${show}`);
    assert.deepEqual([hm[0].price, hm[0].metaSource.postIds.sort()], [1715, ["hm_photo", "hm_post"]], show);
    const again = p.rows.find((r) => /IH ?18/.test(r.name));
    assert.deepEqual([again?.duplicate, again?.matchId, again?.matchName], [true, ih18._id, "IH 18 Nebulizer (Beurer)"], `"Beurer IH18 Nebulizer" is the IH 18 already there: ${show}`);
    assert.deepEqual(p.rows.filter((r) => /PO ?[34]0/.test(r.name)).map((r) => r.price).sort(), [2500, 3000], `PO 30 and PO 40 are two products: ${show}`);
    assert.ok(p.summary.picturesRead >= 1 && p.rows.some((r) => r.sku === "BF 105"), JSON.stringify(p.summary));
    const st = await scan.state(org);
    assert.equal(st.progress?.done, true, "the progress says done (Setup → Connections stops showing a scan)");

    const approvalId = await scan.decide(org, "auto", user);
    const r = await scan.addApproved(org, { approvalId, ...only });
    assert.ok(r.created >= 4, JSON.stringify(r));
    assert.equal(await M.Product.countDocuments({ organizationId: org, name: /HM ?16/i }), 1);
    const linked = await M.Product.findById(ih18._id).lean();
    assert.deepEqual([linked.price, linked.name, linked.metaSource.postIds.includes("ih_again")], [ih18.price, ih18.name, true], "only the new post is linked: name and price stay");
    assert.ok((await M.Organization.findById(org).lean()).productDiscovery.lastRun.linked >= 1);

    // the next scan: everything is already there, the picture is not read again
    const next = await scan.preview(org, only);
    assert.equal(next.summary.new, 0, JSON.stringify(next.rows.filter((x) => !x.duplicate).map((x) => x.name)));
    assert.deepEqual([next.summary.picturesRead, next.summary.picturesRemembered >= 1], [0, true], JSON.stringify(next.summary));
  } finally { scan._deps.fetchImage = require("../src/lib/web").fetchImage; }
}));

// ---- 14 Dec 2026: comment replies under the comment, and a chat's open order is never hijacked (own workspace) ----
const shop2 = `chattest-${Date.now().toString(36)}`;
async function chatShop() {
  await runSystem(() => M.Organization.create({ _id: shop2, name: "Scale shop", timezone: "Asia/Dhaka" }));
  return runTenant(shop2, async () => {
    const page = await M.SocialAccount.create({ organizationId: shop2, platform: "Facebook", accountId: `7${Date.now()}`, accountName: "Scales", accessToken: encrypt("page-token-2") });
    const mk = (name, price, mainCategory, more = {}) => M.Product.create({ organizationId: shop2, name, price, mainCategory, variants: [{ name: "Default", sku: `${name}-${shop2}`, onHand: 100, available: 100 }], ...more });
    const ks32 = await mk("KS 32 Kitchen Scale", 1858, "Kitchen & Appliances", { metaSource: { postId: `${page.accountId}_post32` } });
    const shield = await mk("Medical Face Shield", 792, "Health & Wellness");
    await mk("GM100 Blood Glucose Monitor", 2650, "Health & Wellness");
    await mk("BY 80 Baby Weight Scale", 4200, "Baby & Kids");
    await M.Product.create({ organizationId: shop2, name: "Kids Frock", price: 780, mainCategory: "Fashion & Apparel", variants: [{ name: "Red", sku: `KF-R-${shop2}`, onHand: 5, available: 5 }, { name: "Blue", sku: `KF-B-${shop2}`, onHand: 5, available: 5 }] });
    return { page, ks32, shield };
  });
}
const dropShop2 = () => runSystem(async () => { for (const m of Object.values(M)) if (m.schema?.path("organizationId") && m.modelName !== "AuditLog") await m.collection.deleteMany({ organizationId: shop2 }); await M.Organization.deleteOne({ _id: shop2 }); });
const say = async (conv, text) => {
  const agent = require("../src/services/agent"), messenger = require("../src/services/messenger");
  messenger.addMessage(conv, "customer", text);
  const n = conv.messages.length;
  await agent.handleCustomerMessage(shop2, conv, text);
  await conv.save();
  return conv.messages.slice(n).filter((m) => m.from === "ai").map((m) => m.text);
};

test("comment \"Price koto?\": answered right under the comment with the product, live price and stock, and one private reply opens the Messenger chat with the product", { timeout: 60000 }, async () => {
  const s = await chatShop();
  try {
    await runTenant(shop2, async () => {
      const engine = require("../src/services/comments");
      const cid = `${s.page.accountId}_post32_c${Date.now()}`, psid = `psidp${Date.now()}`;
      calls.length = 0;
      on("POST", new RegExp(`^/${s.page.accountId}/messages$`), (call) => (call.body?.recipient?.comment_id ? { recipient_id: psid, message_id: "mp1" } : { message_id: "mp2" }));
      on("POST", new RegExp(`^/${cid}/comments$`), () => ({ id: `${s.page.accountId}_post32_r1` }));
      const c = await engine.handleNewComment(shop2, { pageId: s.page.accountId, commentId: cid, postId: `${s.page.accountId}_post32`, fromName: "Ahnaf Khan", message: "Price koto?" });
      assert.equal(c.category, "price");
      assert.equal(c.productName, "KS 32 Kitchen Scale", "the post's own product");
      assert.match(c.reply, /KS 32 Kitchen Scale er dam ৳1,858, stock e ache ✅ Details inbox e pathiyechi/);
      assert.equal(c.dmSent, true);
      const dms = asked("POST", /\/messages$/);
      assert.deepEqual(dms.map((x) => x.body.recipient), [{ comment_id: cid }], "exactly one private reply, to the comment");
      assert.match(JSON.stringify(dms[0].body.message), /KS 32 Kitchen Scale er dam ৳1,858, stock e ache/);
      const conv = await M.Conversation.findOne({ organizationId: shop2, psid }).lean();
      assert.ok(conv, "the chat is in the Inbox");
      assert.deepEqual(conv.lastProductIds, [String(s.ks32._id)], "with the product ready: \"2 ta nibo\" is about it");
      // a product question is answered at once (no shop delay), together with the private reply: posted under that exact
      // comment, Meta's id of the reply kept; the delayed-reply job posts nothing more
      await engine.sendWaitingReplies();
      const sent = asked("POST", new RegExp(`^/${cid}/comments$`));
      assert.equal(sent.length, 1);
      assert.equal(sent[0].body.message, c.reply);
      const after = await M.Comment.findById(c._id).lean();
      assert.deepEqual([after.status, after.replyId, after.error], ["replied", `${s.page.accountId}_post32_r1`, ""]);
      // FR-COM-AR-05: a public reply never holds a phone number or an order number
      await assert.rejects(engine.postPublicReply(shop2, await M.Comment.findById(c._id), "Call 01712345678"), /can't hold a phone number/);
    });
  } finally { await dropShop2(); }
});

test("chat: two products asked about, then \"I want both of them. 10 each.\": both lines in the order, the cart and the summary, totals by code", { timeout: 120000 }, async () => {
  const s = await chatShop();
  try {
    await runTenant(shop2, async () => {
      const mk = (name, price) => M.Product.create({ organizationId: shop2, name, price, mainCategory: "Health & Wellness", variants: [{ name: "Default", sku: `${name}-${shop2}`, onHand: 100, available: 100 }] });
      await mk("BS 55 Illuminated Cosmetic Mirror", 2286);
      await mk("KS 59 Domestic Scale", 4572);
      const conv = new M.Conversation({ organizationId: shop2, psid: `psid${Date.now()}`, channel: "Messenger", pageId: s.page.accountId, customerName: "Ahnaf", lastCustomerAt: new Date(),
        draft: { items: [], status: "collecting", version: 1, name: "Ahnaf", phone: "01725315443", address: "House 5, Road 3, Mirpur 10, Dhaka", district: "Dhaka" } });
      await conv.save();
      const a = await say(conv, "How much is the BS 55 Illuminated Cosmetic Mirror?");
      assert.match(a.join(" | "), /৳2,286/);
      const b = await say(conv, "And the KS 59 Domestic Scale price?");
      assert.match(b.join(" | "), /৳4,572/);
      const saved = await M.Conversation.findById(conv._id).lean();
      assert.equal(saved.recentProductIds.length >= 2, true, JSON.stringify(saved.recentProductIds));
      const c = await say(conv, "I want both of them. 10 each.");
      const card = c.find((x) => /^🧾/u.test(x)) || "";
      assert.match(card, /KS 59 Domestic Scale: 10 × ৳4,572 = ৳45,720/, c.join(" | "));
      assert.match(card, /BS 55 Illuminated Cosmetic Mirror: 10 × ৳2,286 = ৳22,860/);
      assert.match(card, /\(20 pcs\): ৳68,580/);
      const after = await M.Conversation.findById(conv._id).lean();
      assert.deepEqual(after.draft.items.map((i) => `${i.name} × ${i.qty}`).sort(), ["BS 55 Illuminated Cosmetic Mirror × 10", "KS 59 Domestic Scale × 10"]);
      const cart = await M.Cart.findOne({ organizationId: shop2, conversationId: conv._id, status: "open" }).lean();
      assert.equal(cart.subtotal, 68580, "the cart has both lines too");
    });
  } finally { await dropShop2(); }
});

test("comment \"inbox e order korbo\": one private reply (shop setting on); an order the customer is building in Messenger stays as it is", { timeout: 60000 }, async () => {
  const s = await chatShop();
  try {
    await runTenant(shop2, async () => {
      const engine = require("../src/services/comments");
      const psid = `psid${Date.now()}`;
      // the customer already has an order waiting for Confirm in Messenger
      const conv = await M.Conversation.create({ organizationId: shop2, psid, channel: "Messenger", pageId: s.page.accountId, customerName: "Ahnaf", lastCustomerAt: new Date(), lastProductIds: [String(s.shield._id)],
        draft: { items: [{ productId: String(s.shield._id), variantId: String(s.shield.variants[0]._id), name: "Medical Face Shield", variantName: "", qty: 10, price: 792, available: 100, variantCount: 1 }], status: "awaiting_confirm", version: 3, name: "Ahnaf", phone: "01725315443", address: "233 Model School Rd", district: "Gopalganj", zone: { name: "Outside Dhaka", fee: 130 } } });
      const cid = `${s.page.accountId}_post32_o${Date.now()}`;
      calls.length = 0;
      on("POST", new RegExp(`^/${s.page.accountId}/messages$`), (call) => (call.body?.recipient?.comment_id ? { recipient_id: psid, message_id: "m1" } : { message_id: "m2" }));
      const c = await engine.handleNewComment(shop2, { pageId: s.page.accountId, commentId: cid, postId: `${s.page.accountId}_post32`, fromName: "Ahnaf Khan", message: "Inbox e order korbo" });
      assert.equal(c.category, "order");
      assert.equal(c.dmSent, true);
      assert.deepEqual(asked("POST", /\/messages$/).map((x) => x.body.recipient), [{ comment_id: cid }], "exactly one private reply, to the comment");
      assert.match(c.reply, /KS 32 Kitchen Scale er dam ৳1,858/, "the public reply still answers");
      const after = await M.Conversation.findById(conv._id).lean();
      assert.deepEqual([after.draft.status, after.draft.items.map((i) => `${i.name} × ${i.qty}`), after.lastProductIds], ["awaiting_confirm", ["Medical Face Shield × 10"], [String(s.shield._id)]], "the comment changed nothing of the open order");
      // with "Message buyers privately" off: no private reply at all
      await runSystem(() => M.Organization.updateOne({ _id: shop2 }, { $set: { "comments.sendDm": false } }));
      calls.length = 0;
      const c2 = await engine.handleNewComment(shop2, { pageId: s.page.accountId, commentId: `${cid}2`, postId: `${s.page.accountId}_post32`, fromName: "Rina", message: "order korbo" });
      assert.deepEqual([c2.dmSent, asked("POST", /\/messages$/).length], [false, 0]);
      assert.match(c2.reply, /Order korte Page e message korun|Page e message korun/);
      // Meta refuses the reply: the reason and what to do are kept on the comment
      on("POST", new RegExp(`^/${cid}2/comments$`), () => ({ error: { code: 200, message: "(#200) Permissions error" } }));
      await M.Comment.updateOne({ _id: c2._id }, { $set: { replySendAt: new Date(Date.now() - 1000) } });
      await engine.sendWaitingReplies();
      const failed = await M.Comment.findById(c2._id).lean();
      assert.equal(failed.status, "failed");
      assert.match(failed.error, /Reply under the comment failed: \(#200\) Permissions error → .*pages_manage_engagement/);
    });
  } finally { await dropShop2(); }
});

test("chat: an order waiting for Confirm is not looped for \"kiki product ase? Gaming product ase ki na?\"; cancel and another product keep chat and sidebar in step", { timeout: 120000 }, async () => {
  const s = await chatShop();
  try {
    await runTenant(shop2, async () => {
      // the customer's details are known (as after an earlier order): the item alone completes the order, by rules
      const conv = new M.Conversation({ organizationId: shop2, psid: `psid${Date.now()}`, channel: "Messenger", pageId: s.page.accountId, customerName: "Ahnaf", lastCustomerAt: new Date(),
        draft: { items: [], status: "collecting", version: 1, name: "Ahnaf", phone: "01725315443", address: "233, Model School Rd, Gopalganj Sadar", district: "Gopalganj", zone: { name: "Outside Dhaka", fee: 130 } } });
      await conv.save();
      const card = await say(conv, "Ami 10 ta Medical Face Shield order korte chai");
      assert.ok(card.some((t) => /^🧾/u.test(t) && /Medical Face Shield: 10 × ৳792 = ৳7,920/.test(t)), card.join(" | "));
      assert.equal(conv.draft.status, "awaiting_confirm");

      // the question comes first, from the database: no Gaming product (honest), what the shop has, real prices; one line about the order
      const a = await say(conv, "R o kiki product ase apnader? Kono Gaming Product ase ki na?");
      assert.equal(a.length, 1, a.join(" | "));
      assert.match(a[0], /kono Gaming product nei/i);
      assert.match(a[0], /Health & Wellness: 2 ta product/);
      assert.match(a[0], /Kitchen & Appliances: 1 ta product/);
      assert.match(a[0], /KS 32 Kitchen Scale: ৳1,858/);
      assert.match(a[0], /Medical Face Shield × 10\) ekhono confirm er opekkhay/);
      assert.doesNotMatch(a[0], /🧾|Order summary/, "the summary card is not sent again");
      assert.equal(conv.draft.status, "awaiting_confirm", "the order still waits for Confirm");
      assert.equal(conv.messages.filter((m) => /^🧾/u.test(m.text || "")).length, 1, "one summary card in the whole chat");

      // the same order again: no second identical card, one line with the buttons
      const again = await say(conv, "Ami 10 ta Medical Face Shield order korte chai");
      assert.ok(!again.some((t) => /^🧾/u.test(t)), again.join(" | "));
      assert.equal(conv.messages.filter((m) => /^🧾/u.test(m.text || "")).length, 1);

      // another product while one waits (PREVIOUS_ORDER_GUARD): previous / new / both is asked, nothing replaced yet
      const ask = await say(conv, "Ami 10 ta KS 32 Kitchen Scale order korte chai");
      assert.match(ask.join(" | "), /Medical Face Shield: 10 × ৳792 = ৳7,920[\s\S]*KS 32 Kitchen Scale: 10 × ৳1,858 = ৳18,580[\s\S]*duita eksathe/i);
      assert.deepEqual(conv.draft.items.map((i) => i.name), ["Medical Face Shield"]);
      // the new order instead: chat card and sidebar (conv.draft) name the same item
      const sw = await say(conv, "Notun order");
      const card2 = sw.find((t) => /^🧾/u.test(t));
      assert.match(card2 || "", /KS 32 Kitchen Scale: 10 × ৳1,858 = ৳18,580/);
      assert.deepEqual(conv.draft.items.map((i) => `${i.name} × ${i.qty}`), ["KS 32 Kitchen Scale × 10"]);
      assert.doesNotMatch(card2, /Medical Face Shield/);
      const cart = await M.Cart.findOne({ organizationId: shop2, conversationId: conv._id, status: "open" }).lean();
      assert.deepEqual(cart.items.map((i) => i.name), ["KS 32 Kitchen Scale"], "the cart follows the chat");

      // cancel: draft, sidebar and cart are empty; the next question is not about the old order
      const cx = await say(conv, "bad din");
      assert.match(cx[0], /KS 32 Kitchen Scale × 10\) batil korlam/);
      assert.deepEqual([conv.draft.items.length, conv.draft.status, conv.draft.phone], [0, "collecting", "01725315443"], "the details stay for a next order");
      assert.equal(await M.Cart.countDocuments({ organizationId: shop2, conversationId: conv._id, status: "open" }), 0);
      const q = await say(conv, "Kitchen er ki ki product ase?");
      assert.match(q[0], /Kitchen & Appliances e 1 ta product stock e ache:\n• KS 32 Kitchen Scale: ৳1,858/);
      assert.doesNotMatch(q.join(" "), /confirm er opekkhay|🧾/);

      // "notun kore order korbo": dropped (nothing open now) -> which product, with real prices
      await say(conv, "Ami 2 ta BY 80 Baby Weight Scale nibo");
      const re = await say(conv, "notun kore order korbo");
      assert.match(re.join(" | "), /batil korlam/);
      assert.match(re.join(" | "), /Kon product ta order korte chan\?/);
      assert.equal(conv.draft.items.length, 0);
    });
  } finally { await dropShop2(); }
});

test("chat: after an order was placed, \"kiki product ase?\" gets the catalogue and the old order is not made again", { timeout: 120000 }, async () => {
  const s = await chatShop();
  try {
    await runTenant(shop2, async () => {
      const conv = new M.Conversation({ organizationId: shop2, psid: `psid${Date.now()}`, channel: "Messenger", pageId: s.page.accountId, customerName: "Ahnaf", lastCustomerAt: new Date(), lastOrderNo: "ORD-1",
        draft: { items: [{ productId: String(s.shield._id), variantId: String(s.shield.variants[0]._id), name: "Medical Face Shield", variantName: "", qty: 10, price: 792, available: 100, variantCount: 1 }], status: "placed", orderNo: "ORD-1", version: 5, name: "Ahnaf", phone: "01725315443", address: "233 Model School Rd", district: "Gopalganj", zone: { name: "Outside Dhaka", fee: 130 } } });
      await conv.save();
      const a = await say(conv, "Apnader kase kiki product ase? Kono gaming Product ase?");
      assert.equal(a.length, 1, a.join(" | "));
      assert.match(a[0], /kono Gaming product nei/i);
      assert.doesNotMatch(a[0], /🧾|summary/i);
      assert.deepEqual([conv.draft.status, conv.draft.orderNo], ["placed", "ORD-1"], "the placed order's record is kept as it was");
      assert.equal(conv.messages.at(-1).meta?.via, "database", "answered from the database, no model");
    });
  } finally { await dropShop2(); }
});

test("chat: the customer's details for an open order are taken by rules (no model), then the summary card once", { timeout: 60000 }, async () => {
  const s = await chatShop();
  try {
    await runTenant(shop2, async () => {
      const conv = new M.Conversation({ organizationId: shop2, psid: `psid${Date.now()}`, channel: "Messenger", pageId: s.page.accountId, customerName: "Ahnaf", lastCustomerAt: new Date() });
      await conv.save();
      const first = await say(conv, "Ami 10 ta Medical Face Shield order korte chai");
      assert.match(first[0], /Medical Face Shield: 10 × ৳792 = ৳7,920/);
      const t0 = Date.now();
      const next = await say(conv, "Amar nam Ahnaf, phone 01725315443, thikana: 233 Model School Rd, Gopalganj Sadar, Gopalganj");
      assert.ok(Date.now() - t0 < 15000, "no model turn");
      assert.ok(next.some((t) => /^🧾/u.test(t) && /Medical Face Shield: 10 × ৳792 = ৳7,920/.test(t) && /01725315443/.test(t)), next.join(" | "));
      assert.deepEqual([conv.draft.status, conv.draft.name, conv.draft.phone, conv.draft.district], ["awaiting_confirm", "Ahnaf", "01725315443", "Gopalganj"]);
      assert.ok(conv.messages.filter((m) => m.from === "ai").every((m) => m.meta?.via !== "model"));
      // another product with options while this one waits for Confirm: its option is asked, and the order is no longer
      // "waiting for Confirm" (a Confirm now must not place an order without the option)
      const sw = await say(conv, "Ami 1 ta Kids Frock order korte chai");
      assert.match(sw.join(" | "), /Kids Frock er kon option ta niben\?/);
      assert.deepEqual([conv.draft.status, conv.draft.items.map((i) => i.name)], ["collecting", ["Kids Frock"]]);
      const pick = await say(conv, "Blue");
      assert.ok(pick.some((x) => /^🧾/u.test(x) && /Kids Frock \(Blue\): 1 × ৳780 = ৳780/.test(x)), pick.join(" | "));
      assert.equal(conv.draft.status, "awaiting_confirm");
    });
  } finally { await dropShop2(); }
});
