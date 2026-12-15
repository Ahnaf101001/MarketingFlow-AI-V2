// App start: login screen, menu, and switching pages.
// Each page lives in js/pages/<name>.js and exports render(root, params).
// Two looks:
//   - Computer: side menu with 6 places; pages from js/pages/.
//   - Phone (≤ 800px wide): an app-like version. Bottom bar Home · Chats · Orders · Products · More.
//     Home, Orders, Products and More have their own phone screens in js/mobile/; other pages are shared.
import { get, post, onMfa } from "./api.js";
import { $, esc, icon, toast, openModal, dateTime, loading } from "./ui.js";
import { applyTheme } from "./theme.js";
import { startAlerts, drawAlertsBox } from "./alerts.js";
import { t, setLanguage, language } from "./i18n.js";
import { enter } from "./motion.js";
import { setZone } from "./tz.js";

applyTheme(); // the shop's colours (Setup → Look), before anything is drawn

// No inline handlers anywhere (the Content-Security-Policy allows only script files):
//   <form data-nosubmit>        Enter in a field never reloads the page
//   <img data-onerr="text">     a photo that can't load becomes that text (data-onerr-class = its class); "remove" = gone
document.addEventListener("submit", (e) => { if (e.target.matches?.("form[data-nosubmit]")) e.preventDefault(); });
document.addEventListener("error", (e) => {
  const img = e.target;
  if (img?.tagName !== "IMG" || !img.dataset.onerr) return;
  if (img.dataset.onerr === "remove") return img.remove();
  const el = document.createElement(img.dataset.onerrClass ? "div" : "span");
  if (img.dataset.onerrClass) el.className = img.dataset.onerrClass;
  el.textContent = img.dataset.onerr;
  img.replaceWith(el);
}, true); // capture: error events don't bubble

