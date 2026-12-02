// Calendar: month, week, day, list, and by campaign or occasion. Everything is in the shop's timezone.
// Drag a post (or an idea of the Studio) to another day or hour; a scheduled post asks to confirm the new time.
// Tick posts to schedule many at once (the copy is looked at first when it goes to two platforms).
import { get, post } from "../api.js";
import { esc, onAction, toast, openModal, confirmBox, options, empty, pill, debounce } from "../ui.js";
import { openPostEditor } from "../postEditor.js";
import { can } from "../kit.js";
import { ymdIn, hmIn, at, addDays, weekday, todayIn, show, showDay, zoneLabel, zoneName, toInput, fromInput } from "../tz.js";
import { t } from "../i18n.js";

const VIEWS = [["month", "Month"], ["week", "Week"], ["day", "Day"], ["list", "List"], ["campaign", "Campaigns"], ["season", "Occasions"]];
const DAYS = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];
// Days shops in Bangladesh plan for. Movable feasts are typed by the shop as the occasion of a post.
const SEASONS = [["02-14", "Valentine's Day"], ["02-21", "Mother Language Day"], ["03-26", "Independence Day"], ["04-14", "Pohela Boishakh"], ["05-01", "May Day"], ["11-11", "11.11 sale"], ["11-28", "Black Friday"], ["12-16", "Victory Day"], ["12-31", "Year end"]];
let view = localStorage.getItem("mf_cal_view") || "month", day = null, filters = {}, meta = null, posts = [], drafts = [], ideas = [], saved = [];
const picked = new Set();

const range = () => {
  if (view === "day") return [day, addDays(day, 1)];
  if (view === "week") { const s = addDays(day, -weekday(day)); return [s, addDays(s, 7)]; }
  const first = `${day.slice(0, 7)}-01`;
  if (view === "month") { const s = addDays(first, -weekday(first)); return [s, addDays(s, 42)]; }
  return [addDays(first, -31), addDays(first, 92)]; // list, campaigns, occasions: about four months
};
const step = (n) => { day = view === "day" ? addDays(day, n) : view === "week" ? addDays(day, 7 * n) : (() => { const [y, m] = day.split("-").map(Number); const d = new Date(Date.UTC(y, m - 1 + n, 1)); return d.toISOString().slice(0, 10); })(); };
const titleText = () => (view === "day" ? showDay(day, { weekday: "long", day: "numeric", month: "long", year: "numeric" }) : view === "week" ? (() => { const [a, b] = range(); return `${showDay(a, { day: "numeric", month: "short" })} – ${showDay(addDays(b, -1), { day: "numeric", month: "short", year: "numeric" })}`; })() : showDay(day, { month: "long", year: "numeric" }));
const color = (id) => { let h = 0; for (const c of String(id || "")) h = (h * 31 + c.charCodeAt(0)) % 360; return id ? `hsl(${h} 55% 48%)` : "var(--line)"; };
const nameOf = (list, id) => (list || []).find((x) => x._id === id)?.name || "";
const text = (p) => p.title || p.text?.slice(0, 40) || t("Untitled");
const movable = (p) => !["Publishing", "Published", "Partly published"].includes(p.status);

