// Inventory: one simple form for every kind of shop. The shop writes things in its own words:
//   Details  = "label: value" lines (Warranty: 1 year, Fabric: cotton, RAM: 8GB…) that the AI reads
//   Options  = what the customer picks (M / L, 8/128GB Black, 500g…), each with its own stock
//   Offer    = "10% off" or "৳100 off" until a date: the AI quotes the sale price and orders use it

import { get, post, put, del } from "../api.js";
import { show, ymdIn } from "../tz.js";
import { esc, taka, table, onAction, openModal, toast, options, dateTime, pill, confirmBox, liveSearch, empty, chips, moreMenu, icon } from "../ui.js";
import { pickPhoto, shrinkPhoto } from "../photo.js";
import { thumb } from "../mobile/kit.js";
import { optionSummary, sameStock } from "../options.js";
import { openBulkImport } from "./bulkImport.js";
import { can } from "../kit.js";

// show: "" all · "low" low stock · "offer" on offer · "archived"
// main / sub / format / platform / audience: the product-category tree (src/data/productCategories.js)
let filters = { q: "", show: "", main: "", sub: "", format: "", platform: "", audience: "", showEmpty: false };
let products = [];
let lowFromLink = false;
const closed = new Set(); // sections the person folded (kept while the page is open)
let TREE = null;
export const loadTree = async () => (TREE ||= await get("/api/products/categories").catch(() => ({ categories: [], facets: {} })));
const NOT_SORTED = "Not sorted";
const catOf = (name) => (TREE?.categories || []).find((c) => c.name === name);

export async function render(root, params) {
  // "Running low" on Home opens #inventory?low=1; that filter is for that visit only, so plain #inventory shows everything again
  if (params.low) { filters.show = "low"; lowFromLink = true; } else if (lowFromLink) { filters.show = ""; lowFromLink = false; }
  onAction(root, {
    add: () => productForm(null, () => draw(root)),
    offerAll: () => offerForAll(() => draw(root)),
    // popularity is counted in code from orders, chats and post engagement (services/productPopularity.js)
    popWhy: (el) => toast(el.dataset.why),
    popularity: async () => { const r = await post("/api/products/popularity/refresh", {}); toast(`Popularity counted: ${r.popular} most popular${r.trending ? `, ${r.trending} trending` : ""} (last ${r.settings.days} days)`); draw(root); },
    bulkImport: () => openBulkImport(() => draw(root)),
    edit: (el) => productForm(find(el), () => draw(root)),
    adjust: (el) => adjustForm(find(el), () => draw(root)),
    history: (el) => showHistory(find(el)),
    filter: (el) => { filters.show = el.dataset.value; lowFromLink = false; return draw(root); },
    main: (el) => { filters.main = el.dataset.value; filters.sub = filters.format = filters.platform = filters.audience = ""; return draw(root); },
    sub: (el) => { filters.sub = el.dataset.value; return draw(root); },
    facet: (el) => { filters[el.dataset.facet] = filters[el.dataset.facet] === el.dataset.value ? "" : el.dataset.value; return draw(root); },
    showEmpty: () => { filters.showEmpty = !filters.showEmpty; return draw(root); },
    expandAll: () => { closed.clear(); root.querySelectorAll("details.cat-sec").forEach((d) => (d.open = true)); },
    collapseAll: () => { root.querySelectorAll("details.cat-sec").forEach((d) => { d.open = false; closed.add(d.dataset.group); }); },
    archive: async (el) => { const back = filters.show === "archived"; await post(`/api/products/${el.dataset.id}/archive`, { archived: !back }); toast(back ? "Product is back in the shop" : "Product archived"); draw(root); },
    remove: async (el) => { if (!(await confirmBox("Delete this product for good?", "Delete"))) return; await del(`/api/products/${el.dataset.id}`); toast("Deleted"); draw(root); },
    // "Archive all" under All: the products this view shows (all of them, or the search / category picked)
    archiveAll: async () => {
      const filtered = !!(filters.q || filters.main || filters.sub || filters.format || filters.platform || filters.audience);
      const ids = products.map((p) => p._id), n = ids.length;
      if (!n) return;
      if (!(await confirmBox(`Archive all ${n} active product${n === 1 ? "" : "s"}${filtered ? " shown" : ""}? Customers and the AI will stop seeing them until restored.`, "Archive all"))) return;
      const r = await post("/api/products/bulk-archive", filtered ? { ids } : {});
      toast(`${r.archived} product${r.archived === 1 ? "" : "s"} archived. Restore any of them from Archived.`);
      draw(root);
    },
    // "Delete all" under Archived: products on orders or returns stay archived (old orders keep them)
    deleteAll: async () => {
      const c = await del("/api/products/archived?dryRun=1");
      if (!c.count) { toast("Nothing archived"); return draw(root); }
      const sure = await confirmBox(`Permanently delete all ${c.count} archived product${c.count === 1 ? "" : "s"}? This cannot be undone.${c.kept ? ` ${c.kept} of them ${c.kept === 1 ? "is" : "are"} on orders or returns and will stay archived, so those orders keep their details.` : ""}`, "Delete all");
      if (!sure) return;
      const r = await del("/api/products/archived");
      toast(`${r.deleted} product${r.deleted === 1 ? "" : "s"} deleted${r.kept ? `, ${r.kept} kept (on orders or returns)` : ""}`);
      draw(root);
    },
  });
  liveSearch(root, filters, () => draw(root));
  // folding a section is remembered for the next redraw ("toggle" doesn't bubble: listen while it goes down)
  root.addEventListener("toggle", (e) => { const d = e.target; if (!d.matches?.("details.cat-sec")) return; d.open ? closed.delete(d.dataset.group) : closed.add(d.dataset.group); }, true);
  await loadTree();
  await draw(root);
  if (params.add) productForm(null, () => draw(root));
}