// The menu has 6 places. Some hold more than one page, shown as tabs at the top of the page.
//   [menu id, menu label, [[page id, tab label], …]]   the first page opens when the menu item is clicked
// a 3rd value on a page = the permission needed to see it (the server checks again)
const MENU_ALL = [
  ["overview", "Home", [["overview", "Home"], ["approvals", "Approvals"]]],
  ["inbox", "Inbox", [["inbox", "Chats", "inbox.view"], ["comments", "Comments", "comments.view"], ["support", "Support", "inbox.view"]]],
  ["orders", "Sales", [["orders", "Orders", "orders.view"], ["customers", "Customers", "customers.view"], ["crm", "CRM", "customers.view"]]],
  ["inventory", "Products", [["inventory", "Products", "catalogue.view"], ["catalogue", "Catalogue", "catalogue.view"], ["stock", "Inventory", "inventory.view"]]],
  ["operations", "Operations", [["ops", "Dashboard", "fulfilment.view"], ["fulfilment", "Fulfilment", "fulfilment.view"], ["returns", "Returns", "returns.view"], ["payments", "Payments", "payments.view"], ["risk", "Risk", "risk.view"]]],
  ["content", "Marketing", [["content", "Posts", "content.view"], ["calendar", "Calendar", "content.view"], ["studio", "Studio", "content.view"], ["library", "Library", "media.view"], ["variants", "Variants", "media.view"], ["brand", "Brand", "brand.view"], ["ads", "Ads", "ads.view"]]],
  ["analytics", "Analytics", [["analytics", "Analytics", "analytics.view"]]],
  ["suite", "AI Agent", [["suite", "AI Sales Suite"]]], // DIT-AISA-SRS-001 (pages/salesSuite.js); each tab checks its own permission
  ["setup", "Setup", [["accounts", "Connections", "accounts.view"], ["health", "Health", "accounts.view"], ["onboarding", "Start", "settings.view"], ["knowledge", "Knowledge", "knowledge.view"], ["train", "AI Training", "knowledge.view"], ["settings", "Settings", "settings.view"], ["policies", "Policies", "settings.edit"], ["look", "Look", "settings.view"]]],
  ["platform", "Workspace", [["security", "Security"], ["team", "Team", "users.view"], ["automation", "Automation", "automation.view"], ["billing", "Billing", "billing.view"], ["agency", "Agency", "agency.view"], ["audit", "Audit", "audit.view"]]],
];
// Pages that share one file: page -> [file, export]
const MODULES = {
  approvals: ["platform", "approvals"], knowledge: ["platform", "knowledge"], support: ["platform", "support"], catalogue: ["platform", "catalogue"], automation: ["platform", "automation"], team: ["platform", "team"], agency: ["platform", "agency"], billing: ["platform", "billing"], audit: ["platform", "audit"], onboarding: ["platform", "onboarding"], policies: ["platform", "policies"], security: ["platform", "security"], health: ["platform", "health"],
  suite: ["salesSuite", "render"], "admin-aisa": ["adminAisa", "dashboard"],
  ops: ["operations", "dashboard"], variants: ["library", "variants"], stock: ["operations", "stock"], fulfilment: ["operations", "fulfilment"], returns: ["operations", "returns"], payments: ["operations", "payments"], risk: ["operations", "risk"],
  admin: ["admin", "dashboard"], "admin-customers": ["admin", "customers"], "admin-customer": ["admin", "customer"], "admin-subscriptions": ["admin", "subscriptions"], "admin-payments": ["admin", "payments"], "admin-invoices": ["admin", "invoices"], "admin-more": ["admin", "more"],
  "admin-plans": ["adminPlatform", "plans"], "admin-pages": ["adminPlatform", "pages"], "admin-usage": ["adminPlatform", "usage"], "admin-alerts": ["adminPlatform", "alerts"], "admin-audit": ["adminPlatform", "audit"], "admin-settings": ["adminPlatform", "settings"],
};
let MENU = MENU_ALL;
// The Super Admin portal has its own side menu (SUPER_ADMIN_EMAILS only; the server checks every call)
const ADMIN_MENU = [["admin", "Dashboard", "overview"], ["admin-customers", "Customers", "admin-customers"], ["admin-subscriptions", "Subscriptions", "calendar"], ["admin-plans", "Plans & pricing", "tag"], ["admin-pages", "Pages", "accounts"], ["admin-usage", "AI usage", "sparkle"], ["admin-payments", "Payments", "card"], ["admin-invoices", "Invoices & receipts", "receipt"], ["admin-alerts", "Alerts", "bell"], ["admin-aisa", "AI Sales SaaS", "sparkle"], ["admin-audit", "Audit logs", "orders"], ["admin-settings", "System settings", "settings"]];
const ADMIN_PAGES = [...ADMIN_MENU.map(([id]) => id), "admin-customer", "admin-more"];
const OLD_ADMIN = { "admin-types": "admin-settings?tab=types", "admin-ai": "admin-usage", "admin-platform": "admin-settings" }; // addresses of the older version
const isAdminPage = (page) => SHOW_ADMIN && ADMIN_PAGES.includes(page);
const adminItem = (page) => ADMIN_MENU.find(([id]) => id === (page === "admin-customer" ? "admin-customers" : page));
const allowed = (p) => !p || (session.me?.perms || []).some((g) => g === "*" || g === p || g === `${p.split(".")[0]}.*`);
let SHOW_ADMIN = false;
const sectionOf = (page) => MENU.find(([, , pages]) => pages.some(([id]) => id === page)) || MENU[0];
const pageIds = () => [...MENU.flatMap(([, , pages]) => pages.map(([id]) => id)), ...(SHOW_ADMIN ? ADMIN_PAGES : [])];
const labelOf = (page) => { const s = sectionOf(page); return s[2].length > 1 ? s[1] : s[2].find(([id]) => id === page)?.[1] || s[1]; };
const MENU_ICON = { setup: "settings", operations: "box", analytics: "overview", platform: "user", suite: "sparkle" };

