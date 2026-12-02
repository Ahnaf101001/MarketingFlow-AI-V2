// Building blocks of the newer pages: a list with a form, tabs inside a page, number tiles, small charts.
//   resource(root, { title, api, columns, fields, actions })  = list + add + edit + delete
//   form(fields, values) / readFields(data, fields)           = a form from a list of fields
import { get, post, put, del } from "./api.js";
import { loading, withFace, esc, num, taka, table, empty, openModal, confirmBox, toast, options, onAction as listen, pill, dateTime, $ } from "./ui.js";
import { t } from "./i18n.js";
import { toInput, fromInput } from "./tz.js";
import { session } from "./app.js";
import { enter } from "./motion.js";

// Pages draw themselves again: a box keeps one listener, the newest handlers win
const bound = new WeakMap();
export function onAction(root, handlers) {
  const first = !bound.has(root);
  bound.set(root, handlers);
  if (first) listen(root, new Proxy({}, { get: (_o, k) => bound.get(root)[k] }));
}

// May this person do it? (the server decides again)
export const can = (p) => { const g = session.me?.perms || []; const [m] = p.split("."); return g.some((x) => x === "*" || x === p || x === `${m}.*`); };

export const head = (title, sub = "", buttons = "") => `<div class="page-head"><div><h1>${esc(t(title))}</h1>${sub ? `<p>${esc(t(sub))}</p>` : ""}</div><div class="row">${buttons}</div></div>`;
export const btn = (action, label, style = "", data = {}) => `<button type="button" class="btn ${style}" data-action="${action}" ${Object.entries(data).map(([k, v]) => `data-${k}="${esc(v)}"`).join(" ")}>${esc(t(label))}</button>`;
export const tile = (label, value, note = "") => `<div class="kpi"><div class="label">${esc(t(label))}</div><div class="value">${value ?? "–"}</div>${note ? `<p>${note}</p>` : ""}</div>`;
export const tiles = (list) => `<div class="kpis">${list.map((x) => tile(...x)).join("")}</div>`;
export const card = (title, body, sub = "") => `<div class="card">${title ? `<h3>${esc(t(title))}</h3>` : ""}${sub ? `<p class="sub">${esc(t(sub))}</p>` : ""}${body}</div>`;
export const money = (v, c = "৳") => (v == null ? "–" : c === "৳" ? taka(v) : `${esc(c)} ${num(v)}`);
export const when = (d) => (d ? dateTime(d) : "–");
const STATE_COLORS = { green: ["approved", "active", "paid", "Connected", "succeeded", "delivered", "completed", "ready", "sent", "done", "processed", "won", "resolved", "reviewed", "published", "adopted", "Low", "matched", "ok", "in_stock"], red: ["failed", "rejected", "High", "Critical", "Token Expired", "Restricted", "Provider Error", "Permission Missing", "mismatch", "blocked", "lost", "dead", "overdue"], yellow: ["pending", "requested", "Medium", "draft", "needs_review", "Action Required", "Rate Limited", "queued", "in_review", "verify", "due", "open", "held", "hold", "paused", "received", "created"], blue: ["running", "sent", "in_transit", "approved", "inspected", "pickup", "confirmed"] };
export const state = (s) => pill(s || "–", Object.entries(STATE_COLORS).find(([, l]) => l.includes(s))?.[0] || "grey");