const find = (el) => products.find((p) => p._id === el.dataset.id);

async function draw(root) {
  const archived = filters.show === "archived";
  const q = filters.q ? `q=${encodeURIComponent(filters.q)}` : "";
  const all = await get(`/api/products?${q}${archived ? "&archived=1" : ""}`);
  const show = { popular: (p) => p.isPopular, low: (p) => p.lowStock, offer: (p) => p.offerOn };
  const listed = show[filters.show] ? all.filter(show[filters.show]) : all; // search + All / Low stock / On offer / Archived
  const count = (k) => (archived ? null : all.filter(show[k]).length || null);
  const nothingYet = !all.length && !filters.q && !archived;
  const mainOf = (p) => p.mainCategory || NOT_SORTED;
  // a chosen category that has nothing in this view any more falls back to all
  if (filters.main && !listed.some((p) => mainOf(p) === filters.main) && !catOf(filters.main)) filters.main = "";
  const inMain = filters.main ? listed.filter((p) => mainOf(p) === filters.main) : listed;
  const main = catOf(filters.main);
  const facetKeys = main?.facets || [];
  const facetOk = (p) => facetKeys.every((k) => !filters[k] || p[k] === filters[k]);
  products = inMain.filter((p) => (!filters.sub || (p.subCategory || "Other") === filters.sub) && facetOk(p));
  root.innerHTML = `
    <div class="page-head"><div><h1>Products</h1><p>Add what you sell, in your own words. The AI answers customers from here.</p></div>
      <div class="row"><button class="btn light" data-action="popularity" title="Count orders, chats and post engagement again">⭐ Refresh popularity</button><button class="btn light" data-action="offerAll">🏷️ Offer for all</button><button class="btn light" data-action="bulkImport">📥 Bulk Import Products (Any File)</button><button class="btn" data-action="add">+ Add product</button></div></div>
    <div class="card">
      <div class="filters"><input data-filter="q" placeholder="Search products…" value="${esc(filters.q)}">
        ${chips([["", "All", archived ? null : all.length || null], ["popular", "⭐ Most popular", count("popular")], ["low", "Low stock", count("low")], ["offer", "On offer", count("offer")], ["archived", "Archived", archived ? all.length || null : null]], filters.show, "filter")}
        ${bulkButton(archived, all)}</div>
      ${nothingYet ? "" : categoryBar(listed, inMain, main)}
      ${nothingYet ? empty("No products yet", "Add what you sell. The AI can only talk about products that are here.", `<button class="btn" data-action="add">+ Add your first product</button> <button class="btn light" data-action="bulkImport">📥 Bulk Import Products (Any File)</button>`)
        : groups(products, archived)}
    </div>
    <div class="grid2 mt" id="inv-extras"></div>`;
  extras(root).catch(() => {});
}

// 🔔 who waits for which product (services/restockNotify.js) and 🎁 bundles with their savings (services/bundles.js)
async function extras(root) {
  const box = root.querySelector("#inv-extras");
  if (!box) return;
  const [wait, bs] = await Promise.all([get("/api/inventory/waitlist").catch(() => null), get("/api/inventory/bundle-stats").catch(() => [])]);
  const w = wait ? `<div class="card" id="waitlist"><div class="row between"><h3>🔔 Back-in-Stock Waitlist</h3><span class="small muted">${wait.waiting} waiting · ${wait.notified} told in 30 days</span></div>
    <p class="small muted">Customers who asked to be told when a sold-out product is back. When its stock goes up, each gets one message in their chat (inside Meta's 24-hour window).</p>
    ${wait.rows.length ? table([["Product", (r) => esc(r.name)], ["Waiting", (r) => r.waiting], ["Since", (r) => dateTime(r.since)]], wait.rows) : empty("Nobody is waiting", "When a customer asks about a sold-out product, the AI offers to tell them when it is back.")}</div>` : "";
  const b = `<div class="card" id="bundles-panel"><div class="row between"><h3>🎁 Product Bundles</h3><a class="btn sm light" href="#stock?tab=bundles">Manage bundles</a></div>
    <p class="small muted">A bundle is its own product with its own price; its parts leave the stock. The AI suggests it once after a question about one of its parts.</p>
    ${bs.length ? table([["Bundle", (x) => `${esc(x.name)}${x.active ? "" : " (off)"}`], ["Price", (x) => taka(x.price)], ["Separately", (x) => taka(x.separate)], ["Saving", (x) => `${taka(x.savings)} (${x.savingsPct}%)`], ["Can sell", (x) => x.available], ["Offer ends", (x) => (x.endsAt ? dateTime(x.endsAt) : "–")]], bs) : empty("No bundles yet", "Make a combo of products that sell together.")}</div>`;
  box.innerHTML = w + b;
}

// "Archive all" on the All view, a red "Delete all" on the Archived view (only when there is something to act on)
function bulkButton(archived, all) {
  if (archived) return all.length && can("catalogue.delete") ? `<button type="button" class="btn sm danger bulk-act" data-action="deleteAll" title="Delete every archived product for good">🗑️ Delete all</button>` : "";
  return !filters.show && all.length && can("catalogue.edit") ? `<button type="button" class="btn sm light bulk-act" data-action="archiveAll" title="Archive every product this view shows">🗄️ Archive all</button>` : "";
}