/* ---------- phone version ---------- */
const phoneMq = matchMedia("(max-width: 800px)");
export const isPhone = () => phoneMq.matches;
phoneMq.addEventListener?.("change", () => location.reload()); // computer <-> phone: start the right version
// Bottom bar on a phone: [page, label, icon]
const PHONE_TABS = [["overview", "Home", "overview"], ["inbox", "Chats", "chats"], ["orders", "Orders", "orders"], ["inventory", "Products", "inventory"], ["more", "More", "more"]];
// Pages that have their own phone screen (js/mobile/<file>.js); the rest use the computer page
const PHONE_SCREENS = { overview: "home", orders: "orders", inventory: "products", more: "more" };
// Which bottom tab is lit for a page (Comments belongs to Chats, setup pages to More)
const ADMIN_TABS = [["admin", "Dashboard", "overview"], ["admin-customers", "Customers", "admin-customers"], ["admin-payments", "Payments", "card"], ["admin-alerts", "Alerts", "bell"], ["admin-more", "More", "more"]];
const phoneTabOf = (page) => isAdminPage(page) ? (page === "admin-customer" ? "admin-customers" : ADMIN_TABS.some(([id]) => id === page) ? page : "admin-more") : (["inbox", "comments"].includes(page) ? "inbox" : PHONE_TABS.some(([id]) => id === page) ? page : "more");

// Who is logged in (pages can read session.me)
export const session = { me: null, adminMenu: ADMIN_MENU };

/* ---------- login / sign up ---------- */
let loginOptions = null; // { signup: can people create accounts?, support: who to contact }
async function showLogin(mode = "login") {
  $("#app").classList.add("hidden");
  const box = $("#auth");
  box.classList.remove("hidden");
  loginOptions ||= await get("/api/auth/options").catch(() => ({ signup: false, support: "" }));
  const signup = mode === "signup" && loginOptions.signup;
  box.innerHTML = `<div class="auth-card">
    <div class="brand"><div class="logo">${icon("send")}</div><span>MarketingFlow AI</span></div>
    ${loginOptions.signup ? `<div class="tabs"><button class="tab ${signup ? "" : "on"}" data-mode="login">Log in</button><button class="tab ${signup ? "on" : ""}" data-mode="signup">Create account</button></div>` : `<h2 style="margin:0 0 4px">Welcome back</h2><p class="small muted" style="margin:0 0 14px">Log in to your shop dashboard.</p>`}
    <form id="authForm" class="stack">
      ${signup ? `<div><label>Your name</label><input name="name" required></div>` : ""}
      <div><label>Email</label><input name="email" type="email" required autocomplete="email"></div>
      <div><label>Password ${signup ? "(at least 8 characters)" : ""}</label>
        <div class="with-btn"><input name="password" type="password" required ${signup ? 'minlength="8" autocomplete="new-password"' : 'autocomplete="current-password"'}><button type="button" id="showPass">Show</button></div></div>
      ${signup ? `<div><label>Business name</label><input name="business" placeholder="e.g. Rahim Fashion"></div>` : ""}
      <p class="note small hidden" id="authError"></p>
      <button class="btn full">${signup ? "Create account" : "Log in"}</button>
      ${signup ? "" : `<p class="small center"><a href="#" id="forgot">Forgot password?</a></p><p class="small muted center hidden" id="forgotText">Contact MarketingFlow${loginOptions.support ? `: <b>${esc(loginOptions.support)}</b>` : ""}. We will send you a link to set a new password.</p>`}
      ${loginOptions.signup ? `<p class="small muted center">${signup ? "Already have an account?" : "New here?"} <a href="#" data-mode="${signup ? "login" : "signup"}">${signup ? "Log in" : "Create an account"}</a></p>` : ""}
    </form></div>`;
  $("#showPass").onclick = (e) => { const input = box.querySelector("[name=password]"); input.type = input.type === "password" ? "text" : "password"; e.target.textContent = input.type === "password" ? "Show" : "Hide"; };
  if ($("#forgot")) $("#forgot").onclick = (e) => { e.preventDefault(); $("#forgotText").classList.remove("hidden"); };
  box.querySelectorAll("[data-mode]").forEach((b) => (b.onclick = (e) => { e.preventDefault(); showLogin(b.dataset.mode); }));
  $("#authForm").onsubmit = async (e) => {
    e.preventDefault();
    const data = Object.fromEntries(new FormData(e.target));
    const button = e.target.querySelector("button.full");
    button.classList.add("busy");
    try {
      const r = await post(`/api/auth/${signup ? "signup" : "login"}`, data);
      if (r.mfa) return showCode();
      if (signup) location.hash = "onboarding";
      location.reload();
    } catch (err) {
      $("#authError").textContent = err.message;
      $("#authError").classList.remove("hidden");
      button.classList.remove("busy");
    }
  };
}
window.addEventListener("logged-out", () => showLogin());