export async function render(root) {
  day ||= todayIn();
  meta = await get("/api/content/filters");
  saved = await get("/api/me/filters?page=calendar").catch(() => []);
  onAction(root, {
    view: (el) => { view = el.dataset.v; localStorage.setItem("mf_cal_view", view); picked.clear(); return draw(root); },
    prev: () => { step(-1); return draw(root); },
    next: () => { step(1); return draw(root); },
    today: () => { day = todayIn(); return draw(root); },
    goDay: (el) => { day = el.dataset.day; view = "day"; return draw(root); },
    open: (el) => openPostEditor({ _id: el.dataset.id }, { onDone: () => draw(root) }),
    add: (el) => openPostEditor(null, { date: at(el.dataset.day, el.dataset.hm || "19:00"), preset: { campaignId: filters.campaignId || null, brandId: filters.brandId || null, occasion: el.dataset.occasion || "" }, onDone: () => draw(root) }),
    idea: async (el) => { const i = ideas.find((x) => x._id === el.dataset.id); const p = await post(`/api/marketing/ideas/${i._id}/draft`); await openPostEditor({ _id: p._id }, { date: i.date, onDone: () => draw(root) }); },
    pick: (el) => { const on = !picked.has(el.dataset.id); picked[on ? "add" : "delete"](el.dataset.id); setTimeout(() => { el.checked = on; }); bulkBar(root); },
    all: () => { const list = shown().filter(movable); if (picked.size >= list.length) picked.clear(); else list.forEach((p) => picked.add(p._id)); return draw(root, false); },
    bulk: () => bulk(root),
    clear: () => { filters = {}; return draw(root); },
    save: () => openModal({ title: t("Save this filter"), body: `<label>${t("Name")}</label><input name="name" required>`, onSubmit: async (f) => { await post("/api/me/filters", { page: "calendar", name: f.name, filter: filters }); saved = await get("/api/me/filters?page=calendar"); await draw(root); } }),
  });
  const redraw = debounce(() => draw(root), 250);
  root.addEventListener("change", (e) => {
    if (e.target.dataset.f) { if (e.target.value) filters[e.target.dataset.f] = e.target.value; else delete filters[e.target.dataset.f]; redraw(); }
    if (e.target.dataset.saved !== undefined) { filters = { ...(saved.find((x) => x._id === e.target.value)?.filter || {}) }; redraw(); }
  });
  // drag and drop: to a day (the time stays) or to an hour of the week / day view
  root.addEventListener("dragstart", (e) => { const el = e.target.closest?.("[draggable][data-id]"); if (el) e.dataTransfer.setData("text/plain", `${el.dataset.kind || "post"}:${el.dataset.id}`); });
  const cell = (e) => e.target.closest?.("[data-drop]");
  root.addEventListener("dragover", (e) => { const c = cell(e); if (c) { e.preventDefault(); c.classList.add("drop"); } });
  root.addEventListener("dragleave", (e) => cell(e)?.classList.remove("drop"));
  root.addEventListener("drop", async (e) => {
    const c = cell(e);
    if (!c) return;
    e.preventDefault();
    c.classList.remove("drop");
    const [kind, id] = e.dataTransfer.getData("text/plain").split(":");
    try { if (kind === "idea") await moveIdea(id, c.dataset.drop); else await move(id, c.dataset.drop, c.dataset.hm); } catch (err) { toast(err.message, true); }
    await draw(root);
  });
  // without a mouse: "m" on a post asks for the new time
  root.addEventListener("keydown", (e) => { const el = e.target.closest?.(".cal-post[data-id]"); if (el && e.key === "m") { e.preventDefault(); askTime(el.dataset.id, () => draw(root)); } });
  await draw(root);
}

async function moveIdea(id, d) {
  await (await import("../api.js")).put(`/api/marketing/ideas/${id}`, { date: at(d, "19:00").toISOString() });
  toast(t("Moved"));
}
// The new time is shown in the shop's timezone and confirmed for posts that are already scheduled
async function move(id, d, hm) {
  const p = [...posts, ...drafts].find((x) => x._id === id);
  if (!p) return;
  const when = at(d, hm || (p.scheduledAt ? hmIn(p.scheduledAt) : "19:00"));
  if (p.scheduledAt && +new Date(p.scheduledAt) === +when) return;
  if (p.status === "Scheduled") {
    const here = Intl.DateTimeFormat().resolvedOptions().timeZone, other = here !== zoneName() ? `\n${t("Your computer")}: ${when.toLocaleString("en-GB", { weekday: "short", day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" })} (${here})` : "";
    if (!(await confirmBox(`${t("Publish")} "${text(p)}" ${t("at")} ${show(when, { weekday: "long", day: "numeric", month: "long", hour: "2-digit", minute: "2-digit" })}, ${zoneLabel()}?${other}`, t("Move"), false))) return;
  }
  const r = await post(`/api/content/${id}/move`, { scheduledAt: when.toISOString(), timezone: zoneName() });
  toast([t("Moved"), ...(r.warnings || [])].join(" · "));
}
function askTime(id, done) {
  const p = [...posts, ...drafts].find((x) => x._id === id);
  openModal({ title: text(p), body: `<label>${t("New date and time")} · ${esc(zoneLabel())}</label><input type="datetime-local" name="when" value="${toInput(p.scheduledAt || at(todayIn(), "19:00"))}" required>`, buttons: [["save", t("Move")]], onSubmit: async (f) => { const w = fromInput(f.when); await move(id, ymdIn(w), hmIn(w)); await done(); } });
}