/* ---------- forms ---------- */
// field = { name, label, type, options, required, hint, half, show }
// types: text, textarea, number, money, select, multi, check, date, datetime, list (comma separated), json, password, color, email
export function form(fields, v = {}) {
  const val = (f) => (f.name.includes(".") ? f.name.split(".").reduce((o, k) => o?.[k], v) : v[f.name]);
  return `<div class="kit-form">${fields.map((f) => {
    const x = val(f) ?? f.value ?? "";
    const label = `<label>${esc(t(f.label || f.name))}${f.required ? " *" : ""}</label>`;
    const hint = f.hint ? `<small class="muted">${esc(t(f.hint))}</small>` : "";
    const cls = f.half ? "half" : "";
    const req = f.required ? "required" : "";
    if (f.type === "note") return `<p class="small muted">${esc(t(f.label))}</p>`;
    if (f.type === "check") return `<div class="${cls}"><label class="check"><input type="checkbox" name="${f.name}" ${x ? "checked" : ""}> ${esc(t(f.label || f.name))}</label>${hint}</div>`;
    if (f.type === "select") return `<div class="${cls}">${label}<select name="${f.name}" ${req}>${options(f.options, x)}</select>${hint}</div>`;
    if (f.type === "multi") { const on = [].concat(x || []).map(String); return `<div class="${cls}">${label}<div class="kit-multi">${f.options.map((o) => { const [k, l] = Array.isArray(o) ? o : [o, o]; return `<label class="check"><input type="checkbox" name="${f.name}[]" value="${esc(k)}" ${on.includes(String(k)) ? "checked" : ""}> ${esc(l)}</label>`; }).join("") || `<span class="small muted">–</span>`}</div>${hint}</div>`; }
    if (f.type === "textarea") return `<div class="${cls}">${label}<textarea name="${f.name}" rows="${f.rows || 4}" ${req}>${esc(x)}</textarea>${hint}</div>`;
    if (f.type === "list") return `<div class="${cls}">${label}<input name="${f.name}" value="${esc([].concat(x || []).join(", "))}" placeholder="${esc(f.placeholder || "a, b, c")}" ${req}>${hint}</div>`;
    if (f.type === "json") return `<div class="${cls}">${label}<textarea name="${f.name}" rows="${f.rows || 8}" class="mono">${esc(JSON.stringify(x || f.value || {}, null, 2))}</textarea>${hint}</div>`;
    const type = { money: "number", datetime: "datetime-local" }[f.type] || f.type || "text";
    const shown = type === "date" && x ? String(x).slice(0, 10) : type === "datetime-local" && x ? toInput(x) : x;
    return `<div class="${cls}">${label}<input type="${type}" name="${f.name}" value="${esc(shown)}" ${type === "number" ? 'step="any"' : ""} placeholder="${esc(f.placeholder || "")}" ${req}>${hint}</div>`;
  }).join("")}</div>`;
}
export function readFields(data, fields) {
  const out = {};
  for (const f of fields) {
    if (f.type === "note") continue;
    let v = data[f.name];
    if (f.type === "multi") v = data[f.name] || [];
    if (f.type === "list") v = String(v || "").split(/[,\n]/).map((x) => x.trim()).filter(Boolean);
    if (f.type === "json") { try { v = JSON.parse(v || "{}"); } catch { throw new Error(`${f.label || f.name}: not valid JSON`); } }
    if (f.type === "datetime" && v) v = fromInput(v)?.toISOString() || null;
    if (["select", "date", "datetime"].includes(f.type) && v === "") v = f.nullable === false ? "" : null;
    if (f.name.includes(".")) { const [a, b] = f.name.split("."); (out[a] ||= {})[b] = v; } else out[f.name] = v;
  }
  return out;
}
// A pop-up with a form. save(values) may throw; the pop-up then stays open.
export function ask(title, fields, { values = {}, label = "Save", wide = false, extra = "", buttons, save }) {
  return openModal({ title: t(title), wide, body: form(fields, values) + extra, buttons: buttons || [["save", t(label)]], onSubmit: (d, b) => save(readFields(d, fields), b, d) });
}

/* ---------- list + add + edit + delete ---------- */
export async function resource(root, { title, sub, api, columns, fields = [], addLabel = "Add", actions = {}, rowActions = () => "", locked = () => false, top = "", perm, canDelete = true, wide = false, load, emptyText, onSaved, rows: pick = (x) => x, values = (x) => x, beforeSave = (x) => x }) {
  let rows = [];
  const edit = perm ? can(perm) : true;
  const getFields = async (row) => (typeof fields === "function" ? fields(row) : fields);
  const draw = async () => {
    rows = pick(await get(load || api));
    root.innerHTML = head(title, sub, (edit && fields ? btn("add", addLabel) : "") + top) + card("", table([...columns, ["", (r) => `<div class="row kit-actions">${rowActions(r)}${edit && fields && !locked(r) ? btn("edit", "Edit", "sm light", { id: r._id }) : ""}${edit && canDelete && !locked(r) ? btn("remove", "Delete", "sm light", { id: r._id }) : ""}</div>`]], rows, { emptyText: t(emptyText || "Nothing here yet") }));
  };
  onAction(root, {
    add: async () => { const f = await getFields(null); ask(addLabel, f, { wide, save: async (d) => { const r = await post(api, beforeSave(d)); toast(t("Saved")); onSaved?.(r); await draw(); } }); },
    edit: async (el) => { const row = rows.find((x) => x._id === el.dataset.id); const f = await getFields(row); ask("Edit", f, { values: values(row), wide, save: async (d) => { const r = await put(`${api}/${row._id}`, beforeSave(d)); toast(t("Saved")); onSaved?.(r); await draw(); } }); },
    remove: async (el) => { if (!(await confirmBox(t("Delete this?"), t("Delete")))) return; await del(`${api}/${el.dataset.id}`); await draw(); },
    ...Object.fromEntries(Object.entries(actions).map(([k, fn]) => [k, (el) => fn(rows.find((x) => x._id === el.dataset.id), draw, el)])),
  });
  await draw();
  return draw;
}