// Two-step login: the code after the password
function showCode() {
  $("#app").classList.add("hidden");
  const box = $("#auth");
  box.classList.remove("hidden");
  box.innerHTML = `<div class="auth-card"><div class="brand"><div class="logo">${icon("send")}</div><span>MarketingFlow AI</span></div>
    <form id="codeForm" class="stack"><div><label>${esc(t("Type the code from your authenticator app"))}</label><input name="code" inputmode="numeric" autocomplete="one-time-code" required></div><p class="note small hidden" id="codeError"></p><button class="btn full">OK</button><p class="small center"><a href="#" id="back">Back</a></p></form></div>`;
  $("#codeForm").onsubmit = async (e) => {
    e.preventDefault();
    try { await post("/api/auth/mfa", Object.fromEntries(new FormData(e.target))); location.reload(); } catch (err) { $("#codeError").textContent = err.message; $("#codeError").classList.remove("hidden"); }
  };
  $("#back").onclick = async (e) => { e.preventDefault(); await post("/api/auth/logout").catch(() => {}); location.reload(); };
  box.querySelector("input").focus();
}
// …and again before sensitive actions (a small box above everything)
onMfa(() => new Promise((done) => {
  const d = document.createElement("dialog");
  d.innerHTML = `<form method="dialog"><div class="dlg-body"><label>${esc(t("Type the code from your authenticator app"))}</label><input inputmode="numeric" autocomplete="one-time-code"></div><div class="dlg-foot"><button type="button" class="btn light">${esc(t("Cancel"))}</button><button class="btn">OK</button></div></form>`;
  document.body.append(d);
  const finish = (v) => { d.close(); d.remove(); done(v); };
  d.querySelector("form").onsubmit = (e) => { e.preventDefault(); finish(d.querySelector("input").value); };
  d.querySelector(".light").onclick = () => finish(null);
  d.oncancel = () => finish(null);
  d.showModal();
}));

/* ---------- "set your password" link (invite or reset): /#set-password?token=... ---------- */
async function showSetPassword(token) {
  $("#app").classList.add("hidden");
  const box = $("#auth");
  box.classList.remove("hidden");
  let who;
  try { who = await get(`/api/auth/set-password?token=${encodeURIComponent(token)}`); }
  catch (e) {
    box.innerHTML = `<div class="auth-card"><div class="brand"><div class="logo">${icon("send")}</div><span>MarketingFlow AI</span></div>
      <p class="note">${esc(e.message)}</p><a class="btn full mt" href="/">Go to log in</a></div>`;
    return;
  }
  box.innerHTML = `<div class="auth-card">
    <div class="brand"><div class="logo">${icon("send")}</div><span>MarketingFlow AI</span></div>
    <h2 style="margin:0 0 4px">Hi ${esc(who.name)}, set your password</h2>
    <p class="small muted" style="margin:0 0 14px">You will log in with <b>${esc(who.email)}</b> and this password.</p>
    <form id="setForm" class="stack">
      <div><label>New password (at least 8 characters)</label><input name="password" type="password" minlength="8" required autocomplete="new-password"></div>
      <div><label>Type it again</label><input name="again" type="password" minlength="8" required autocomplete="new-password"></div>
      <p class="note small hidden" id="setError"></p>
      <button class="btn full">Save and open my dashboard</button>
    </form></div>`;
  $("#setForm").onsubmit = async (e) => {
    e.preventDefault();
    const f = Object.fromEntries(new FormData(e.target));
    const showError = (text) => { $("#setError").textContent = text; $("#setError").classList.remove("hidden"); };
    if (f.password !== f.again) return showError("The two passwords are not the same");
    try {
      await post("/api/auth/set-password", { token, password: f.password });
      location.replace("/#overview");
      location.reload();
    } catch (err) { showError(err.message); }
  };
}