// Main-category pills with counts (empty ones folded behind "Show empty"), then the chosen category's subcategory chips
// and its own filters (Format for Books & Media, Platform for Gaming, For for Fashion & Apparel)
function categoryBar(listed, inMain, main) {
  const n = {};
  for (const p of listed) { const k = p.mainCategory || NOT_SORTED; n[k] = (n[k] || 0) + 1; }
  const cats = TREE?.categories || [];
  const full = cats.filter((c) => n[c.name]).sort((a, b) => n[b.name] - n[a.name]);
  const emptyOnes = cats.filter((c) => !n[c.name]);
  const pills = [["", "All categories", listed.length], ...full.map((c) => [c.name, `${c.icon} ${c.name}`, n[c.name]]), ...(n[NOT_SORTED] ? [[NOT_SORTED, NOT_SORTED, n[NOT_SORTED]]] : []),
    ...(filters.showEmpty ? emptyOnes.map((c) => [c.name, `${c.icon} ${c.name}`, 0]) : [])];
  let html = `<div class="cat-bar" role="toolbar" aria-label="Main categories">${chips(pills, filters.main, "main")}
    ${emptyOnes.length ? `<button type="button" class="link small" data-action="showEmpty">${filters.showEmpty ? "Hide empty" : `Show empty (${emptyOnes.length})`}</button>` : ""}</div>`;
  if (filters.main) {
    const sn = {};
    for (const p of inMain) { const k = p.subCategory || "Other"; sn[k] = (sn[k] || 0) + 1; }
    const subs = Object.keys(sn).sort((a, b) => sn[b] - sn[a] || a.localeCompare(b));
    if (subs.length > 1 || filters.sub) html += `<div class="cat-subs">${chips([["", "All subcategories", inMain.length], ...subs.map((k) => [k, k, sn[k]])], filters.sub, "sub")}</div>`;
    for (const k of main?.facets || []) {
      const fn = {};
      for (const p of inMain) if (p[k]) fn[p[k]] = (fn[p[k]] || 0) + 1;
      const values = (TREE?.facets?.[k]?.values || []).filter((v) => fn[v] || filters[k] === v);
      html += `<div class="cat-facet"><span class="small muted">${esc(TREE?.facets?.[k]?.label || k)}:</span>
        <div class="chips">${values.length ? values.map((v) => `<button type="button" class="chip ${filters[k] === v ? "on" : ""}" data-action="facet" data-facet="${k}" data-value="${esc(v)}">${esc(v)}<span>${fn[v] || 0}</span></button>`).join("")
          : `<span class="small muted">none set yet: choose it with Edit</span>`}</div></div>`;
    }
  }
  return html;
}

// The product list in foldable sections: by main category, or by subcategory inside a chosen main category
function groups(list, archived) {
  const emptyText = archived ? "No archived products" : filters.q ? "No products match your search" : "Nothing here";
  if (!list.length) return empty(emptyText);
  const by = filters.main ? (p) => p.subCategory || "Other" : (p) => p.mainCategory || NOT_SORTED;
  const map = new Map();
  for (const p of list) { const k = by(p); if (!map.has(k)) map.set(k, []); map.get(k).push(p); }
  const keys = [...map.keys()].sort((a, b) => (a === NOT_SORTED) - (b === NOT_SORTED) || map.get(b).length - map.get(a).length || a.localeCompare(b));
  const cols = columns(archived);
  const tools = keys.length > 1 ? `<div class="row cat-tools"><span class="small muted">${list.length} products in ${keys.length} ${filters.main ? "subcategories" : "categories"}</span>
    <button type="button" class="btn sm light" data-action="expandAll">Expand all</button><button type="button" class="btn sm light" data-action="collapseAll">Collapse all</button></div>` : "";
  return tools + keys.map((k) => {
    const id = `${filters.main || "*"}|${k}`, c = filters.main ? null : catOf(k);
    return `<details class="cat-sec" data-group="${esc(id)}" ${closed.has(id) ? "" : "open"}>
      <summary><b>${esc(c ? `${c.icon} ${k}` : k)}</b><span class="cat-n">${map.get(k).length}</span></summary>${table(cols, map.get(k), { emptyText })}</details>`;
  }).join("");
}

const columns = (archived) => [
  ["Product", (p) => `<div class="prod-cell">${thumb(p.imageUrl, p.name)}<div><b>${esc(p.name)}</b>${popBadge(p)}${detailsLine(p) ? `<div class="small muted">${esc(detailsLine(p))}</div>` : ""}${!filters.main && p.subCategory ? `<div class="small muted">${esc(p.subCategory)}</div>` : ""}</div></div>`],
  ["Price", (p) => (p.offerOn
    ? `<b>${taka(p.salePrice)}</b> <s class="small muted">${taka(p.price)}</s><div>${pill(offerText(p.offer), "pink")}</div>${p.offer.until ? `<div class="small muted">until ${untilText(p.offer.until)}</div>` : ""}`
    : taka(p.price) + (p.offerEnded ? `<div class="small muted">offer ended</div>` : ""))],
  ["Options", (p) => optionSummary(p.variants.map((v) => ({ name: v.name, price: v.price ?? (p.offerOn ? p.salePrice : p.price), stock: p.alwaysAvailable ? null : v.available })))
    || p.variants.map((v) => pill(optionText(p, v), p.alwaysAvailable ? "grey" : v.available <= 0 ? "red" : v.available <= p.lowStockAt ? "yellow" : "grey")).join(" ")],
  ["Stock", (p) => p.alwaysAvailable ? pill("Always available", "green") : sameStock(p.variants.map((v) => ({ name: v.name, stock: v.available }))) != null ? `<b>${sameStock(p.variants.map((v) => ({ name: v.name, stock: v.available })))}</b><div class="small muted">each option</div>` : `<b>${p.available}</b>${p.reserved ? `<div class="small muted">${p.reserved} in orders</div>` : ""}`],
  ["", (p) => `<div class="row" style="flex-wrap:nowrap;justify-content:flex-end">
    ${archived ? `<button class="btn sm light" data-action="archive" data-id="${p._id}">Restore</button><button class="btn sm danger" data-action="remove" data-id="${p._id}">Delete</button>`
      : `${p.alwaysAvailable ? "" : `<button class="btn sm light" data-action="adjust" data-id="${p._id}">Stock +/−</button>`}
    <button class="btn sm light" data-action="edit" data-id="${p._id}">Edit</button>
    ${moreMenu(`<button type="button" class="menu-item" data-action="history" data-id="${p._id}">Stock history</button><button type="button" class="menu-item" data-action="archive" data-id="${p._id}">Archive (hide from the AI)</button>`)}`}</div>`],
];

