// Bulk import products from any file (price lists, catalogues, Word / PDF / Excel / CSV / JSON / .zip with photos).
//   1. choose files   2. check every row (edit, photos, category, stock)   3. save in batches with progress
// Nothing is saved before step 3. The server: /api/commerce/products/import (src/routes/productImport.js).
import { get, post } from "../api.js";
import { esc, taka, openModal, closeModal, toast, options, pill } from "../ui.js";
import { pickPhoto, shrinkPhoto } from "../photo.js";

const BASE = "/api/commerce/products/import";
const ACCEPT = ".csv,.tsv,.xlsx,.xls,.pdf,.docx,.txt,.json,.zip,.png,.jpg,.jpeg,.webp";
const BATCH = 50;
const STATUS_COLOR = { ready: "green", missing_price: "yellow", duplicate: "red", duplicateName: "red", inFile: "red" };

let S = null; // the import in progress
let TREE = null; // the product-category tree (GET /api/products/categories), loaded once
const tree = async () => (TREE ||= await get("/api/products/categories").catch(() => ({ categories: [] })));

export function openBulkImport(onDone) {
  S = { step: 1, files: [], mode: "skip", defaultStock: 0, priceFrom: "none", missingPrice: "draft", thumbs: false, ai: true, data: null, rows: [], filter: "all", q: "", selected: new Set(), busy: false, onDone, done: null };
  const dlg = document.getElementById("modal");
  dlg.classList.add("bulk-import");
  dlg.addEventListener("close", () => dlg.classList.remove("bulk-import"), { once: true });
  stepFiles();
}

/* ---------- step 1: files ---------- */
function stepFiles() {
  S.step = 1;
  const body = openModal({
    title: "Bulk import products: 1 of 3 · Choose files",
    wide: true,
    buttons: [["read", "Read files →"]],
    onSubmit: async (_d, button) => {
      if (button !== "read") return true;
      if (!S.files.length) { toast("Choose one or more files", true); return true; }
      await readFiles();
      return true;
    },
  });
  body.innerHTML = `
    <div class="bi-drop" tabindex="0" role="button" aria-label="Choose files">
      <b>Drop files here or click to choose</b>
      <div class="small muted">Excel (.xlsx), CSV, PDF, Word (.docx), text, JSON, a .zip of files and photos, or loose photos (.jpg .png .webp).
        Photos are matched to products by SKU / code in the file name, then by product name, then by row number.</div>
      <input type="file" multiple accept="${ACCEPT}" hidden>
    </div>
    <div class="bi-files"></div>
    <div class="grid2 mt">
      <label>Products that are already in the catalogue (same SKU)
        <select data-o="mode">${options([["skip", "Skip existing SKUs"], ["update", "Update existing SKUs"], ["create", "Create new anyway"]], S.mode)}</select></label>
      <label>Starting stock for every product
        <input type="number" min="0" step="1" data-o="defaultStock" value="${S.defaultStock}"></label>
      <label>When the MRP / selling price is missing
        <select data-o="priceFrom">${options([["none", "Leave it empty and flag “Price missing — review”"], ["tp", "Use the TP (trade price) as the selling price"]], S.priceFrom)}</select></label>
      <label>Rows still without a price when saving
        <select data-o="missingPrice">${options([["draft", "Save as draft (hidden from the AI and the shop)"], ["skip", "Don't save them"]], S.missingPrice)}</select></label>
    </div>
    <label class="check mt"><input type="checkbox" data-o="ai" ${S.ai ? "checked" : ""}> Let the self-hosted AI read free text (PDF / Word / text without a table). It never invents prices.</label>
    <label class="check"><input type="checkbox" data-o="thumbs" ${S.thumbs ? "checked" : ""}> Make simple category picture cards for products without a photo
      <span class="small muted">(off by default: the AI sends product pictures to customers, so use real photos when you can)</span></label>`;
  const drop = body.querySelector(".bi-drop"), input = drop.querySelector("input");
  const add = (list) => {
    for (const f of list) if (!S.files.some((x) => x.name === f.name && x.size === f.size)) S.files.push(f);
    if (S.files.length > 40) { S.files = S.files.slice(0, 40); toast("At most 40 files at once (zip many photos into one .zip)", true); }
    showFiles(body);
  };
  drop.onclick = () => input.click();
  drop.onkeydown = (e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); input.click(); } };
  input.onchange = () => { add([...input.files]); input.value = ""; };
  drop.ondragover = (e) => { e.preventDefault(); drop.classList.add("over"); };
  drop.ondragleave = () => drop.classList.remove("over");
  drop.ondrop = (e) => { e.preventDefault(); drop.classList.remove("over"); add([...e.dataTransfer.files]); };
  body.querySelectorAll("[data-o]").forEach((el) => (el.onchange = () => { S[el.dataset.o] = el.type === "checkbox" ? el.checked : el.value; }));
  body.addEventListener("click", (e) => { const x = e.target.closest("[data-remove]"); if (x) { S.files.splice(Number(x.dataset.remove), 1); showFiles(body); } });
  showFiles(body);
}