/* ---------- suspended / plan ended ---------- */
function showBlocked(me) {
  $("#app").classList.add("hidden");
  const box = $("#auth");
  box.classList.remove("hidden");
  const ended = me.blocked === "expired";
  box.innerHTML = `<div class="auth-card">
    <div class="brand"><div class="logo">${icon("send")}</div><span>MarketingFlow AI</span></div>
    <h2 style="margin:0 0 6px">${ended ? "Your plan has ended" : "Your account is paused"}</h2>
    <p class="muted">${ended ? `It ended on ${esc(new Date(me.expiresAt).toLocaleDateString("en-GB"))}.` : "Your account was suspended."} The AI is not answering your customers right now. Your data is safe.</p>
    <p>Contact MarketingFlow${me.support ? `: <b>${esc(me.support)}</b>` : ""} to continue.</p>
    ${ended ? `<div id="payBox"></div>` : ""}
    <button class="btn light full mt" id="blockedLogout">Log out</button></div>`;
  if (ended) import("./pages/platform.js").then((m) => m.payForm($("#payBox"))).catch(() => {});
  $("#blockedLogout").onclick = async () => { await post("/api/auth/logout"); location.reload(); };
}

/* ---------- side menu (computer) and bottom bar (phone) ---------- */
// counts are per page (inbox, comments…); a menu item shows the total of its pages
const sectionCount = (pages, counts) => pages.reduce((n, [id]) => n + (counts[id] || 0), 0);

function drawMenu(page, counts = {}) {
  const admin = isAdminPage(page);
  document.body.classList.toggle("admin-mode", admin);
  if ($("#toWorkspace")) { $("#toAdmin").hidden = !SHOW_ADMIN || admin; $("#toWorkspace").hidden = !admin; }
  if (session.me) $("#meBusiness").textContent = admin ? session.me.user.email : session.me.business;
  if (admin) return drawAdminMenu(page, counts);
  const active = sectionOf(page)[0];
  const item = ([id, label, pages]) => {
    const n = sectionCount(pages, counts);
    return `<a class="nav ${id === active ? "active" : ""}" href="#${pages[0][0]}">${icon(MENU_ICON[id] || id)}<span>${esc(t(label))}</span>${n ? `<span class="count">${n}</span>` : ""}</a>`;
  };
  $("#nav").innerHTML = MENU.map(item).join("");
  if (!$("#tabbar")) return;
  const lit = phoneTabOf(page);
  const badge = { inbox: (counts.inbox || 0) + (counts.comments || 0), orders: counts.orders || 0 };
  $("#tabbar").innerHTML = PHONE_TABS.map(([id, label, ic]) =>
    `<a href="#${id}" class="${id === lit ? "on" : ""}"><i>${icon(ic)}${badge[id] ? `<b>${badge[id]}</b>` : ""}</i><span>${label}</span></a>`).join("");
}

function drawAdminMenu(page, counts) {
  const on = adminItem(page)?.[0];
  $("#nav").innerHTML = `<div class="nav-group">${esc(t("Super admin"))}</div>` + ADMIN_MENU.map(([id, label, ic]) => `<a class="nav ${id === on ? "active" : ""}" href="#${id}">${icon(ic)}<span>${esc(t(label))}</span>${counts[id] ? `<span class="count">${counts[id]}</span>` : ""}</a>`).join("");
  const lit = phoneTabOf(page);
  if ($("#tabbar")) $("#tabbar").innerHTML = ADMIN_TABS.map(([id, label, ic]) => `<a href="#${id}" class="${id === lit ? "on" : ""}"><i>${icon(ic)}${counts[id] ? `<b>${counts[id]}</b>` : ""}</i><span>${esc(t(label))}</span></a>`).join("");
}

// Red counters in the menu (chats that need a person, comments to answer, orders on hold)
let menuCounts = {};
async function refreshCounts() {
  try {
    const o = await get("/api/overview?period=today");
    const waitingApprovals = await get("/api/approvals").then((a) => a.filter((x) => x.mine).length, () => 0);
    const admin = isAdminPage(currentPage()) ? await get("/api/admin/counts").catch(() => ({})) : {};
    menuCounts = { "admin-alerts": admin.alerts ?? menuCounts["admin-alerts"] ?? 0, "admin-payments": admin.pending ?? menuCounts["admin-payments"] ?? 0, approvals: waitingApprovals, inbox: o.todo.needsHuman, comments: o.todo.newComments, orders: o.todo.toCall || 0 };
    drawMenu(currentPage(), menuCounts);
    // the same total on the phone top bar and in the browser tab
    const waiting = o.todo.needsHuman + o.todo.newComments;
    document.title = `${waiting ? `(${waiting}) ` : ""}MarketingFlow AI`;
    const n = await get("/api/notifications");
    for (const id of ["#bell", "#topBell"]) if ($(id)) $(id).innerHTML = icon("bell") + (n.unread ? `<span class="badge">${n.unread}</span>` : "");
  } catch {}
}