// "Warranty: 1 year · RAM: 8GB" under the product name
const detailsLine = (p) => (p.info || []).filter((i) => i.value).slice(0, 3).map((i) => (i.label ? `${i.label}: ${i.value}` : i.value)).join(" · ");
const optionText = (p, v) => {
  const name = v.name === "Default" ? "" : v.name;
  if (p.alwaysAvailable) return name || "One option";
  return name ? `${name}: ${v.available}` : `${v.available} left`;
};

/* ---------- add / edit ---------- */
// Main category choices: "Sort automatically" sorts the product by its name and category words when it is saved
const mainOptions = (p) => `<option value="">${p?.mainCategory && p.categorySource !== "manual" ? `Automatic (${esc(p.mainCategory)})` : "Sort automatically"}</option>${(TREE?.categories || []).map((c) => `<option value="${esc(c.name)}" ${p?.categorySource === "manual" && p.mainCategory === c.name ? "selected" : ""}>${esc(`${c.icon} ${c.name}`)}</option>`).join("")}`;
// One line of the product's "spec card": name on the left, value on the right
const infoRow = (i = {}) => `<div class="pf-row info-row">
  <input name="ilabel[]" class="info-label" placeholder="যেমন: ঘের" list="infoLabels" value="${esc(i.label || "")}">
  <textarea name="ivalue[]" class="info-value" rows="1" placeholder="যেমন: ১২০ ইঞ্চি">${esc(i.value || "")}</textarea>
  <button type="button" class="btn sm light" data-action="removeRow" title="Remove">×</button></div>`;

const variantRow = (v = {}) => `<div class="pf-row variant-row">
  <input type="hidden" name="vid[]" value="${esc(v._id || "")}">
  <input name="vname[]" placeholder="52, Black, 8/128GB…" value="${esc(v.name && v.name !== "Default" ? v.name : "")}">
  <input type="number" name="vprice[]" placeholder="Own ৳" title="Leave empty to use the product price" value="${v.price ?? ""}">
  ${v._id ? `<input class="stock-box" disabled value="${v.onHand} pcs" title="Use Stock +/− to change">` : `<input class="stock-box" type="number" name="vstock[]" placeholder="Stock" min="0">`}
  <button type="button" class="btn sm light" data-action="removeRow" title="Remove">×</button></div>`;

/* ---------- offers ---------- */
const offerText = (o) => (o.kind === "amount" ? `৳${o.value} off` : `${o.value}% off`);
const untilText = (d) => show(d, { day: "numeric", month: "short" });
const dayValue = (d) => (d ? ymdIn(d) : ""); // for <input type=date>

// The 3 boxes used in the product form and in "Offer for all products"
const offerFields = (o) => `<div class="offer-row">
    <div><label>Offer</label><select name="offerKind">${options([["percent", "% off"], ["amount", "৳ off"]], o?.kind || "percent")}</select></div>
    <div><label>How much</label><input type="number" name="offerValue" min="0" placeholder="e.g. 10" value="${o?.value || ""}"></div>
    <div><label>Until <span class="small muted">(optional)</span></label><input type="date" name="offerUntil" value="${dayValue(o?.until)}"></div>
  </div>`;
const offerFrom = (d) => ({ kind: d.offerKind, value: Number(d.offerValue) || 0, until: d.offerUntil || null });

export function offerForAll(refresh) {
  openModal({
    title: "🏷️ Offer for all products",
    body: `<p class="muted">The same offer on every product. The AI tells customers the sale price, and orders are charged at that price. To give an offer on one product only, open it with Edit.</p>
      <div class="mt">${offerFields(null)}</div>
      <p class="small muted mt">Leave "Until" empty to keep the offer on until you stop it.</p>`,
    buttons: [["stop", "Stop all offers", "danger"], ["start", "Start offer"]],
    onSubmit: async (d, button) => {
      if (button === "stop") { await post("/api/products/offer", { value: 0 }); toast("All offers stopped"); return refresh(); }
      const offer = offerFrom(d);
      if (!(offer.value > 0)) throw new Error("Write how much off, e.g. 10");
      await post("/api/products/offer", offer);
      toast(`Offer on: ${offerText(offer)} on every product`);
      refresh();
    },
  });
}