const size = (n) => (n > 1048576 ? `${(n / 1048576).toFixed(1)} MB` : `${Math.max(1, Math.round(n / 1024))} KB`);
function showFiles(body) {
  body.querySelector(".bi-files").innerHTML = S.files.map((f, i) => `<span class="bi-file">📄 ${esc(f.name)} <span class="muted small">${size(f.size)}</span>
    <button type="button" class="btn sm light" data-remove="${i}" aria-label="Remove ${esc(f.name)}">×</button></span>`).join("");
}

// multipart upload; a slow answer (big PDF, the AI reading text) comes back later, like api.js does for JSON
async function upload(url, form) {
  const send = (u, opts) => fetch(u, { credentials: "same-origin", ...opts }).then(async (res) => ({ res, data: await res.json().catch(() => ({})) }), () => { throw new Error("Can't reach the server. Check your internet and try again."); });
  let r = await send(url, { method: "POST", body: form, headers: { "X-Later": "1" } });
  while (r.res.status === 202 && r.data.later) {
    await new Promise((done) => setTimeout(done, 2500));
    r = await send(`/api/later/${r.data.later}`);
  }
  if (!r.res.ok) throw new Error(r.data.error || `Upload failed (${r.res.status})`);
  return r.data;
}

async function readFiles() {
  const form = new FormData();
  for (const f of S.files) form.append("files", f, f.name);
  form.append("priceFrom", S.priceFrom);
  form.append("ai", S.ai ? "1" : "0");
  const foot = document.querySelector("#modalFoot button[value=read]");
  if (foot) foot.textContent = "Reading…";
  const data = await upload(`${BASE}/parse`, form);
  S.data = data;
  S.rows = data.rows;
  S.main = "";
  await tree();
  S.selected = new Set(S.rows.filter((r) => r.status === "ready" || (r.status === "missing_price" && S.missingPrice === "draft") || (S.mode !== "skip" && r.status !== "inFile")).map((r) => r.key));
  if (!S.rows.length) { toast(data.warnings?.[0] || "No products were found in these files", true); return; }
  stepPreview();
}

/* ---------- step 2: check the rows ---------- */
const FILTERS = [["all", "All"], ["ready", "Ready"], ["price", "Needs price"], ["dup", "Duplicates"], ["issues", "Has notes"], ["photo", "No photo"], ["selected", "Selected"]];
const matches = (r) => ({
  all: true, ready: r.status === "ready", price: r.price == null || r.price === "", dup: ["duplicate", "duplicateName", "inFile"].includes(r.status),
  issues: (r.issues || []).length > 0, photo: !(r.images || []).length, selected: S.selected.has(r.key),
})[S.filter] && (!S.main || (r.mainCategory || "") === (S.main === "-" ? "" : S.main)) && (!S.q || `${r.sku} ${r.name} ${r.category} ${r.mainCategory || ""} ${r.subCategory || ""} ${r.brand}`.toLowerCase().includes(S.q.toLowerCase()));
// the main categories as <option>s ("" = not sorted)
const mainOptions = (current, first = "Not sorted") => `<option value="">${esc(first)}</option>${(TREE?.categories || []).map((c) => `<option value="${esc(c.name)}" ${c.name === current ? "selected" : ""}>${esc(`${c.icon} ${c.name}`)}</option>`).join("")}`;
// a new main category for a row: Books & Media / Gaming keep to their fixed subcategories, others keep the sheet group
function setMain(r, main) {
  const c = (TREE?.categories || []).find((x) => x.name === main);
  r.mainCategory = c ? c.name : ""; r.categoryManual = true;
  if (!c) { r.subCategory = ""; return; }
  if (c.fixedSubs) r.subCategory = c.subs.includes(r.subCategory) ? r.subCategory : c.subs[0];
  else if (!r.subCategory) r.subCategory = r.category && r.category !== "General" ? r.category : "Other";
  for (const k of ["format", "platform", "audience"]) if (!c.facets.includes(k)) r[k] = "";
}