/* ---------- notifications ---------- */
async function showNotifications() {
  const n = await get("/api/notifications");
  const body = openModal({
    title: "Notifications",
    buttons: n.unread ? [["read", "Mark all as read"]] : [],
    body: `<div class="alerts-box" id="alertsBox"></div>` +
      (n.rows.length ? n.rows.map((x) => `<div class="notif ${x.read ? "" : "unread"}" data-view="${esc(x.view || "")}"><b>${esc(x.title)}</b><div class="small muted">${esc(x.message)} · ${dateTime(x.createdAt)}</div></div>`).join("") : `<p class="muted">No notifications yet.</p>`),
    onSubmit: async () => { await post("/api/notifications/read"); refreshCounts(); },
  });
  body.querySelectorAll("[data-view]").forEach((el) => (el.onclick = () => { if (el.dataset.view) location.hash = el.dataset.view; $("#modal").close(); }));
  drawAlertsBox(body.querySelector("#alertsBox")); // "Turn on alerts" for this phone / computer
}

/* ---------- pages ---------- */
// "#orders?status=pending" -> { page: "orders", params: { status: "pending" } }
function currentPage() {
  const page = location.hash.slice(1).split("?")[0];
  if (SHOW_ADMIN && OLD_ADMIN[page]) { history.replaceState(null, "", `#${OLD_ADMIN[page]}`); return OLD_ADMIN[page].split("?")[0]; }
  if (page === "admin-more" && !isPhone()) return "admin";
  if (page === "setup") return pageIds().includes("accounts") ? "accounts" : "overview";
  if (page === "more") return isPhone() ? "more" : "overview";
  if (page === "calendar" && isPhone()) return "content"; // the month grid needs a big screen
  return pageIds().includes(page) ? page : "overview";
}
function currentParams() {
  return Object.fromEntries(new URLSearchParams(location.hash.split("?")[1] || ""));
}

let renderId = 0;
async function showPage() {
  const page = currentPage();
  const id = ++renderId;
  document.querySelectorAll("dialog[open]").forEach((d) => d.close()); // a pop-up never stays open on another page
  drawMenu(page, menuCounts);
  phoneTopBar(page);
  const root = document.createElement("div"); // a fresh element each time, so old click handlers disappear
  root.innerHTML = loading();
  const tabs = subTabs(page);
  $("#page").replaceChildren(...(tabs ? [tabs, root] : [root]));
  tabs?.querySelector(".on")?.scrollIntoView({ inline: "center", block: "nearest" }); // phone: the open tab is visible
  window.scrollTo(0, 0);
  try {
    const [file, name] = MODULES[page] || [page, "render"];
    const module = await import(isPhone() && PHONE_SCREENS[page] ? `./mobile/${PHONE_SCREENS[page]}.js` : `./pages/${file}.js`);
    if (id === renderId) await module[name](root, currentParams());
    if (id === renderId) enter(root);
  } catch (e) {
    if (id !== renderId) return;
    root.innerHTML = `<div class="card"><b>Couldn't load this page</b><p class="muted">${esc(e.message)}</p><button class="btn light mt" id="retry">Try again</button></div>`;
    $("#retry").onclick = showPage;
  }
}