// Tabs inside a page: tabs(root, [["id","Label", async (box) => …]], start)
export async function tabs(root, list, start) {
  const usable = list.filter((x) => !x[3] || can(x[3]));
  let open = usable.find((x) => x[0] === start)?.[0] || usable[0]?.[0];
  root.innerHTML = `<div class="tabs">${usable.map(([id, label]) => `<button class="tab" data-tab="${id}">${esc(t(label))}</button>`).join("")}</div><div class="tab-box"></div>`;
  const show = async (id) => {
    open = id;
    root.querySelectorAll(".tab").forEach((b) => b.classList.toggle("on", b.dataset.tab === id));
    const box = document.createElement("div");
    root.querySelector(".tab-box").replaceChildren(box);
    box.innerHTML = loading();
    try { await usable.find((x) => x[0] === id)[2](box); if (id === open) enter(box); } catch (e) { box.innerHTML = card("", empty(t("Couldn't load this"), e.message)); }
  };
  root.querySelector(".tabs").addEventListener("click", (e) => { const b = e.target.closest("[data-tab]"); if (b) show(b.dataset.tab); });
  if (open) await show(open); else root.innerHTML = empty(t("No access"), t("Your role doesn't include this page"));
}

/* ---------- charts (plain SVG, one series) ---------- */
export function bars(rows, { label, value, format = num, height = 150 } = {}) {
  if (!rows.length) return empty(t("No data in this period"));
  const max = Math.max(...rows.map((r) => Number(r[value]) || 0), 1), w = Math.max(8, Math.min(36, 720 / rows.length));
  return `<div class="kit-chart" role="img" aria-label="${esc(value)}"><svg viewBox="0 0 ${rows.length * w + 8} ${height + 22}" width="100%" height="${height + 22}" preserveAspectRatio="none">${rows.map((r, i) => { const h = Math.max(1, ((Number(r[value]) || 0) / max) * height); return `<rect x="${i * w + 4}" y="${height - h}" width="${w - 3}" height="${h}" rx="3" fill="var(--accent)"><title>${esc(r[label])}: ${esc(format(r[value]))}</title></rect>`; }).join("")}</svg><div class="row between small muted"><span>${esc(rows[0][label])}</span><span>max ${esc(format(max))}</span><span>${esc(rows[rows.length - 1][label])}</span></div></div>`;
}
export const meter = (pct) => `<div class="kit-meter" role="meter" aria-valuenow="${pct}" aria-valuemin="0" aria-valuemax="100"><i style="width:${Math.min(100, Math.max(0, pct || 0))}%;background:${pct >= 100 ? "var(--red)" : pct >= 90 ? "var(--amber)" : "var(--accent)"}"></i></div>`;
export const kv = (o) => `<dl class="kit-kv">${Object.entries(o).filter(([, v]) => v !== undefined && v !== null && v !== "").map(([k, v]) => `<dt>${esc(t(k))}</dt><dd>${esc(Array.isArray(v) ? v.join(", ") : typeof v === "object" ? JSON.stringify(v) : v)}</dd>`).join("")}</dl>`;

export async function upload(url, file, extra = {}) {
  const f = new FormData();
  f.append("file", file);
  for (const [k, v] of Object.entries(extra)) f.append(k, v);
  const res = await fetch(url, { method: "POST", credentials: "same-origin", body: f });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || "Upload failed");
  return data;
}
export const shot = (id) => `/api/creative/assets/${esc(id)}/file`; // a library picture
export { withFace, get, post, put, del, esc, num, taka, table, empty, openModal, confirmBox, toast, options, pill, dateTime, $, t };
