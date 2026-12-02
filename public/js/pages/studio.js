// AI Content Studio: captions, ads, scripts, rewrites, translations; strategy, briefs and the content plan
import { tabs, resource, head, card, btn, ask, form, readFields, state, when, get, post, put, esc, toast, onAction, table, can, pill, t, kv, num } from "../kit.js";
import { readForm } from "../ui.js";

const KINDS = [["caption", "Post caption"], ["ad", "Ad copy (3 variants)"], ["script", "Reel / video script"], ["product", "Product description"], ["rewrite", "Rewrite"], ["translate", "Translate"]];
const LANG = [["bn", "বাংলা"], ["en", "English"], ["banglish", "Banglish"]];

export const render = (root, p) => tabs(root, [["write", "Write", write], ["plan", "Plan", plan], ["trends", "Trends", trends], ["briefs", "Briefs", briefs], ["strategy", "Strategy", strategy], ["texts", "All texts", texts]], p.tab);

function show(d) {
  const x = d.data;
  const block = (label, v) => (v ? `<div class="mt"><small class="muted">${esc(label)}</small><div class="kit-pre">${esc(v)}</div></div>` : "");
  const body = x.variants ? x.variants.map((v) => `<div class="box mt"><b>${esc(v.label)}</b>${block("Text", v.primaryText)}${block("Headline", v.headline)}${block("Description", v.description)}${block("Button", v.cta)}</div>`).join("") + block("Landing page", x.landingCopy)
    : x.scenes ? block("Hook", x.hook) + table([["Sec", (s) => s.seconds], ["Shot", (s) => esc(s.shot)], ["On screen", (s) => esc(s.onScreen)], ["Voice-over", (s) => esc(s.voiceOver)]], x.scenes) + block("CTA", x.cta)
      : block("Headline", x.headline) + block("Text", x.caption || x.text || x.description) + block("Short", x.shortCopy) + block("CTA", x.cta) + block("Hashtags", (x.hashtags || []).join(" ")) + block("First comment", x.firstComment) + block("Points", (x.bullets || []).join("\n"));
  return card("", `<div class="row between"><div>${pill(d.degraded ? t("template (AI not used)") : d.source === "library" ? t("from your library · free") : d.model, d.degraded ? "yellow" : d.source === "library" ? "green" : "blue")} ${d.cached ? pill("from cache · free", "green") : ""} ${d.needsReview ? pill("needs review", "red") : ""}</div><div class="row">${btn("again", d.source === "library" ? "Write with AI instead" : "New version", "sm light")}${btn("draft", "Make a post", "sm", { id: d.id })}</div></div>
    ${d.flags.length ? `<div class="note mt">${d.flags.map((f) => `${f.level === "block" ? "⛔" : "⚠️"} ${esc(f.check)}: ${esc(f.detail)}`).join("<br>")}${d.needsReview && can("content.approve") ? `<div class="mt">${btn("reviewed", "I checked it", "sm light", { id: d.id })}</div>` : ""}</div>` : ""}
    ${d.missing.length ? `<div class="note mt">❓ ${d.missing.map(esc).join("<br>")}</div>` : ""}${body}<p class="small muted mt">${t("Sources")}: ${esc(d.sources.join(", "))}</p>`);
}

const textOf = (r) => (r.text.caption || r.text.text || r.text.hook || r.text.description || r.text.variants?.[0]?.primaryText || "").slice(0, 140);

async function write(box) {
  const [products, offers, brands] = await Promise.all([get("/api/products").catch(() => []), get("/api/brand/offers").catch(() => []), get("/api/brand/brands").catch(() => [])]);
  const fields = [{ name: "kind", label: "What", type: "select", options: KINDS, half: true, nullable: false }, { name: "platform", label: "Platform", type: "select", options: ["Facebook", "Instagram"], half: true, nullable: false }, { name: "language", label: "Language", type: "select", options: LANG, half: true, nullable: false }, { name: "length", label: "Length", type: "select", options: ["short", "medium", "long"], value: "medium", half: true, nullable: false }, { name: "brandId", label: "Brand", type: "select", options: brands.map((b) => [b._id, b.name]), half: true }, { name: "offerId", label: "Approved offer", type: "select", options: [["", "–"], ...offers.filter((o) => o.status === "approved").map((o) => [o._id, o.name])], half: true }, { name: "productIds", label: "Products", type: "multi", options: products.slice(0, 60).map((x) => [x._id, x.name]) }, { name: "topic", label: "About", placeholder: "e.g. winter collection arrived" }, { name: "goal", label: "Goal", half: true }, { name: "cta", label: "Call to action", half: true }, { name: "tone", label: "Tone", half: true }, { name: "instruction", label: "Rewrite instruction", half: true }, { name: "text", label: "Text to rewrite / translate", type: "textarea", rows: 3 }];
  box.innerHTML = head("AI Content Studio", "Only your approved products, prices and offers are used. Nothing is invented.") + `<div class="split">${card("", `<form>${form(fields)}<button class="btn full mt" data-action="go">✨ ${t("Generate")}</button></form>`)}<div id="out"></div></div>`;
  let last;
  const out = box.querySelector("#out");
  // until something new is written: the latest texts
  const recent = await get("/api/marketing/variants").catch(() => []);
  if (recent.length) out.innerHTML = card("Latest texts", table([["When", (r) => when(r.createdAt)], ["Kind", (r) => `${esc(r.kind)}<div class="small muted">${esc(r.platform)} · ${esc(r.language)}</div>`], ["Text", (r) => `<span class="clip">${esc(textOf(r))}</span>`], ["Model", (r) => esc(r.model)]], recent.slice(0, 8)));
  const go = async (fresh) => {
    const input = { ...readFields(readForm(box.querySelector("form")), fields), fresh };
    out.innerHTML = card("", `<span class="spin"></span> ${t("The self-hosted AI is writing…")}`);
    try { last = await post("/api/marketing/generate", input); out.innerHTML = show(last); } catch (e) { out.innerHTML = ""; throw e; }
  };
  onAction(box, { go: () => go(false), again: () => go(true), draft: async (el) => { await post(`/api/marketing/variants/${el.dataset.id}/draft`); toast("Draft made: see Posts"); location.hash = "content"; }, reviewed: async (el) => { await post(`/api/marketing/variants/${el.dataset.id}/review`); last.needsReview = false; out.innerHTML = show(last); } });
}