// Phone top bar: the screen's name, and a back arrow on pages opened from "More"
function phoneTopBar(page) {
  if (!$("#topTitle")) return;
  if (isAdminPage(page)) {
    $("#topTitle").textContent = page === "admin-more" ? t("More") : page === "admin-customer" ? t("Customer") : t(adminItem(page)?.[1] || "");
    const inner = page === "admin-customer" || (phoneTabOf(page) === "admin-more" && page !== "admin-more"), b = $("#topBack");
    document.body.classList.toggle("sub-page", inner);
    if (b) { b.hidden = !inner; b.innerHTML = icon("back"); b.onclick = () => (location.hash = page === "admin-customer" ? "admin-customers" : "admin-more"); }
    return;
  }
  const sub = phoneTabOf(page) === "more" && page !== "more";
  const pageName = sectionOf(page)[2].find(([id]) => id === page)?.[1];
  $("#topTitle").textContent = page === "overview" ? session.me?.business || "Home" : page === "more" ? "More" : pageName || labelOf(page);
  document.body.classList.toggle("sub-page", sub);
  const back = $("#topBack");
  if (back) { back.hidden = !sub; back.innerHTML = icon("back"); back.onclick = () => (location.hash = "more"); }
}

// Tabs at the top of pages that share one menu item, e.g. Inbox: Chats | Comments
// (on a phone only Chats | Comments: the other pages are opened from "More")
function subTabs(page) {
  if (isAdminPage(page)) return null;
  let pages = sectionOf(page)[2];
  if (isPhone()) pages = sectionOf(page)[0] === "inbox" ? pages : [];
  if (pages.length < 2) return null;
  const nav = document.createElement("nav");
  nav.className = "subtabs";
  nav.innerHTML = pages.map(([id, label]) => `<a href="#${id}" class="${id === page ? "on" : ""}">${esc(t(label))}${menuCounts[id] ? `<span class="count">${menuCounts[id]}</span>` : ""}</a>`).join("");
  return nav;
}

let wasAdmin = false;
window.addEventListener("hashchange", () => { showPage(); const now = isAdminPage(currentPage()); if (now !== wasAdmin) { wasAdmin = now; refreshCounts(); } });

/* ---------- start ---------- */
(async () => {
  if (location.hash.startsWith("#set-password")) return showSetPassword(new URLSearchParams(location.hash.split("?")[1] || "").get("token") || "");
  let me;
  try { me = await get("/api/auth/me"); } catch (e) { return e.code === "MFA_REQUIRED" ? showCode() : showLogin(); }
  if (me.blocked) return showBlocked(me);
  if (me.user.isAdmin) SHOW_ADMIN = true;
  session.me = me;
  setZone(me.timezone);
  if (me.user.language && me.user.language !== language()) setLanguage(me.user.language);
  document.documentElement.lang = language();
  MENU = MENU_ALL.map(([id, label, pages]) => [id, label, pages.filter(([pid, , p]) => allowed(p) && (pid !== "agency" || me.kind === "agency" || me.role === "owner"))]).filter(([, , pages]) => pages.length);
  if (me.needsMfa && !/^#?security/.test(location.hash.slice(1))) { location.hash = "security"; setTimeout(() => toast(t("This workspace needs two-step login. Turn it on here."), true), 800); }
  startAlerts();
  $("#auth").classList.add("hidden");
  $("#app").classList.remove("hidden");
  $("#logo").innerHTML = icon("send");
  if (me.user.avatar) $("#meAvatar").innerHTML = `<img src="${esc(me.user.avatar)}" alt="">`; else $("#meAvatar").textContent = me.user.name[0].toUpperCase();
  $("#meName").textContent = me.user.name;
  $("#meBusiness").textContent = me.business;
  if ($("#toAdmin")) $("#toAdmin").innerHTML = `${icon("fraud")}<span>${esc(t("Super admin"))}</span>`;
  if ($("#toWorkspace")) $("#toWorkspace").textContent = t("My workspace");
  $("#logout").innerHTML = icon("logout");
  $("#logout").onclick = async () => { await post("/api/auth/logout"); location.reload(); };
  // The phone top bar (#topBell, #topLogo) is in the new index.html. If an old index.html is still on the
  // server or in the browser cache, skip it instead of stopping the whole app.
  for (const id of ["#bell", "#topBell"]) {
    const el = $(id);
    if (!el) continue;
    el.innerHTML = icon("bell");
    el.onclick = () => showNotifications().catch((e) => toast(e.message, true));
  }
  if ($("#topLogo")) $("#topLogo").innerHTML = icon("send");
  await showPage();
  refreshCounts();
  setInterval(() => document.hidden || refreshCounts(), 60000); // not while the tab is in the background
})();

// Pages call this after changes that affect the red counters
export const updateCounts = refreshCounts;