// Label ideas for every kind of shop. They are only suggestions: the shop can type anything.
// Tap to add: the things customers ask most (clothes first, then other shops)
const QUICK_LABELS = ["কাপড়", "ঘের", "লম্বা", "বডি", "হাতা", "সাইজ চার্ট", "কালার", "ব্র্যান্ড", "ওয়ারেন্টি", "ওজন"];
const LABEL_IDEAS = [...QUICK_LABELS, "মডেল", "মেটেরিয়াল", "উপাদান", "মেয়াদ", "দেশ", "বক্সে যা থাকে", "RAM / Storage", "Battery"];
// A pasted Facebook post, sorted:
//   "✅ শুধু বোরকা: ৳৯৫০/-"        -> an option with its own price
//   "📏 লং: ৫০–৫৬ বডি: ৩৬–৫০"      -> two details (লং, বডি)
//   "🚚 ডেলিভারি চার্জ: …"          -> left out (it belongs in Settings → Delivery)
//   anything else                   -> stays as text
const BN_DIGITS = "০১২৩৪৫৬৭৮৯";
const toLatin = (s) => String(s).replace(/[০-৯]/g, (d) => BN_DIGITS.indexOf(d));
const clean = (s) => String(s).replace(/^[^\p{L}\p{N}]+/u, "").replace(/[\s।.,|]+$/u, "").trim(); // emoji / bullets / end marks
const priceOf = (v) => { const m = toLatin(v).replace(/,/g, "").match(/^\s*(?:৳|tk\.?|টাকা)?\s*(\d{2,7})\s*(?:\/-|৳|টাকা|tk|taka)?\s*$/i); return m ? Number(m[1]) : null; };
function splitLine(line) {
  const text = clean(line);
  const first = text.match(/^([^:=]{1,40}?)\s*[:=]\s*(.+)$/u) || text.match(/^([^\-–]{1,40}?)\s+[-–]\s+(.+)$/u);
  if (!first) return [];
  // more "name: value" on the same line: the word before each next ":" is the next name
  const parts = [clean(first[1])];
  let rest = first[2];
  for (;;) {
    const m = rest.match(/^(.*\S)\s+([^\s:]{1,20}):\s*(.+)$/u);
    if (!m || /\d$/.test(m[2])) break; // "10:30" is a time, not a new name
    parts.push(m[1], m[2]); rest = m[3];
  }
  parts.push(rest);
  const out = [];
  for (let i = 0; i < parts.length; i += 2) out.push([clean(parts[i]), clean(parts[i + 1]) || parts[i + 1].trim()]);
  return out.filter(([l, v]) => l && v);
}
function readPost(text) {
  const result = { specs: [], options: [], skipped: [], rest: [] };
  for (const line of String(text).split(/\r?\n/).filter((l) => l.trim())) {
    if (/ডেলিভারি|delivery|ঢাকার (ভিতরে|বাইরে)|ঢাকা সিটি|কুরিয়ার চার্জ/i.test(line)) { result.skipped.push(clean(line)); continue; } // Settings → Delivery
    const pairs = splitLine(line);
    if (!pairs.length) { result.rest.push(clean(line) ? line.trim() : ""); continue; }
    for (const [label, value] of pairs) {
      if (priceOf(value) !== null) result.options.push([label, priceOf(value)]);
      else result.specs.push([label, value]);
    }
  }
  result.rest = result.rest.filter(Boolean);
  return result;
}

// The photo box at the top of the product form
// All pictures of a product: the first one is the cover
const pictureRow = (p) => ((p?.images || []).length > 1 ? p.images.map((u, i) => `<div class="thumb on"><img src="${esc(u)}" alt="" ${i ? `data-action="coverPhoto" data-url="${esc(u)}" title="Make it the cover" style="cursor:pointer"` : ""}><button type="button" class="thumb-x" data-action="removePicture" data-url="${esc(u)}" title="Remove">×</button>${i ? "" : `<span class="n">★</span>`}</div>`).join("") : "");
const photoBox = (url) => (url ? `<img src="${esc(url)}" alt="">` : `<span>${icon("camera")}</span>`);

// A section that opens on tap; closed it shows a one-line summary
const section = (key, title, summary, inner, open) => `<details class="pf-sec" data-sec="${key}" ${open ? "open" : ""}>
  <summary><b>${title}</b><span class="pf-sum">${summary}</span></summary><div class="pf-sec-body">${inner}</div></details>`;