async function plan(box) {
  const draw = async () => {
    const [rows, campaigns] = await Promise.all([get("/api/marketing/ideas"), get("/api/content/filters").then((m) => m.campaigns || []).catch(() => [])]);
    const cname = (id) => campaigns.find((c) => c._id === id)?.name || "–", copts = [["", "– No campaign –"], ...campaigns.map((c) => [c._id, c.name])];
    box.innerHTML = head("Content plan", "Ideas for the next days, from your goal, pillars and products", btn("make", "✨ Plan with AI")) + card("", table([["Date", (r) => when(r.date)], ["Idea", (r) => `<b>${esc(r.topic)}</b><div class="small muted">${esc(r.hook)}</div>${r.overlap ? `<div class="small">⚠️ similar to "${esc(r.overlap.with)}"</div>` : ""}`], ["Format", (r) => esc(r.format)], ["Stage", (r) => esc(r.funnel)], ["Pillar", (r) => esc(r.pillar)], ["Campaign", (r) => esc(cname(r.campaignId))], ["Status", (r) => state(r.status)], ["", (r) => `<div class="row kit-actions">${r.contentId ? "" : btn("draft", "Draft", "sm", { id: r._id })}${btn("edit", "Edit", "sm light", { id: r._id })}${btn("copy", "Copy", "sm light", { id: r._id })}</div>`]], rows));
    onAction(box, {
      make: async () => { const products = await get("/api/products"); ask("Plan", [{ name: "from", label: "From", type: "date", half: true }, { name: "days", label: "Days", type: "number", value: 7, half: true }, { name: "perWeek", label: "Posts per week", type: "number", value: 5, half: true }, { name: "goal", label: "Goal", value: "sales", half: true }, { name: "campaignId", label: "Campaign", type: "select", options: copts, half: true }, { name: "language", label: "Language", type: "select", options: LANG, half: true }, { name: "platforms", label: "Platforms", type: "multi", options: ["Facebook", "Instagram"], value: ["Facebook"] }, { name: "productIds", label: "Products", type: "multi", options: products.slice(0, 40).map((x) => [x._id, x.name]) }], { label: "Plan", save: async (d) => { await post("/api/marketing/plan", d); await draw(); } }); },
      draft: async (el) => { await post(`/api/marketing/ideas/${el.dataset.id}/draft`); toast("Draft made"); await draw(); },
      copy: async (el) => { await post(`/api/marketing/ideas/${el.dataset.id}/duplicate`); await draw(); },
      edit: (el) => { const r = rows.find((x) => x._id === el.dataset.id); ask("Edit", [{ name: "date", label: "Date", type: "datetime" }, { name: "topic", label: "Topic" }, { name: "hook", label: "Hook" }, { name: "message", label: "Message", type: "textarea" }, { name: "cta", label: "CTA" }, { name: "direction", label: "Creative direction" }, { name: "campaignId", label: "Campaign", type: "select", options: copts }], { values: r, save: async (d) => { await put(`/api/marketing/ideas/${r._id}`, d); await draw(); } }); },
    });
  };
  await draw();
}