const shown = () => [...posts].sort((a, b) => new Date(a.scheduledAt) - new Date(b.scheduledAt));
async function load() {
  const [a, b] = range(), q = new URLSearchParams({ ...filters, from: at(a).toISOString(), to: at(b).toISOString() });
  const free = new URLSearchParams({ ...filters, status: "Draft,Approved,Needs Review" });
  [posts, drafts, ideas] = await Promise.all([get(`/api/content?${q}`), get(`/api/content?${free}`).then((x) => x.filter((p) => !p.scheduledAt)), can("content.view") ? get(`/api/marketing/ideas?status=idea&from=${at(a).toISOString()}&to=${at(b).toISOString()}`).catch(() => []) : []]);
  if (filters.status && !/Draft|Approved|Needs Review/.test(filters.status)) drafts = [];
  if (Object.keys(filters).length) ideas = ideas.filter((i) => (!filters.brandId || i.brandId === filters.brandId) && (!filters.pillarId || i.pillar === nameOf(meta.pillars, filters.pillarId)) && (!filters.campaignId || i.campaignId === filters.campaignId) && Object.keys(filters).every((k) => ["brandId", "pillarId", "campaignId"].includes(k)));
}

const chip = (p, { time = true, box = true } = {}) => `<div class="cal-post ${p.status.split(" ")[0]}" style="border-left-color:${color(p.campaignId)}" ${movable(p) && can("content.edit") ? 'draggable="true"' : ""} tabindex="0" role="button" data-action="open" data-id="${p._id}" title="${esc(`${p.status}${p.campaignId ? ` · ${nameOf(meta.campaigns, p.campaignId)}` : ""}${p.occasion ? ` · ${p.occasion}` : ""} · ${p.targets.map((x) => x.accountName).join(", ")}`)}">${box && movable(p) && can("content.publish") ? `<input type="checkbox" aria-label="${esc(t("Choose"))}" data-action="pick" data-id="${p._id}" ${picked.has(p._id) ? "checked" : ""}>` : ""}${p.assetIds?.[0] ? `<img src="/api/creative/assets/${p.assetIds[0]}/file" alt="" loading="lazy">` : ""}${time && p.scheduledAt ? `<b>${hmIn(p.scheduledAt)}</b> ` : ""}${esc(text(p))}</div>`;
const ideaChip = (i) => `<div class="cal-post idea" draggable="true" data-kind="idea" data-id="${i._id}" tabindex="0" role="button" data-action="idea" title="${esc(t("Idea: click to make a draft"))}">💡 ${esc(i.topic)}</div>`;
const season = (d) => SEASONS.find(([md]) => d.slice(5) === md)?.[1] || "";