export function productForm(p, refresh) {
  let newPhoto = null; // "data:image/jpeg;base64,…" chosen in this form
  let dropPhoto = false;
  const first = p?.variants?.[0];
  const named = (p?.variants || []).filter((v) => v.name && v.name !== "Default");
  const info = (p?.info || []).filter((i) => i.label || i.value);
  const offer = p?.offerOn ? p.offer : null;
  const body = openModal({
    title: p ? `Edit ${p.name}` : "Add product", wide: true,
    body: `<div class="pf-top">
        <button type="button" class="photo-box" id="photoBox" data-action="choosePhoto" title="Add or change the photo">${photoBox(p?.imageUrl)}</button>
        <div class="pf-fields">
          <div><label>Product name</label><input name="name" required placeholder="e.g. IQRA Abaya, Redmi 13, Honey" value="${esc(p?.name || "")}"></div>
          <div class="pf-two pf-cat">
            <div><label>Main category</label><select name="mainCategory" aria-label="Main category">${mainOptions(p)}</select></div>
            <div><label>Subcategory</label><input name="subCategory" list="pfSubs" placeholder="e.g. Sheer Support Stockings" value="${esc(p?.subCategory || "")}"><datalist id="pfSubs"></datalist></div>
          </div>
          <div class="pf-two pf-facets"></div>
          <div class="pf-two">
            <div><label>Price (৳)</label><input type="number" name="price" min="0" required value="${p?.price ?? ""}"></div>
            <div class="simple-stock" ${named.length ? "hidden" : ""}><label>Stock</label>${p && first
              ? `<input disabled value="${first.onHand} pcs" title="Change it with Stock +/−">`
              : `<input type="number" name="simpleStock" min="0" placeholder="e.g. 10">`}</div>
          </div>
        </div></div>
      <div class="row pf-photo-links"><button type="button" class="link" data-action="choosePhoto">${p?.imageUrl ? "Change photo" : "+ Add photo"}</button>
        <button type="button" class="link danger" data-action="dropPhoto" ${p?.imageUrl ? "" : "hidden"}>Remove photo</button>${p ? `<button type="button" class="link" data-action="morePhotos">+ More photos</button>` : ""}</div>
      <div class="thumbs" id="pictures">${pictureRow(p)}</div>
      <label class="switch-row pf-always"><span><b>Always available</b><small>Pre-order or made to order: stock is not counted</small></span>
        <input type="checkbox" class="switch" name="alwaysAvailable" ${p?.alwaysAvailable ? "checked" : ""}></label>

      ${section("options", "Sizes / colours / packages", named.length ? esc(named.map((v) => v.name).join(", ")) : "None · tap to add",
        `<p class="small muted">Each size, colour or package (e.g. "বোরকা + হিজাব") with its own stock. "Own ৳" only if it costs more or less than the main price.</p>
         <div id="variants">${named.map(variantRow).join("")}</div>
         <button type="button" class="btn sm light mt" data-action="addVariant">+ Add size / colour</button>`)}
      ${section("offer", "🏷️ Offer", offer ? offerText(offer) + (offer.until ? ` · until ${untilText(offer.until)}` : "") : p?.offerEnded ? "Ended · tap to start a new one" : "No offer",
        `${offerFields(offer)}<p class="small muted mt">Leave "How much" empty for no offer.</p>`)}
      ${section("details", "📝 Details for the AI", info.length || p?.description ? esc([...info.map((i) => `${i.label}: ${i.value}`), p?.description || ""].filter(Boolean).join(" · ").slice(0, 70)) : "Fabric, size chart, warranty… · optional",
        `<p class="small muted">What customers ask about. Tap a name to add it, or paste a list ("ঘের: ১২০ ইঞ্চি" on each line).</p>
         <div class="quick-labels" id="quickLabels">${QUICK_LABELS.map((l) => `<button type="button" class="qchip" data-action="addInfo" data-label="${l}">+ ${l}</button>`).join("")}<button type="button" class="qchip" data-action="addInfo">+ অন্য কিছু</button></div>
         <div class="spec-card" id="infoRows">${info.map(infoRow).join("")}</div>
         <datalist id="infoLabels">${LABEL_IDEAS.map((l) => `<option value="${l}">`).join("")}</datalist>
         <div class="mt"><div class="row between"><label>আরও কিছু <span class="small muted">(optional, write it like your Facebook post)</span></label>
           <button type="button" class="btn sm light" data-action="sortText" title="The AI sorts the text in this box into options, details and notes">✨ AI দিয়ে সাজাও</button></div>
           <textarea name="description" rows="3" placeholder="যেমন: সাথে হিজাব আছে, নেকাব নেই। ধোয়ার পর রং যাবে না। অর্ডারের ৩-৫ দিনে ডেলিভারি।">${esc(p?.description || "")}</textarea></div>`)}`,
    onSubmit: async (d) => {
      const list = (x) => [].concat(x ?? []);
      let stockIndex = 0; // only new rows have a stock box
      const ids = list(d.vid), names = list(d.vname), prices = list(d.vprice), stocks = list(d.vstock);
      let variants = ids.map((id, i) => ({ id: id || undefined, name: names[i], price: prices[i], stock: id ? undefined : stocks[stockIndex++] }))
        .filter((v) => String(v.name || "").trim());
      // no sizes / colours: one kind, with the stock from the top
      if (!variants.length) variants = [{ id: first?._id, name: "", price: "", stock: first ? undefined : d.simpleStock }];
      const labels = list(d.ilabel), values = list(d.ivalue);
      const info = labels.map((label, i) => ({ label, value: values[i] }));
      const product = { name: d.name, price: d.price, description: d.description, info, variants, alwaysAvailable: !!d.alwaysAvailable, offer: offerFrom(d) };
      // the category is only sent when the person touched it: an automatic one stays automatic
      if (catTouched) Object.assign(product, { mainCategory: d.mainCategory || "", subCategory: d.subCategory || "", format: d.format || "", platform: d.platform || "", audience: d.audience || "" });
      const saved = p ? await put(`/api/products/${p._id}`, product) : await post("/api/products", product);
      const id = p?._id || saved._id;
      if (newPhoto) await post(`/api/products/${id}/photo`, { image: newPhoto });
      else if (dropPhoto && p?.imageUrl) await del(`/api/products/${id}/photo`);
      toast(p ? "Product saved" : "Product added");
      refresh();
    },
  });
  // main category -> its subcategory ideas and its own filter (Format / Platform / For)
  let catTouched = false;
  const mainBox = body.querySelector("[name=mainCategory]"), subBox = body.querySelector("[name=subCategory]");
  const fillCat = () => {
    const c = catOf(mainBox.value);
    body.querySelector("#pfSubs").innerHTML = (c?.subs || []).map((x) => `<option value="${esc(x)}">`).join("");
    subBox.placeholder = c ? `e.g. ${c.subs[0]}` : "Chosen from the name when empty";
    body.querySelector(".pf-facets").innerHTML = (c?.facets || []).map((k) => `<div><label>${esc(TREE.facets[k].label)}</label><select name="${k}"><option value="">Not set</option>${TREE.facets[k].values.map((v) => `<option ${p?.[k] === v ? "selected" : ""}>${esc(v)}</option>`).join("")}</select></div>`).join("");
  };
  mainBox.onchange = () => { catTouched = true; const c = catOf(mainBox.value); if (c?.fixedSubs && !c.subs.includes(subBox.value)) subBox.value = c.subs[0]; if (!c) subBox.value = ""; fillCat(); };
  body.querySelector(".pf-cat").addEventListener("input", (e) => { if (e.target === subBox) catTouched = true; });
  body.querySelector(".pf-facets").addEventListener("change", () => (catTouched = true));
  if (TREE) fillCat(); else loadTree().then(() => { mainBox.innerHTML = mainOptions(p); fillCat(); });
  const always = body.querySelector("[name=alwaysAvailable]");
  const showStock = () => {
    const hasOptions = body.querySelectorAll(".variant-row").length > 0;
    body.querySelector(".simple-stock").hidden = hasOptions || always.checked;
    body.querySelectorAll(".stock-box").forEach((b) => (b.style.visibility = always.checked ? "hidden" : ""));
  };
  always.onchange = showStock;
  showStock();
  onAction(body, {
    morePhotos: async () => { const f = await pickPhoto(); if (!f) return; const r = await post(`/api/products/${p._id}/photos`, { image: await shrinkPhoto(f) }); p.images = r.images; p.imageUrl = r.images[0]; body.querySelector("#pictures").innerHTML = pictureRow(p); refresh(); },
    coverPhoto: async (el) => { const r = await put(`/api/products/${p._id}/photos`, { images: [el.dataset.url, ...p.images.filter((u) => u !== el.dataset.url)] }); p.images = r.images; p.imageUrl = r.images[0]; body.querySelector("#photoBox").innerHTML = photoBox(p.imageUrl); body.querySelector("#pictures").innerHTML = pictureRow(p); refresh(); },
    removePicture: async (el) => { const r = await put(`/api/products/${p._id}/photos`, { images: p.images.filter((u) => u !== el.dataset.url) }); p.images = r.images; p.imageUrl = r.images[0] || ""; body.querySelector("#photoBox").innerHTML = photoBox(p.imageUrl); body.querySelector("#pictures").innerHTML = pictureRow(p); refresh(); },
    choosePhoto: async () => {
      const file = await pickPhoto();
      if (!file) return;
      newPhoto = await shrinkPhoto(file);
      dropPhoto = false;
      body.querySelector("#photoBox").innerHTML = photoBox(newPhoto);
      body.querySelector(".pf-photo-links [data-action=choosePhoto]").textContent = "Change photo";
      body.querySelector("[data-action=dropPhoto]").hidden = false;
    },
    dropPhoto: (el) => {
      newPhoto = null; dropPhoto = true;
      body.querySelector("#photoBox").innerHTML = photoBox(null);
      body.querySelector(".pf-photo-links [data-action=choosePhoto]").textContent = "+ Add photo";
      el.hidden = true;
    },
    addInfo: (el) => addInfoRow(el.dataset.label || ""),
    // any post, any style: the AI sorts the text box into options / details / notes. You check, then Save.
    sortText: async (el) => {
      const box = body.querySelector("[name=description]");
      if (!box.value.trim()) throw new Error("Paste your product post in the box first");
      el.textContent = "সাজাচ্ছি…";
      try {
        const r = await post("/api/products/sort-text", { text: box.value });
        const usedLabels = new Set([...rows.querySelectorAll(".info-label")].map((i) => i.value.trim()));
        r.details.filter((d) => !usedLabels.has(d.label)).forEach((d) => addInfoRow(d.label, d.value, false));
        if (r.options.length >= 2) {
          const have = new Set([...body.querySelectorAll("input[name='vname[]']")].map((i) => i.value.trim()));
          r.options.filter((o) => !have.has(o.name)).forEach((o) => addOption(o.name, o.price || ""));
          body.querySelector("[data-sec=options]").open = true;
        }
        const price = body.querySelector("[name=price]");
        if (!price.value && (r.price || r.options.some((o) => o.price))) price.value = r.price || Math.min(...r.options.filter((o) => o.price).map((o) => o.price));
        box.value = r.notes;
        toast(`Sorted: ${r.options.length >= 2 ? `${r.options.length} options (add the stock), ` : ""}${r.details.length} details. Check and press Save.${r.leftOut.length ? " Delivery charge left out: set it in Settings → Delivery." : ""}`);
      } finally { el.textContent = "✨ AI দিয়ে সাজাও"; }
    },
    addVariant: () => { addOption(); body.querySelector("#variants .variant-row:last-child input[name='vname[]']").focus(); },
    removeRow: (el) => { el.closest(".pf-row").remove(); showStock(); markUsed(); },
  });

  // a size / colour / option row. The first one of a product that had none keeps its stock (it becomes that option)
  function addOption(name = "", price = "") {
    const reuse = !body.querySelector(".variant-row") && first && !named.length ? { ...first } : {};
    body.querySelector("#variants").insertAdjacentHTML("beforeend", variantRow({ ...reuse, name, price: price || undefined }));
    showStock();
  }

  // the spec card: a quick name already used is greyed out; empty card shows a hint
  const rows = body.querySelector("#infoRows");
  const markUsed = () => {
    const used = new Set([...rows.querySelectorAll(".info-label")].map((i) => i.value.trim()));
    body.querySelectorAll("#quickLabels [data-label]").forEach((b) => (b.hidden = used.has(b.dataset.label)));
  };
  function addInfoRow(label = "", value = "", focus = true) {
    const empty = [...rows.querySelectorAll(".info-row")].find((r) => !r.querySelector(".info-label").value && !r.querySelector(".info-value").value);
    if (empty && label) empty.remove(); // reuse instead of leaving a blank line
    rows.insertAdjacentHTML("beforeend", infoRow({ label, value }));
    const row = rows.lastElementChild;
    fit(row.querySelector(".info-value"));
    if (focus) (label ? row.querySelector(".info-value") : row.querySelector(".info-label")).focus();
    markUsed();
  }
  // long values wrap onto more lines, so everything can be read
  const fit = (t) => { t.style.height = "auto"; t.style.height = t.scrollHeight + "px"; };
  const fitAll = () => rows.querySelectorAll(".info-value").forEach(fit);
  rows.addEventListener("input", (e) => { markUsed(); if (e.target.classList.contains("info-value")) fit(e.target); });
  body.querySelector("[data-sec=details]").addEventListener("toggle", fitAll);
  // paste a whole Facebook post (into the details or the text box): sorted into options, details and text
  const onPaste = (e) => {
    const post = readPost(e.clipboardData?.getData("text") || "");
    const found = post.specs.length + post.options.length;
    if (found < 2 && !(found && post.skipped.length)) return; // a normal paste
    e.preventDefault();
    const row = e.target.closest(".info-row");
    if (row && !row.querySelector(".info-label").value && !row.querySelector(".info-value").value) row.remove();
    post.specs.forEach(([l, v]) => addInfoRow(l, v, false));
    if (post.options.length >= 2) {
      post.options.forEach(([name, price]) => addOption(name, price));
      const price = body.querySelector("[name=price]");
      if (!price.value) price.value = Math.min(...post.options.map((o) => o[1]));
      body.querySelector("[data-sec=options]").open = true;
    } else post.options.forEach(([l, v]) => addInfoRow(l, `৳${v}`, false)); // one price: just a detail
    const box = body.querySelector("[name=description]");
    if (post.rest.length) box.value = [box.value.trim(), ...post.rest].filter(Boolean).join("\n");
    body.querySelector("[data-sec=details]").open = true;
    const said = [post.options.length >= 2 && `${post.options.length} options with their price (add the stock)`, post.specs.length && `${post.specs.length} details`].filter(Boolean).join(" and ");
    toast(`Added ${said}.${post.skipped.length ? " Delivery charge left out: set it in Settings → Delivery." : ""}`);
  };
  rows.addEventListener("paste", onPaste);
  body.querySelector("[name=description]").addEventListener("paste", onPaste);
  markUsed();
}