async function briefs(box) {
  const [products, offers] = await Promise.all([get("/api/products").catch(() => []), get("/api/brand/offers").catch(() => [])]);
  await resource(box, {
    title: "Content briefs", sub: "A saved brief starts the plan (WF-MKT-002); an approved one makes texts and designs (WF-MKT-003).", api: "/api/marketing/briefs", perm: "content.edit", wide: true,
    columns: [["Brief", (r) => `<b>${esc(r.title)}</b><div class="small muted">${esc(r.goal)}</div>`], ["Platforms", (r) => esc(r.platforms.join(", "))], ["Language", (r) => esc(r.language)], ["Status", (r) => state(r.status)]],
    fields: [{ name: "title", label: "Title", required: true }, { name: "goal", label: "Goal", half: true }, { name: "audience", label: "Audience", half: true }, { name: "platforms", label: "Platforms", type: "multi", options: ["Facebook", "Instagram"] }, { name: "productIds", label: "Products", type: "multi", options: products.slice(0, 40).map((x) => [x._id, x.name]) }, { name: "offerId", label: "Offer", type: "select", options: [["", "–"], ...offers.filter((o) => o.status === "approved").map((o) => [o._id, o.name])], half: true }, { name: "language", label: "Language", type: "select", options: LANG, half: true }, { name: "cta", label: "CTA", half: true }, { name: "tone", label: "Tone", half: true }, { name: "from", label: "From", type: "date", half: true }, { name: "to", label: "To", type: "date", half: true }],
    rowActions: (r) => (r.status === "draft" && can("content.approve") ? btn("ok", "Approve", "sm", { id: r._id }) : ""), actions: { ok: async (r, draw) => { await post(`/api/marketing/briefs/${r._id}/approve`); toast("Approved: texts are being written"); await draw(); } },
  });
}

async function strategy(box) {
  const draw = async () => {
    const rows = await get("/api/marketing/strategy");
    box.innerHTML = head("Marketing strategy", "Suggestions need a person before they count", btn("make", "✨ Suggest a strategy")) + rows.map((r) => card(`${r.title} · v${r.version}`, `<div class="row">${state(r.status)} <span class="small muted">${esc(r.source)} · ${when(r.createdAt)}</span> ${r.status === "draft" && can("content.approve") ? btn("adopt", "Adopt", "sm", { id: r._id }) : ""}</div>${kv(r.body)}`)).join("");
    onAction(box, { make: () => ask("Strategy", [{ name: "goal", label: "Goal", value: "grow sales" }, { name: "period", label: "Period", value: "3 months" }], { label: "Suggest", save: async (d) => { await post("/api/marketing/strategy", d); await draw(); } }), adopt: async (el) => { await post(`/api/marketing/strategy/${el.dataset.id}/adopt`); await draw(); } });
  };
  await draw();
}

async function texts(box) {
  const rows = await get("/api/marketing/variants");
  box.innerHTML = head("All texts") + card("", table([["When", (r) => when(r.createdAt)], ["Kind", (r) => `${esc(r.kind)} · ${esc(r.platform)} · ${esc(r.language)}`], ["Text", (r) => esc(textOf(r))], ["Model", (r) => esc(r.model)], ["Review", (r) => (r.needsReview ? pill("needs review", "red") : r.reviewedBy ? pill(`checked by ${r.reviewedBy}`, "green") : "")]], rows));
}

// Trending topics (SRS 7.3): rising words in your own chats and comments, products people ask about, coming occasions, public searches
async function trends(box) {
  const d = await get("/api/marketing/trends");
  const idea = (topic, why) => btn("idea", "+ Idea", "sm light", { topic, why });
  box.innerHTML = head("Trends", `${d.note} ${d.messages.recent} ${t("messages in the last 7 days")}.`) +
    card("Rising in your chats and comments", d.rising.length ? table([["Topic", (r) => `<b>${esc(r.topic)}</b>`], ["Last 7 days", (r) => num(r.mentions)], ["Per week before", (r) => r.before], ["Rise", (r) => `×${r.rise}`], ["", (r) => idea(r.topic, `×${r.rise} in customer messages`)]], d.rising) : `<p class="small muted">${t("Nothing is rising yet: it shows when customers write more about something than before.")}</p>`) +
    card("Products people ask about", d.products.length ? table([["Product", (r) => esc(r.name)], ["Mentions (7 days)", (r) => num(r.mentions)], ["", (r) => idea(r.name, `${r.mentions} mentions this week`)]], d.products) : `<p class="small muted">${t("No product was named in the last 7 days.")}</p>`) +
    card("Coming occasions", d.occasions.length ? table([["Occasion", (r) => esc(r.name)], ["Date", (r) => esc(r.date)], ["In days", (r) => num(r.inDays)], ["", (r) => idea(r.name, `in ${r.inDays} days`)]], d.occasions) : `<p class="small muted">${t("No occasion in the next 30 days.")}</p>`) +
    card("Public searches in Bangladesh", d.public?.rows?.length ? table([["Search", (r) => esc(r.topic)], ["Searches", (r) => esc(r.traffic || "–")], ["", (r) => idea(r.topic, "public trending search")]], d.public.rows) + `<p class="small muted">${t("Source")}: ${esc(d.public.source)} · ${d.public.capturedAt ? when(d.public.capturedAt) : ""}</p>` : `<p class="small muted">${t("Public trends could not be read right now")}${d.public?.error ? ` (${esc(d.public.error)})` : ""}.</p>`);
  onAction(box, { idea: async (el) => { await post("/api/marketing/trends/idea", { topic: el.dataset.topic, why: el.dataset.why }); toast("Added to the content plan"); } });
}