function monthView() {
  const [a] = range(), today = todayIn();
  return `<div class="card"><div class="calendar">${DAYS.map((d) => `<div class="cal-head">${t(d)}</div>`).join("")}${Array.from({ length: 42 }, (_, i) => addDays(a, i)).map((d) => {
    const mine = shown().filter((p) => ymdIn(p.scheduledAt) === d), soon = ideas.filter((i) => i.date && ymdIn(i.date) === d);
    return `<div class="cal-day ${d.slice(0, 7) !== day.slice(0, 7) ? "other" : ""} ${d === today ? "today" : ""}" data-drop="${d}"><div class="row between"><button type="button" class="link" data-action="goDay" data-day="${d}"><b>${Number(d.slice(8))}</b></button>${can("content.edit") ? `<button type="button" class="btn sm light cal-add" data-action="add" data-day="${d}" aria-label="${esc(`${t("New post")} ${d}`)}">+</button>` : ""}</div>${season(d) ? `<div class="small muted">🎉 ${esc(season(d))}</div>` : ""}${mine.map((p) => chip(p)).join("")}${soon.map(ideaChip).join("")}</div>`;
  }).join("")}</div></div>`;
}
function hourView() {
  const [a, b] = range(), list = [];
  for (let d = a; d < b; d = addDays(d, 1)) list.push(d);
  const hours = Array.from({ length: 24 }, (_, h) => h), used = new Set(shown().map((p) => Number(hmIn(p.scheduledAt).slice(0, 2))));
  const rows = hours.filter((h) => (h >= 7 && h <= 23) || used.has(h));
  const today = todayIn();
  return `<div class="card cal-scroll"><div class="cal-hours" style="--days:${list.length}"><div></div>${list.map((d) => `<div class="cal-head ${d === today ? "today" : ""}"><button type="button" class="link" data-action="goDay" data-day="${d}">${showDay(d, { weekday: "short", day: "numeric", month: "short" })}</button>${season(d) ? `<div class="small muted">🎉 ${esc(season(d))}</div>` : ""}${ideas.filter((i) => i.date && ymdIn(i.date) === d).map(ideaChip).join("")}</div>`).join("")}
    ${rows.map((h) => { const hm = `${String(h).padStart(2, "0")}:00`; return `<div class="cal-hour">${hm}</div>${list.map((d) => `<div class="cal-cell" data-drop="${d}" data-hm="${hm}">${shown().filter((p) => ymdIn(p.scheduledAt) === d && Number(hmIn(p.scheduledAt).slice(0, 2)) === h).map((p) => chip(p)).join("")}${can("content.edit") ? `<button type="button" class="cal-plus" data-action="add" data-day="${d}" data-hm="${hm}" aria-label="${esc(`${t("New post")} ${d} ${hm}`)}">+</button>` : ""}</div>`).join("")}`; }).join("")}</div></div>`;
}
function listView() {
  const rows = shown();
  if (!rows.length) return `<div class="card">${empty(t("No posts here"), t("Change the filters or the month"))}</div>`;
  return `<div class="card"><div class="table"><table><thead><tr><th>${can("content.publish") ? `<button type="button" class="btn sm light" data-action="all">${t("All")}</button>` : ""}</th><th>${t("When")}</th><th>${t("Post")}</th><th>${t("Accounts")}</th><th>${t("Campaign")}</th><th>${t("Pillar")}</th><th>${t("Owner")}</th><th>${t("Status")}</th></tr></thead><tbody>${rows.map((p) => `<tr><td>${movable(p) && can("content.publish") ? `<input type="checkbox" data-action="pick" data-id="${p._id}" ${picked.has(p._id) ? "checked" : ""} aria-label="${esc(t("Choose"))}">` : ""}</td><td>${show(p.scheduledAt, { weekday: "short", day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" })}</td><td><button type="button" class="link" data-action="open" data-id="${p._id}">${esc(text(p))}</button>${p.occasion ? ` ${pill(p.occasion, "purple")}` : ""}</td><td>${esc(p.targets.map((x) => x.accountName).join(", ") || "–")}</td><td>${esc(nameOf(meta.campaigns, p.campaignId) || "–")}</td><td>${esc(nameOf(meta.pillars, p.pillarId) || "–")}</td><td>${esc(nameOf(meta.owners, p.ownerId) || "–")}</td><td>${pill(t(p.status), p.status === "Published" ? "green" : p.status === "Failed" ? "red" : p.status === "Scheduled" ? "blue" : "yellow")}</td></tr>`).join("")}</tbody></table></div></div>`;
}
// One row per campaign (or occasion) with its posts in order
function groupView() {
  const byOccasion = view === "season";
  const groups = new Map();
  for (const p of [...shown(), ...drafts]) { const k = byOccasion ? p.occasion || "" : p.campaignId || ""; groups.set(k, [...(groups.get(k) || []), p]); }
  const ideasOf = new Map(); if (!byOccasion) for (const i of ideas) { const k = i.campaignId || ""; ideasOf.set(k, [...(ideasOf.get(k) || []), i]); if (!groups.has(k)) groups.set(k, []); } // ideas sit with the posts of their campaign (FR-MKT-PLN-03)
  if (byOccasion) for (const [md, name] of SEASONS) { const [a, b] = range(); for (const y of [a.slice(0, 4), b.slice(0, 4)]) { const d = `${y}-${md}`; if (d >= a && d < b && ![...groups.keys()].some((k) => k.startsWith(name))) groups.set(`${name}|${d}`, []); } }
  else for (const c of meta.campaigns) if (["active", "paused", "draft", "in_review"].includes(c.status) && !groups.has(c._id)) groups.set(c._id, []);
  const keys = [...groups.keys()].sort((x, y) => (x === "") - (y === "") || groups.get(y).length - groups.get(x).length);
  return keys.map((k) => {
    const c = byOccasion ? null : meta.campaigns.find((x) => x._id === k), [label, date] = byOccasion ? k.split("|") : [c?.name];
    return `<div class="card cal-group" style="border-left:4px solid ${color(k)}"><div class="row between"><div><h3>${esc(label || (byOccasion ? t("No occasion") : t("No campaign")))}</h3><p class="small muted">${c ? `${esc(c.status)}${c.startAt ? ` · ${show(c.startAt, { day: "numeric", month: "short" })} – ${c.endAt ? show(c.endAt, { day: "numeric", month: "short" }) : "…"}` : ""} · ` : date ? `${showDay(date, { day: "numeric", month: "long", year: "numeric" })} · ` : ""}${groups.get(k).length} ${t("posts")}${(ideasOf.get(k) || []).length ? ` · ${ideasOf.get(k).length} ${t("ideas")}` : ""}</p></div>${can("content.edit") ? `<button type="button" class="btn sm light" data-action="add" data-day="${date || todayIn()}" data-occasion="${esc(byOccasion ? label : "")}">+ ${t("Post")}</button>` : ""}</div><div class="cal-line">${groups.get(k).map((p) => `<div class="cal-line-item"><span class="small muted">${p.scheduledAt ? show(p.scheduledAt, { day: "numeric", month: "short" }) : t("no date")}</span>${chip(p)}</div>`).join("")}${(ideasOf.get(k) || []).map((i) => `<div class="cal-line-item"><span class="small muted">${i.date ? show(i.date, { day: "numeric", month: "short" }) : t("no date")}</span>${ideaChip(i)}</div>`).join("")}${groups.get(k).length || (ideasOf.get(k) || []).length ? "" : `<p class="small muted">${t("Nothing planned yet")}</p>`}</div></div>`;
  }).join("") || `<div class="card">${empty(t("Nothing planned yet"))}</div>`;
}

function bulkBar(root) {
  const bar = root.querySelector("#calBulk");
  if (!bar) return;
  bar.hidden = !picked.size;
  bar.innerHTML = picked.size ? `<b>${picked.size}</b> ${t("chosen")} <button type="button" class="btn sm" data-action="bulk">${t("Schedule them")}</button>` : "";
}
// Many posts at once. Posts that go to Facebook and Instagram with the same text are shown first, to be read and confirmed.
async function bulk(root) {
  const rows = [...posts, ...drafts].filter((p) => picked.has(p._id)).sort((a, b) => new Date(a.scheduledAt || 0) - new Date(b.scheduledAt || 0));
  const two = rows.filter((p) => new Set(p.targets.map((x) => x.platform)).size > 1), none = rows.filter((p) => !p.targets.length);
  openModal({
    title: `${t("Schedule")} ${rows.length} ${t("posts")}`, wide: true, buttons: [["go", t("Schedule")]],
    body: `<div class="grid2"><div><label>${t("First post")} · ${esc(zoneLabel())}</label><input type="datetime-local" name="start" value="${toInput(at(addDays(todayIn(), 1), "10:00"))}" required></div><div><label>${t("Then one every")}</label><select name="every">${options([[1, "hour"], [3, "3 hours"], [6, "6 hours"], [12, "12 hours"], [24, "day"], [48, "2 days"], [168, "week"]], 24)}</select></div></div>
      ${none.length ? `<p class="note mt">${none.length} ${t("have no account yet and will be skipped")}</p>` : ""}
      ${two.length ? `<h4 class="mt">${t("Read the copy")}</h4><p class="small muted">${t("These go to Facebook and Instagram with the same text. Links can't be clicked on Instagram, and captions end at 2,200 letters.")}</p><div class="cal-review">${two.map((p) => `<div class="box"><b>${esc(text(p))}</b><div class="small muted">${esc(p.targets.map((x) => x.accountName).join(", "))} · ${p.text.length} ${t("letters")}${/https?:\/\//.test(p.text) ? ` · ${pill(t("has a link"), "yellow")}` : ""}${p.text.length > 2200 ? ` · ${pill(t("too long for Instagram"), "red")}` : ""}</div><p class="pre small">${esc(p.text)}</p><p class="small">${esc((p.hashtags || []).join(" "))}</p></div>`).join("")}</div><label class="check"><input type="checkbox" name="ok" required> ${t("I read the copy; it fits both platforms")}</label>` : ""}`,
    onSubmit: async (f) => {
      const start = fromInput(f.start);
      const r = await post("/api/content/posts/bulk", { ids: rows.map((p) => p._id), start: start.toISOString(), everyHours: Number(f.every), copyReviewed: !!f.ok });
      const bad = r.filter((x) => !x.ok);
      picked.clear();
      toast(`${r.length - bad.length} ${t("scheduled")}${bad.length ? ` · ${bad.length} ${t("not")}: ${bad[0].error}` : ""}`, bad.length === r.length);
      await draw(root);
    },
  });
}

async function draw(root, reload = true) {
  if (reload) await load();
  const sel = (key, label, list, names = (x) => x.name) => (list?.length ? `<select data-f="${key}" aria-label="${esc(t(label))}">${options([["", t(label)], ...list.map((x) => (typeof x === "string" ? [x, t(x)] : [x._id, names(x)]))], filters[key] || "")}</select>` : "");
  const acc = (platform) => meta.accounts.filter((a) => a.platform === platform);
  const n = Object.keys(filters).length;
  root.innerHTML = `
    <div class="page-head"><div><h1>${t("Calendar")}</h1><p>${t("Times are in")} ${esc(zoneLabel())}. ${t("Drag posts to move them; scheduled posts publish by themselves.")}</p></div>
      <div class="row">${can("content.edit") ? `<button type="button" class="btn" data-action="add" data-day="${view === "day" ? day : todayIn()}">+ ${t("New post")}</button>` : ""}</div></div>
    <div class="row between cal-bar"><div class="tabs">${VIEWS.map(([v, l]) => `<button type="button" class="tab ${v === view ? "on" : ""}" data-action="view" data-v="${v}">${t(l)}</button>`).join("")}</div>
      <div class="row"><button type="button" class="btn light" data-action="prev" aria-label="${esc(t("Back"))}">‹</button><b class="cal-title">${esc(titleText())}</b><button type="button" class="btn light" data-action="next" aria-label="${esc(t("Next"))}">›</button><button type="button" class="btn light" data-action="today">${t("Today")}</button></div></div>
    <div class="filters cal-filters">${sel("accountId", "All Pages", acc("Facebook"), (a) => a.accountName)}${sel("accountId", "All Instagram", acc("Instagram"), (a) => `${a.accountName} (IG)`)}${sel("brandId", "All brands", meta.brands)}${sel("campaignId", "All campaigns", meta.campaigns)}${sel("pillarId", "All pillars", meta.pillars)}${sel("ownerId", "All owners", meta.owners)}${sel("status", "All states", meta.statuses)}${sel("platform", "All platforms", ["Facebook", "Instagram"])}${sel("occasion", "All occasions", meta.occasions)}
      ${saved.length ? `<select data-saved aria-label="${esc(t("Saved filters"))}">${options([["", t("Saved filters")], ...saved.map((x) => [x._id, x.name])], "")}</select>` : ""}${n ? `<button type="button" class="btn sm light" data-action="clear">${t("Clear")} (${n})</button><button type="button" class="btn sm light" data-action="save">${t("Save filter")}</button>` : ""}</div>
    <div class="note cal-bulk" id="calBulk" hidden></div>
    ${view === "month" ? monthView() : view === "week" || view === "day" ? hourView() : view === "list" ? listView() : groupView()}
    ${drafts.length && ["month", "week", "day"].includes(view) ? `<div class="card"><h3>${t("Drafts without a date")}</h3><p class="sub">${t("Drag one onto a day to plan it.")}</p><div class="row wrap">${drafts.slice(0, 40).map((p) => chip(p, { time: false })).join("")}</div></div>` : ""}`;
  bulkBar(root);
}