/* ---------- stock change ---------- */
export function adjustForm(p, refresh) {
  openModal({
    title: `Stock +/− · ${p.name}`,
    body: `<div class="f2"><div><label>Option</label><select name="variantId">${options(p.variants.map((v) => [v._id, `${v.name === "Default" ? p.name : v.name} (in stock ${v.onHand}, free to sell ${v.available})`]))}</select></div>
      <div><label>Change (10 = add, −2 = remove)</label><input type="number" name="change" required></div></div>
      <div class="f2 mt"><div><label>Reason</label><select name="reason">${options([["restock", "New stock arrived"], ["correction", "Counting correction"], ["damage", "Damaged / lost"], ["return", "Customer return"]])}</select></div>
      <div><label>Note (optional)</label><input name="note"></div></div>`,
    onSubmit: async (d) => { await post(`/api/products/${p._id}/adjust`, d); toast("Stock updated"); refresh(); },
  });
}

async function showHistory(p) {
  const rows = await get(`/api/products/${p._id}/history`);
  const reason = { order_reserve: "Order placed (reserved)", order_release: "Order cancelled", order_ship: "Shipped", order_deduct: "Order confirmed", order_restore: "Cancelled after confirming", return_received: "Return received (not sellable yet)", return_inspected: "Return inspected", return_resellable: "Return put back on the shelf", return_damaged: "Return: damaged", return_repair: "Return: repair", return_supplierReturn: "Return: to the supplier", transfer_out: "Transfer out", transfer_in: "Transfer in", count: "Counted", return: "Returned", restock: "New stock", damage: "Damaged / lost", correction: "Correction", initial: "Starting stock" };
  const signed = (n) => (n ? (n > 0 ? "+" : "") + n : "");
  openModal({
    title: `Stock history · ${p.name}`, wide: true, buttons: [],
    body: table([
      ["When", (m) => dateTime(m.createdAt)], ["Option", (m) => esc(m.label)], ["In shop", (m) => signed(m.onHandChange)],
      ["Reserved", (m) => signed(m.reservedChange)], ["Why", (m) => esc(reason[m.reason] || m.reason)], ["Order / note", (m) => esc([m.orderNo, m.note].filter(Boolean).join(" · "))],
    ], rows, { emptyText: "No changes yet" }),
  });
}

// "Most popular" / "Trending" with the exact counts behind it (hover, or tap on a phone)
function popBadge(p) {
  if (!p.isPopular || !p.popularityTag) return "";
  const why = `${p.popularityReasons || ""}${p.popularityScore ? ` · score ${p.popularityScore}` : ""}`;
  return `<span class="pop-badge ${p.popularityTag === "Trending" ? "trending" : ""}" data-action="popWhy" data-why="${esc(`${p.popularityTag}: ${why}`)}" title="${esc(why)}" tabindex="0" aria-label="${esc(`${p.popularityTag}: ${why}`)}">${p.popularityTag === "Trending" ? "📈" : "⭐"} ${esc(p.popularityTag)}</span>`;
}
