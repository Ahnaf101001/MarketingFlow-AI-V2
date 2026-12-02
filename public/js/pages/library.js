// Creative library: files with rights and approval (search, tags, filters, versions), designs made from templates, sizes;
// and the variants of ad texts and designs that wait for a decision.
import { card, tabs, resource, head, btn, ask, state, get, post, put, esc, toast, onAction, upload, can, pill, t, options, when, table, openModal, empty, num } from "../kit.js";
import { debounce } from "../ui.js";

export const render = (root, p) => tabs(root, [["assets", "Library", assets], ["make", "Make a design", make], ["templates", "Templates", templates], ["sizes", "Sizes", sizes]], p.tab);

const file = (a) => (a.kind === "image" ? `<img loading="lazy" alt="${esc(a.name)}" src="/api/creative/assets/${a._id}/file">` : `<video controls preload="none" src="/api/creative/assets/${a._id}/file"></video>`);
const info = (a) => `${a.width || "?"}×${a.height || "?"} · v${a.version}${a.durationSec ? ` · ${a.durationSec}s` : ""}`;
const PLATFORMS = ["Facebook", "Instagram", "WhatsApp", "Website"];

async function assets(box) {
  const f = { q: "", tag: "", brandId: "", campaignId: "", productId: "", platform: "", approval: "", kind: "", archived: "" };
  const [meta, products] = await Promise.all([get("/api/content/filters").catch(() => ({ brands: [], campaigns: [] })), get("/api/products").catch(() => [])]);
  let rows = [], all = [];
  const load = async () => { const q = new URLSearchParams(Object.entries(f).filter(([k, v]) => v && k !== "tag")); rows = await get(`/api/creative/assets?${q}`); if (!all.length || !q.size) all = rows; };
  const cards = () => {
    const list = f.tag ? rows.filter((a) => a.tags.includes(f.tag)) : rows, old = new Set(list.map((a) => a.parentId).filter(Boolean));
    return list.filter((a) => !old.has(a._id)).map((a) => `<div class="card kit-asset">${file(a)}<b>${esc(a.name)}</b><div class="small muted">${info(a)}</div><div>${state(a.approval)} ${a.problems.map((x) => pill(x, "yellow")).join(" ")}</div><div class="small">${a.tags.map((x) => `<button type="button" class="link" data-action="tag" data-tag="${esc(x)}">#${esc(x)}</button>`).join(" ")}</div>
      <div class="row kit-actions mt">${a.approval !== "approved" && can("media.approve") ? btn("ok", "Approve", "sm", { id: a._id }) + btn("no", "Reject", "sm light", { id: a._id }) : ""}${can("media.edit") ? btn("rights", "Details", "sm light", { id: a._id }) : ""}${btn("versions", "Versions", "sm light", { id: a._id })}${a.kind === "image" && can("media.edit") ? btn("size", "Resize", "sm light", { id: a._id }) : ""}</div></div>`).join("") || `<div class="card">${empty(t("No files found"), t("Change the search or the filters"))}</div>`;
  };
  const tags = () => { const n = new Map(); for (const a of all) for (const x of a.tags) n.set(x, (n.get(x) || 0) + 1); return [...n].sort((a, b) => b[1] - a[1]).slice(0, 24); };
  const list = () => { box.querySelector("#grid").innerHTML = cards(); box.querySelector("#tags").innerHTML = tags().map(([x, n]) => `<button type="button" class="chip ${f.tag === x ? "on" : ""}" data-action="tag" data-tag="${esc(x)}">#${esc(x)}<span>${n}</span></button>`).join(""); };
  const draw = async () => { await load(); list(); };
  const sel = (k, label, l) => `<select data-k="${k}" aria-label="${esc(t(label))}">${options([["", t(label)], ...l], f[k])}</select>`;
  box.innerHTML = head("Library", "Files without approval, licence or with expired rights are never published", can("media.edit") ? btn("add", "Upload") : "") + `<input type="file" id="f" accept="image/png,image/jpeg,image/webp,video/mp4" hidden>
    <div class="filters"><input type="search" data-filter="q" data-k="q" placeholder="${esc(t("Search name or tag"))}">${sel("brandId", "All brands", meta.brands.map((b) => [b._id, b.name]))}${sel("campaignId", "All campaigns", meta.campaigns.map((c) => [c._id, c.name]))}${sel("productId", "All products", products.map((p) => [p._id, p.name]))}${sel("platform", "All platforms", PLATFORMS.map((x) => [x, x]))}${sel("approval", "All states", ["pending", "approved", "rejected"].map((x) => [x, t(x)]))}${sel("kind", "Photos and videos", [["image", t("Photos")], ["video", t("Videos")]])}${sel("archived", "In use", [["1", t("Archived")]])}</div><div class="chips" id="tags"></div><div class="kit-grid" id="grid"></div>`;
  const again = debounce(draw, 300);
  box.addEventListener("input", (e) => { if (e.target.dataset.k) { f[e.target.dataset.k] = e.target.value; again(); } });
  const fields = (a = {}) => [{ name: "brandId", label: "Brand", type: "select", options: [["", "–"], ...meta.brands.map((b) => [b._id, b.name])], half: true }, { name: "campaignId", label: "Campaign", type: "select", options: [["", "–"], ...meta.campaigns.map((c) => [c._id, c.name])], half: true }, { name: "productId", label: "Product", type: "select", options: [["", "–"], ...products.map((p) => [p._id, p.name])], half: true }, { name: "platform", label: "Platform", type: "select", options: [["", "–"], ...PLATFORMS.map((x) => [x, x])], half: true, value: a.platform }];
  const uploadForm = (picked, parent) => ask(parent ? `${t("New version of")} ${parent.name}` : "Upload", [{ name: "name", label: "Name", value: parent?.name || picked.name }, { name: "licence", label: "Licence (e.g. own photo, stock licence no.)", required: true, value: parent?.rights?.licence }, { name: "owner", label: "Owner", half: true, value: parent?.rights?.owner }, { name: "consent", label: "Consent of people shown", half: true, value: parent?.rights?.consent }, { name: "expiresAt", label: "Rights end", type: "date", half: true }, ...fields(parent || {}), { name: "tags", label: "Tags (a, b)", value: (parent?.tags || []).join(", ") }], { values: parent ? { brandId: parent.brandId, campaignId: parent.campaignId, productId: parent.productId, platform: parent.platform } : {}, save: async (d) => { const r = await upload("/api/creative/assets", picked, { ...Object.fromEntries(Object.entries(d).filter(([, v]) => v)), ...(parent ? { parentId: parent._id } : {}) }); toast(r.duplicate ? t("This file is already in the library") : t(parent ? "New version saved: it waits for approval" : "Uploaded")); await draw(); } });
  let parent = null;
  box.querySelector("#f").onchange = (e) => { const x = e.target.files[0]; e.target.value = ""; if (x) uploadForm(x, parent); parent = null; };
  const row = (el) => rows.find((x) => x._id === el.dataset.id);
  onAction(box, {
    add: () => { parent = null; box.querySelector("#f").click(); },
    tag: (el) => { f.tag = f.tag === el.dataset.tag ? "" : el.dataset.tag; list(); },
    ok: async (el) => { await post(`/api/creative/assets/${el.dataset.id}/approval`, { approve: true }); await draw(); },
    no: async (el) => { await post(`/api/creative/assets/${el.dataset.id}/approval`, { approve: false }); await draw(); },
    rights: (el) => { const a = row(el); ask("Details", [{ name: "name", label: "Name" }, ...fields(), { name: "tags", label: "Tags", type: "list" }, { name: "rights.licence", label: "Licence" }, { name: "rights.owner", label: "Owner", half: true }, { name: "rights.consent", label: "Consent", half: true }, { name: "rights.expiresAt", label: "Rights end", type: "date" }, { name: "prohibited", label: "Never use this file", type: "check" }, { name: "archived", label: "Archive", type: "check" }], { values: a, save: async (d) => { const same = ["licence", "owner", "consent"].every((k) => (d.rights[k] || "") === (a.rights?.[k] || "")) && (d.rights.expiresAt || "") === String(a.rights?.expiresAt || "").slice(0, 10); if (same) delete d.rights; await put(`/api/creative/assets/${a._id}`, d); await draw(); } }); },
    versions: async (el) => {
      const a = row(el), tree = await get(`/api/creative/assets/${a._id}/versions`);
      const body = openModal({ title: `${a.name} · ${t("Versions")}`, wide: true, buttons: [], body: `${can("media.edit") ? `<button type="button" class="btn sm" data-action="newVersion">+ ${t("Upload a new version")}</button>` : ""}<div class="kit-grid">${tree.map((v) => `<div class="card kit-asset">${file(v)}<b>v${v.version}</b> ${state(v.approval)}<div class="small muted">${info(v)} · ${when(v.createdAt)}${v.approvedBy ? ` · ${esc(v.approvedBy)}` : ""}</div></div>`).join("")}</div>` });
      onAction(body, { newVersion: () => { parent = tree[0]; box.querySelector("#f").click(); } });
    },
    size: async (el) => { const { presets, formats } = await get("/api/creative/presets"); ask("Resize", [{ name: "preset", label: "Size", type: "select", options: [["keep", t("Keep the size (only the file format)")], ...Object.entries(presets).map(([k, v]) => [k, `${v.name} ${v.width}×${v.height}`])] }, { name: "format", label: "File format", type: "select", options: formats, half: true, value: "jpeg" }, { name: "mode", label: "How", type: "select", options: [["cover", t("Crop to fill")], ["contain", t("Fit inside")]], half: true }, { name: "focusX", label: "Focus from left %", type: "number", value: 50, half: true }, { name: "focusY", label: "Focus from top %", type: "number", value: 50, half: true }], { save: async (d) => { await post(`/api/creative/assets/${el.dataset.id}/resize`, d); await draw(); } }); },
  });
  await draw();
}

async function make(box) {
  const [{ presets, templates: list }, products, library] = await Promise.all([get("/api/creative/presets"), get("/api/products").catch(() => []), get("/api/creative/assets").catch(() => [])]);
  box.innerHTML = head("Make a design", "Made from templates with your photos, colours and catalogue prices. No AI image service is used.", btn("go", "Make a design")) + card("Sizes", `<div class="kit-sizes">${Object.values(presets).map((v) => `<div><i style="aspect-ratio:${v.width}/${v.height}"></i><b>${esc(v.name)}</b><small class="muted">${v.width}×${v.height}</small></div>`).join("")}</div>`) + `<div id="out" class="kit-grid">${library.filter((a) => a.tags?.includes("design")).slice(0, 12).map((a) => `<div class="card kit-asset"><img loading="lazy" alt="${esc(a.name)}" src="/api/creative/assets/${a._id}/file"><b>${esc(a.name)}</b><div class="small muted">${a.width}×${a.height}</div></div>`).join("")}</div>`;
  onAction(box, { go: () => ask("Make a design", [{ name: "templateKey", label: "Template", type: "select", options: list.map((x) => [x.key, x.name]) }, { name: "presets", label: "Sizes", type: "multi", options: Object.entries(presets).map(([k, v]) => [k, v.name]), value: ["square"] }, { name: "productId", label: "Product (its price and photo)", type: "select", options: [["", "–"], ...products.map((p) => [p._id, p.name])] }, { name: "photo", label: "Photo", type: "select", options: [["", "–"], ...library.filter((a) => a.kind === "image").map((a) => [a._id, a.name])] }, { name: "copy.headline", label: "Headline" }, { name: "copy.details", label: "Details" }, { name: "copy.badge", label: "Badge", half: true }, { name: "copy.cta", label: "Call to action", half: true }, { name: "hypothesis", label: "Test hypothesis (optional)" }], { label: "Make", save: async (d) => { const r = await post("/api/creative/make", d); box.querySelector("#out").innerHTML = r.map((v) => `<div class="card kit-asset"><img alt="${esc(v.label)}" src="/api/creative/assets/${v.assetId}/file"><b>${esc(v.label)}</b><div class="small muted">${v.width}×${v.height}</div></div>`).join(""); toast("Saved in the library (waits for approval)"); } }) });
}

const templates = (box) => resource(box, { title: "Design templates", sub: "SVG with {{text:…}} and {{image:…}} places. Scripts and outside links are refused.", api: "/api/creative/templates", perm: "media.edit", wide: true, columns: [["Name", (r) => esc(r.name)], ["Key", (r) => esc(r.key)], ["Places", (r) => esc(r.slots.join(", "))]], fields: [{ name: "key", label: "Key", required: true }, { name: "name", label: "Name", required: true }, { name: "slots", label: "Places", type: "list" }, { name: "svg", label: "SVG", type: "textarea", rows: 12, required: true }] });

// Own sizes next to the built-in ones
async function sizes(box) {
  const { presets } = await get("/api/creative/presets");
  await resource(box, { title: "Sizes", sub: "Your own sizes, next to the built-in ones. The safe area stays free of buttons and text.", api: "/api/creative/sizes", perm: "media.edit", columns: [["Name", (r) => `<b>${esc(r.name)}</b> <code>${esc(r.key)}</code>`], ["Size", (r) => `${r.width}×${r.height}`], ["Safe area", (r) => `${r.safeTop}% / ${r.safeBottom}%`], ["Format", (r) => esc(r.format)], ["On", (r) => (r.active ? "✓" : "–")]], fields: [{ name: "key", label: "Key (small letters)", required: true, half: true }, { name: "name", label: "Name", required: true, half: true }, { name: "width", label: "Width", type: "number", value: 1080, half: true }, { name: "height", label: "Height", type: "number", value: 1080, half: true }, { name: "safeTop", label: "Free at the top %", type: "number", value: 5, half: true }, { name: "safeBottom", label: "Free at the bottom %", type: "number", value: 5, half: true }, { name: "format", label: "File format", type: "select", options: ["png", "jpeg", "webp"], half: true }, { name: "active", label: "In use", type: "check", value: true }] });
  box.insertAdjacentHTML("beforeend", card("Built in", table([["Name", (r) => esc(r[1].name)], ["Size", (r) => `${r[1].width}×${r[1].height}`], ["Safe area", (r) => `${r[1].safe.top}% / ${r[1].safe.bottom}%`]], Object.entries(presets).filter(([, v]) => !v.own))));
}

// Ad texts and designs to test against each other. Every one is approved or rejected by a person (FR-MKT-CRE-06)
export async function variants(root) {
  let filter = "", rows = [];
  const draw = async () => {
    rows = await get(`/api/creative/variants${filter ? `?approval=${filter}` : ""}`);
    const groups = new Map();
    for (const r of rows) { const k = r.group || t("Single designs"); groups.set(k, [...(groups.get(k) || []), r]); }
    const n = (s) => rows.filter((r) => r.approval === s).length;
    root.innerHTML = head("Variants", "Texts and designs to test against each other. Only approved ones are used.", can("ai.use") ? btn("add", "✨ New variants") : "") +
      `<div class="chips">${[["", "All"], ["pending", "Waiting"], ["approved", "Approved"], ["rejected", "Rejected"]].map(([k, l]) => `<button type="button" class="chip ${filter === k ? "on" : ""}" data-action="filter" data-k="${k}">${t(l)}${filter ? "" : `<span>${k ? n(k) : rows.length}</span>`}</button>`).join("")}</div>` +
      ([...groups].map(([g, list]) => card(g, `${list.find((r) => r.hypothesis) ? `<p class="sub">${t("Hypothesis")}: ${esc(list.find((r) => r.hypothesis).hypothesis)}</p>` : ""}<div class="kit-grid">${list.map((r) => `<div class="card kit-asset">${r.assetId ? `<img loading="lazy" alt="${esc(r.label)}" src="/api/creative/assets/${r.assetId}/file">` : ""}<div class="row between"><b>${esc(r.label)}</b>${state(r.approval)}</div>${r.kind === "copy" ? `<div class="kit-pre">${esc(r.copy?.primaryText || "")}</div><div class="small"><b>${esc(r.copy?.headline || "")}</b> · ${esc(r.copy?.description || "")} · ${esc(r.copy?.cta || "")}</div>` : `<div class="small muted">${r.width}×${r.height}</div>`}${r.approvedBy ? `<div class="small muted">${esc(r.approvedBy)} · ${when(r.approvedAt)}${r.note ? ` · ${esc(r.note)}` : ""}</div>` : ""}${can("media.approve") && r.approval === "pending" ? `<div class="row kit-actions mt">${btn("yes", "Approve", "sm", { id: r._id })}${btn("no", "Reject", "sm light", { id: r._id })}</div>` : ""}</div>`).join("")}</div>`)).join("") || card("", empty(t("No variants yet"), t("Make some, or approve a content brief"))));
  };
  onAction(root, {
    filter: (el) => { filter = el.dataset.k; return draw(); },
    yes: async (el) => { await post(`/api/creative/variants/${el.dataset.id}/decide`, { approve: true }); await draw(); },
    no: (el) => ask("Reject", [{ name: "note", label: "Why", required: true }], { label: "Reject", save: async (d) => { await post(`/api/creative/variants/${el.dataset.id}/decide`, { approve: false, note: d.note }); await draw(); } }),
    add: async () => {
      const [products, meta, p] = await Promise.all([get("/api/products").catch(() => []), get("/api/content/filters").catch(() => ({ campaigns: [], brands: [] })), get("/api/creative/presets")]);
      ask("New variants", [{ name: "label", label: "Name of the test", required: true }, { name: "productIds", label: "Product", type: "select", options: products.map((x) => [x._id, x.name]), required: true }, { name: "campaignId", label: "Campaign", type: "select", options: [["", "–"], ...meta.campaigns.map((c) => [c._id, c.name])], half: true }, { name: "language", label: "Language", type: "select", options: [["bn", "বাংলা"], ["en", "English"], ["banglish", "Banglish"]], half: true }, { name: "hypothesis", label: "Hypothesis (what do you want to learn?)", type: "textarea", rows: 2 }, { name: "templates", label: "Designs as well (none = texts only)", type: "multi", options: p.templates.map((x) => [x.key, x.name]) }, { name: "presets", label: "Sizes", type: "multi", options: Object.entries(p.presets).map(([k, v]) => [k, v.name]), value: ["square"] }], { label: "Make", save: async (d) => { const r = await post("/api/creative/variants/generate", { ...d, productIds: [d.productIds], presets: d.templates.length ? d.presets : [], mode: "ai" }); toast(`${num(r.variants.length)} ${t("variants wait for approval")}`); filter = ""; await draw(); } });
    },
  });
  await draw();
}
export { t };