function counts() {
  const rows = S.rows;
  return { total: rows.length, ready: rows.filter((r) => r.status === "ready").length, price: rows.filter((r) => r.price == null || r.price === "").length,
    dup: rows.filter((r) => ["duplicate", "duplicateName", "inFile"].includes(r.status)).length, photos: rows.filter((r) => (r.images || []).length).length };
}

function stepPreview() {
  S.step = 2;
  const body = openModal({
    title: "Bulk import products: 2 of 3 · Check the rows",
    wide: true,
    buttons: [["back", "← Files", "light"], ["save", "Import selected →"]],
    onSubmit: async (_d, button) => {
      if (button === "back") { stepFiles(); return true; }
      if (button !== "save") return true;
      if (!S.selected.size) { toast("Tick at least one row", true); return true; }
      await stepSave();
      return true;
    },
  });
  const c = counts(), d = S.data;
  const cats = [...new Set(S.rows.map((r) => r.category))];
  body.innerHTML = `
    <div class="bi-sum">
      <div><b>${c.total}</b><span>Total</span></div><div class="ok"><b>${c.ready}</b><span>Ready</span></div>
      <div class="warn"><b>${c.price}</b><span>Needs price</span></div><div class="bad"><b>${c.dup}</b><span>Duplicates</span></div>
      <div><b>${new Set(S.rows.map((r) => r.mainCategory).filter(Boolean)).size}</b><span>Main categories</span></div><div><b>${cats.length}</b><span>Sheet groups</span></div><div><b>${c.photos}</b><span>With photo</span></div>
    </div>
    ${(d.warnings || []).length ? `<div class="bi-warn">${d.warnings.map((w) => `<div>⚠️ ${esc(w)}</div>`).join("")}</div>` : ""}
    ${(d.unmatchedImages || []).length ? `<div class="small muted mt">${d.unmatchedImages.length} photo(s) didn't match a product. Use “Photo” on a row to choose one.</div>` : ""}
    <div class="bi-tools">
      <input type="search" class="bi-q" placeholder="Search SKU, name, category, brand…" value="${esc(S.q)}">
      <select class="bi-filter">${options(FILTERS, S.filter)}</select>
      <select class="bi-mainf" aria-label="Main category shown"><option value="">All main categories</option>${(TREE?.categories || []).filter((c) => S.rows.some((r) => r.mainCategory === c.name)).map((c) => `<option value="${esc(c.name)}" ${S.main === c.name ? "selected" : ""}>${esc(`${c.icon} ${c.name} (${S.rows.filter((r) => r.mainCategory === c.name).length})`)}</option>`).join("")}${S.rows.some((r) => !r.mainCategory) ? `<option value="-" ${S.main === "-" ? "selected" : ""}>Not sorted (${S.rows.filter((r) => !r.mainCategory).length})</option>` : ""}</select>
      <button type="button" class="btn sm light" data-bulk="all">Tick shown</button>
      <button type="button" class="btn sm light" data-bulk="none">Untick shown</button>
      <span class="bi-sel muted small"></span>
    </div>
    <div class="bi-tools">
      <input class="bi-cat" list="biCats" placeholder="Category for ticked rows">
      <datalist id="biCats">${cats.map((x) => `<option value="${esc(x)}">`).join("")}</datalist>
      <button type="button" class="btn sm light" data-bulk="cat">Set category</button>
      <select class="bi-main" aria-label="Main category for ticked rows">${mainOptions("", "Main category for ticked rows")}</select>
      <button type="button" class="btn sm light" data-bulk="main">Set main category</button>
      <input type="number" min="0" class="bi-stock" placeholder="Stock for ticked rows" style="width:150px">
      <button type="button" class="btn sm light" data-bulk="stock">Set stock</button>
      <button type="button" class="btn sm light" data-bulk="tp">MRP = TP where missing</button>
    </div>
    <div class="bi-table"></div>`;
  const q = body.querySelector(".bi-q"), f = body.querySelector(".bi-filter");
  let timer;
  q.oninput = () => { clearTimeout(timer); timer = setTimeout(() => { S.q = q.value; drawRows(body); }, 250); };
  q.onkeydown = (e) => { if (e.key === "Enter") e.preventDefault(); };
  f.onchange = () => { S.filter = f.value; drawRows(body); };
  const mf = body.querySelector(".bi-mainf"); mf.onchange = () => { S.main = mf.value; drawRows(body); };
  body.addEventListener("click", (e) => onClick(e, body));
  body.addEventListener("change", (e) => onEdit(e, body));
  body.addEventListener("keydown", (e) => { if (e.key === "Enter" && e.target.matches("input")) e.preventDefault(); });
  drawRows(body);
}

const MAX_SHOWN = 300;
function drawRows(body) {
  const shown = S.rows.filter(matches);
  const cell = (r, f, w, type = "text") => `<input data-k="${r.key}" data-f="${f}" type="${type}" ${type === "number" ? 'min="0" step="any"' : ""} value="${esc(r[f] ?? "")}" style="width:${w}">`;
  body.querySelector(".bi-table").innerHTML = shown.length ? `
    <div class="table"><table class="bi-grid"><thead><tr>
      <th><input type="checkbox" class="bi-all" aria-label="Tick all shown" ${shown.every((r) => S.selected.has(r.key)) ? "checked" : ""}></th>
      <th>Photo</th><th>SKU</th><th>Product name</th><th>Main category</th><th>Sheet group</th><th>Brand</th><th>Pack size</th><th>TP</th><th>MRP</th><th>Stock</th><th>Status</th></tr></thead>
    <tbody>${shown.slice(0, MAX_SHOWN).map((r) => `<tr class="${S.selected.has(r.key) ? "" : "off"}">
      <td><input type="checkbox" data-pick="${r.key}" ${S.selected.has(r.key) ? "checked" : ""} aria-label="Import ${esc(r.name)}"></td>
      <td><button type="button" class="bi-photo" data-photo="${r.key}" title="${r.imageMatch ? esc(`Photo found: ${r.imageMatch}. Click to change it`) : "Choose a photo"}">${(r.images || [])[0] ? `<img src="${esc(r.images[0])}" alt="">` : r.thumbnail ? `<img src="${esc(r.thumbnail)}" alt="">` : "+ Photo"}</button></td>
      <td>${cell(r, "sku", "90px")}</td>
      <td>${cell(r, "name", "240px")}${(r.info || []).length || r.notes ? `<div class="small muted">${esc([...(r.info || []).map((i) => `${i.label}: ${i.value}`), r.notes].filter(Boolean).join(" · "))}</div>` : ""}</td>
      <td><select data-k="${r.key}" data-f="mainCategory" style="width:190px" aria-label="Main category of ${esc(r.name)}">${mainOptions(r.mainCategory || "")}</select>${r.subCategory ? `<div class="small muted">${esc(r.subCategory)}${[r.audience, r.format, r.platform].filter(Boolean).map((x) => ` · ${esc(x)}`).join("")}</div>` : ""}</td>
      <td>${cell(r, "category", "150px")}</td>
      <td>${cell(r, "brand", "100px")}</td>
      <td>${cell(r, "packSize", "100px")}</td>
      <td>${cell(r, "costPrice", "90px", "number")}</td>
      <td>${cell(r, "price", "90px", "number")}${r.discountPrice != null ? `<div class="small muted">Disc. TP ${taka(r.discountPrice)}</div>` : ""}</td>
      <td>${cell(r, "stock", "70px", "number")}</td>
      <td>${pill(r.statusLabel || r.status, STATUS_COLOR[r.status] || "grey")}${r.existingName ? `<div class="small muted">${esc(r.existingName)}</div>` : ""}${(r.issues || []).map((i) => `<div class="small muted">${esc(i)}</div>`).join("")}</td>
    </tr>`).join("")}</tbody></table></div>
    ${shown.length > MAX_SHOWN ? `<p class="small muted mt">Showing the first ${MAX_SHOWN} of ${shown.length} rows. Search or filter to see the rest; ticks apply to every row.</p>` : ""}`
    : `<p class="muted mt">No rows match.</p>`;
  body.querySelector(".bi-sel").textContent = `${S.selected.size} of ${S.rows.length} ticked`;
}

const rowOf = (key) => S.rows.find((r) => r.key === key);
function restatus(r) {
  if (["duplicate", "duplicateName", "inFile"].includes(r.status)) return;
  r.status = r.price == null || r.price === "" ? "missing_price" : "ready";
  r.statusLabel = r.status === "ready" ? "Ready" : "Missing Price";
}

function onEdit(e, body) {
  const el = e.target;
  if (el.dataset.pick) { el.checked ? S.selected.add(el.dataset.pick) : S.selected.delete(el.dataset.pick); el.closest("tr").classList.toggle("off", !el.checked); body.querySelector(".bi-sel").textContent = `${S.selected.size} of ${S.rows.length} ticked`; return; }
  if (el.classList.contains("bi-all")) { for (const r of S.rows.filter(matches)) el.checked ? S.selected.add(r.key) : S.selected.delete(r.key); return drawRows(body); }
  if (!el.dataset.k) return;
  const r = rowOf(el.dataset.k);
  const v = el.value.trim();
  if (el.dataset.f === "mainCategory") { setMain(r, v); return drawRows(body); }
  r[el.dataset.f] = el.type === "number" ? (v === "" ? null : Math.max(0, Number(v))) : v;
  if (el.dataset.f === "price") { restatus(r); drawRows(body); }
}

async function onClick(e, body) {
  const b = e.target.closest("[data-bulk],[data-photo]");
  if (!b) return;
  if (b.dataset.photo) return choosePhoto(rowOf(b.dataset.photo), body);
  const shown = S.rows.filter(matches), ticked = S.rows.filter((r) => S.selected.has(r.key));
  switch (b.dataset.bulk) {
    case "all": shown.forEach((r) => S.selected.add(r.key)); break;
    case "none": shown.forEach((r) => S.selected.delete(r.key)); break;
    case "cat": { const v = body.querySelector(".bi-cat").value.trim(); if (!v) return toast("Type a category", true); ticked.forEach((r) => (r.category = v)); toast(`Category set on ${ticked.length} rows`); break; }
    case "main": { const v = body.querySelector(".bi-main").value; if (!v) return toast("Choose a main category", true); ticked.forEach((r) => setMain(r, v)); toast(`${v} set on ${ticked.length} rows`); break; }
    case "stock": { const v = body.querySelector(".bi-stock").value; if (v === "") return toast("Type a stock number", true); ticked.forEach((r) => (r.stock = Math.max(0, parseInt(v, 10) || 0))); toast(`Stock set on ${ticked.length} rows`); break; }
    case "tp": { let n = 0; ticked.forEach((r) => { if ((r.price == null || r.price === "") && r.costPrice != null) { r.price = r.costPrice; restatus(r); n++; } }); toast(`${n} ticked rows now use the TP as the price`); break; }
  }
  drawRows(body);
}

async function choosePhoto(r, body) {
  const file = await pickPhoto();
  if (!file) return;
  try {
    const { url } = await post(`${BASE}/image`, { image: await shrinkPhoto(file, 1000) });
    r.images = [url, ...(r.images || []).filter((u) => u !== url)].slice(0, 10);
    toast("Photo added");
    drawRows(body);
  } catch (e) { toast(e.message, true); }
}

/* optional picture card: the category's colour, the product name and the category (canvas, no AI) */
function thumbnail(r) {
  const canvas = Object.assign(document.createElement("canvas"), { width: 400, height: 400 });
  const g = canvas.getContext("2d");
  let h = 0; for (const ch of r.category || "") h = (h * 31 + ch.charCodeAt(0)) % 360;
  g.fillStyle = `hsl(${h} 45% 92%)`; g.fillRect(0, 0, 400, 400);
  g.fillStyle = `hsl(${h} 45% 40%)`; g.fillRect(0, 0, 400, 64);
  g.fillStyle = "#fff"; g.font = "bold 22px system-ui, sans-serif"; g.fillText(String(r.category || "Product").slice(0, 28), 20, 41);
  g.fillStyle = "#1f2937"; g.font = "bold 28px system-ui, sans-serif";
  const words = String(r.name).split(/\s+/); let line = "", y = 130;
  for (const w of words) { if (g.measureText(`${line} ${w}`).width > 360 && line) { g.fillText(line, 20, y); y += 38; line = w; if (y > 320) break; } else line = line ? `${line} ${w}` : w; }
  if (y <= 320) g.fillText(line, 20, y);
  g.fillStyle = "#6b7280"; g.font = "20px system-ui, sans-serif"; g.fillText([r.brand, r.sku].filter(Boolean).join(" · ").slice(0, 34), 20, 375);
  return canvas.toDataURL("image/jpeg", 0.8);
}

/* ---------- step 3: save in batches ---------- */
async function stepSave() {
  if (S.busy) return;
  S.busy = true;
  S.step = 3;
  const rows = S.rows.filter((r) => S.selected.has(r.key));
  const batches = Math.ceil(rows.length / BATCH);
  const total = { created: 0, updated: 0, skipped: 0, failed: [] };
  const body = openModal({ title: "Bulk import products: 3 of 3 · Saving", wide: true, buttons: [], onSubmit: () => true });
  body.innerHTML = `<div class="bi-progress"><i style="width:0%"></i></div><p class="bi-status mt">Saving ${rows.length} products…</p><div class="bi-result"></div>`;
  const bar = body.querySelector(".bi-progress i"), status = body.querySelector(".bi-status");
  const batchId = `import-${Date.now().toString(36)}`;
  document.getElementById("modal").addEventListener("close", () => S.onDone?.(), { once: true }); // the list shows what was saved
  try {
    for (let i = 0; i < batches; i++) {
      const part = rows.slice(i * BATCH, (i + 1) * BATCH).map((r) => {
        const out = { key: r.key, sku: r.sku, name: r.name, category: r.category, categoryCode: r.categoryCode, mainCategory: r.mainCategory || "", subCategory: r.subCategory || "", format: r.format || "", platform: r.platform || "", audience: r.audience || "", categoryManual: !!r.categoryManual, brand: r.brand, packSize: r.packSize, costPrice: r.costPrice, price: r.price, discountPrice: r.discountPrice,
          stock: r.stock, description: r.description, notes: r.notes, info: r.info, size: r.size, colour: r.colour, variant: r.variant, variants: r.variants, images: r.images };
        if (S.thumbs && !(r.images || []).length) out.thumbnail = thumbnail(r);
        return out;
      });
      const res = await post(`${BASE}/commit`, { rows: part, mode: S.mode, missingPrice: S.missingPrice, defaultStock: S.defaultStock, file: S.files.map((f) => f.name).join(", "), batch: batchId });
      total.created += res.created; total.updated += res.updated; total.skipped += res.skipped; total.failed.push(...(res.failed || []));
      bar.style.width = `${Math.round(((i + 1) / batches) * 100)}%`;
      status.textContent = `Saved batch ${i + 1} of ${batches} · ${total.created} created · ${total.updated} updated · ${total.skipped} skipped`;
    }
    status.innerHTML = `<b>Done.</b> ${total.created} created · ${total.updated} updated · ${total.skipped} skipped${total.failed.length ? ` · ${total.failed.length} failed` : ""}.`;
    body.querySelector(".bi-result").innerHTML = total.failed.length ? `<div class="bi-warn">${total.failed.slice(0, 50).map((f) => `<div>${esc(rowOf(f.key)?.name || f.key)}: ${esc(f.error)}</div>`).join("")}</div>` : "";
    toast(`Imported: ${total.created} new, ${total.updated} updated`);
  } catch (e) {
    status.innerHTML = `<b>Stopped:</b> ${esc(e.message)}. ${total.created + total.updated} products were saved before this; run the import again with “Skip existing SKUs” to finish.`;
    toast(e.message, true);
  } finally {
    S.busy = false;
    document.getElementById("modalFoot").insertAdjacentHTML("beforeend", `<button type="button" class="btn" id="biClose">Finish</button>`);
    document.getElementById("biClose").onclick = closeModal;
  }
}
