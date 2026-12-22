// Home: what to do now, sales, what the AI did for you, the last 7 days, the latest orders.
import { get, post } from "../api.js";
import { esc, taka, num, onAction, greeting, icon } from "../ui.js";
import { session } from "../app.js";
import { showDay } from "../tz.js";
import { t } from "../i18n.js";
import { row, leadIcon, orderRow } from "../mobile/kit.js";

let period = "today";

const changeText = (pct) => (pct == null ? "" : `<span class="${pct < 0 ? "down" : "up"}">${pct < 0 ? "↓" : "↑"} ${Math.abs(pct)}%</span>`);

// Pattern used by every page: actions are connected once, draw() can run many times.
export async function render(root) {
  onAction(root, {
    period: (el) => { period = el.dataset.p; draw(root); },
    open: (el) => { location.hash = `orders?open=${el.dataset.id}`; },
    seen: async (el) => { await post(`/api/alerts/${el.dataset.id}/read`); draw(root); },
    recoverNow: async (el) => { el.disabled = true; const r = await post("/api/overview/recovery/run").catch(() => null); el.textContent = r ? `${r.sent} sent` : "Failed"; setTimeout(() => draw(root), 1200); },
    digestNow: async (el) => { el.disabled = true; await post("/api/overview/digest/run").catch(() => null); draw(root); },
  });
  await draw(root);
  live(root);
}

/* ---------- live alerts: urgent orders and low stock arrive over Socket.IO (aisa/realtime.js, "notification.created") ---------- */
let socket = null, liveRoot = null, redraw = null;
function live(root) {
  liveRoot = root;
  const start = () => {
    if (socket) return;
    socket = window.io("/", { path: "/api/v1/socket", transports: ["websocket", "polling"], auth: { cursor: Date.now() * 1000 } });
    socket.on("event", (e) => {
      if (e.type !== "notification.created" || !liveRoot?.isConnected) return;
      clearTimeout(redraw);
      redraw = setTimeout(() => draw(liveRoot).catch(() => {}), 400); // several at once: one redraw
    });
    socket.on("revoked", () => { socket?.close(); socket = null; });
  };
  if (window.io) return start();
  if (document.querySelector("script[data-rt]")) return;
  const s = document.createElement("script");
  s.src = "/api/v1/socket/socket.io.min.js"; s.dataset.rt = "1"; s.onload = start;
  document.head.append(s);
}

// ⚡ urgent orders (each links to the order and names its courier) and the one "Low Stock & Urgent Refill" card
function alertCards(a) {
  if (!a) return "";
  const urgent = (a.urgent || []).map((n) => `<div class="m-row"><div class="m-row-main"><a href="#${esc(n.view || "orders")}"><b>${esc(n.title)}</b></a><div class="small muted">${esc(n.message || "")}</div></div>
      <div class="row">${n.data?.orderId ? `<a class="btn sm" href="#orders?open=${esc(n.data.orderId)}">${esc(t("Open order"))}</a>` : ""}<a class="btn sm light" href="#fulfilment">${esc(n.data?.courier ? `${t("Courier")}: ${n.data.courier}` : t("Pick courier"))}</a><button class="btn sm light" data-action="seen" data-id="${esc(n._id)}">${esc(t("Seen"))}</button></div></div>`).join("");
  const low = a.lowStock?.count ? `<div class="card alert-card low-card"><div class="row between"><h3>📉 ${esc(t("Low Stock & Urgent Refill"))}</h3><span class="m-count tone-pink">${a.lowStock.count}</span></div>
      <p class="small muted">${esc(t("At or below their refill level, sold out first."))}</p>
      <div class="m-list">${a.lowStock.items.slice(0, 6).map((i) => `<div class="m-row"><div class="m-row-main"><b>${esc(i.sku || i.name)}</b> <span class="small muted">${esc(i.sku ? i.name : "")}</span></div><span class="${i.available <= 0 ? "down" : ""}">${num(i.available)} / ${num(i.threshold)}</span></div>`).join("")}</div>
      ${a.lowStock.count > 6 ? `<p class="small muted">+${a.lowStock.count - 6} ${esc(t("more"))}</p>` : ""}
      <div class="row mt"><a class="btn sm" href="#inventory?low=1">${esc(t("Restock / Stock +/-"))}</a></div></div>` : "";
  const up = urgent ? `<div class="card alert-card urgent-card"><div class="row between"><h3>⚡ ${esc(t("Urgent orders"))}</h3><span class="m-count tone-red">${a.urgent.length}</span></div><div class="m-list">${urgent}</div></div>` : "";
  // Order AI notifications (Fast delivery, Order to check, Needs a courier, Refill now, Low stock): saved, then pushed live
  const ai = (a.orderAi || []).length ? `<div class="card alert-card"><div class="row between"><h3>🤖 ${esc(t("Order alerts"))}</h3><span class="m-count tone-red">${a.orderAi.length}</span></div><div class="m-list">${a.orderAi.slice(0, 8).map((n) => `<div class="m-row"><div class="m-row-main"><a href="#${esc(n.view || "orders")}"><b>${esc(t(n.title))}</b></a><div class="small muted">${esc(n.message || "")}</div></div><span class="pill ${n.level === "critical" ? "p-red" : n.level === "high" ? "p-amber" : "p-blue"}">${esc(n.level || "")}</span></div>`).join("")}</div></div>` : "";
  return up || low || ai ? `<div class="grid2 home-grid">${up}${low}${ai}</div>` : "";
}

// 21 Dec: abandoned carts + recovered revenue (cartRecovery.js), the daily digest (dailyDigest.js), back-in-stock waitlist
function growthCards(rec, dg, wait) {
  const cards = [];
  if (rec) cards.push(`<div class="card" id="recovery-card"><div class="row between"><h3>🛒 ${esc(t("Recovered Revenue & Abandoned Carts"))}</h3><span class="small muted">${rec.days} ${esc(t("days"))}</span></div>
    <div class="kpis compact"><div class="kpi"><div class="label">${esc(t("Recovered revenue"))}</div><div class="value">${taka(rec.recoveredRevenue)}</div><p>${num(rec.recovered)} ${esc(t("orders"))} · ${rec.rate}%</p></div>
      <div class="kpi"><div class="label">${esc(t("Abandoned now"))}</div><div class="value">${num(rec.abandoned)}</div><p>${taka(rec.atRisk)} ${esc(t("waiting"))}</p></div>
      <div class="kpi"><div class="label">${esc(t("Reminders sent"))}</div><div class="value">${num(rec.reminded)}</div><p>${esc(t("after"))} ${rec.idleMinutes} min${rec.enabled ? "" : ` · ${esc(t("off"))}`}</p></div></div>
    ${rec.open?.length ? `<div class="m-list mt">${rec.open.slice(0, 4).map((c) => `<div class="m-row"><div class="m-row-main"><a href="#inbox?open=${esc(c.id)}"><b>${esc(c.customer || "Customer")}</b></a> <span class="small muted">${esc(c.channel)} · ${num(c.items)} ${esc(t("items"))}</span></div><span>${taka(c.total)}${c.reminded ? " ✉️" : ""}</span></div>`).join("")}</div>` : ""}
    <div class="row mt"><button class="btn sm light" data-action="recoverNow">${esc(t("Send due reminders now"))}</button><a class="btn sm light" href="#settings?tab=ai">${esc(t("Reminder settings"))}</a></div></div>`);
  if (dg?.data) {
    const x = dg.data;
    cards.push(`<div class="card" id="digest-card"><div class="row between"><h3>📊 ${esc(t("Daily Business Digest"))}</h3><span class="small muted">${esc(x.day)}${dg.sentAt ? " · ✉️" : ""}</span></div>
    <div class="m-list">${[["🧾", t("Orders"), `${num(x.orders)} (${num(x.confirmedOrders)} ${t("confirmed")})`], ["💰", t("Confirmed revenue"), taka(x.confirmedRevenue)], ["🚚", t("Pending COD"), `${taka(x.pendingCod)} · ${num(x.pendingCodOrders)}`], ["⚡", t("Urgent / fast delivery"), num(x.urgent)], ["🛡️", t("Fake orders blocked"), num(x.fakesBlocked)], ["📦", t("Low stock"), num(x.lowStock)], ["🤖", t("AI containment"), x.containment == null ? "–" : `${x.containment}%`]].map(([i, l, v]) => `<div class="m-row"><div class="m-row-main">${i} ${esc(l)}</div><b>${esc(v)}</b></div>`).join("")}</div>
    <div class="row mt"><button class="btn sm light" data-action="digestNow">${esc(t("Count again"))}</button></div></div>`);
  }
  if (wait && (wait.waiting || wait.notified)) cards.push(`<div class="card" id="waitlist-card"><div class="row between"><h3>🔔 ${esc(t("Back-in-Stock Waitlist"))}</h3><span class="m-count">${num(wait.waiting)}</span></div>
    <p class="small muted">${num(wait.waiting)} ${esc(t("customers wait for"))} ${num(wait.products)} ${esc(t("products"))} · ${num(wait.notified)} ${esc(t("told in 30 days"))}</p>
    <div class="m-list">${wait.rows.slice(0, 4).map((r) => `<div class="m-row"><div class="m-row-main">${esc(r.name)}</div><b>${num(r.waiting)}</b></div>`).join("")}</div>
    <div class="row mt"><a class="btn sm light" href="#inventory?tab=waitlist">${esc(t("Open waitlist"))}</a></div></div>`);
  return cards.length ? `<div class="grid2 home-grid">${cards.join("")}</div>` : "";
}

// Shown to a new shop until the four first steps are done
function gettingStarted(setup) {
  const steps = [
    ["page", "Connect your Facebook Page", "So the AI can answer Messenger chats and comments", "#accounts", "Connect"],
    ["products", "Add your products", "Name, price, sizes/colours and how many you have", "#inventory?add=1", "Add product"],
    ["knowledge", "Train the AI on your shop", "It reads your Facebook Page and website and learns your delivery and return rules", "#train", "Train"],
    ["chat", "Test the AI", "Chat with it as a customer. Nothing is sent to Facebook", "#inbox?simulate=1", "Try it"],
  ];
  const done = steps.filter(([key]) => setup[key]).length;
  if (done === steps.length) return "";
  return `<div class="card"><h3>Get your shop ready · ${done} of ${steps.length} done</h3>
    <div class="progress"><i style="width:${(done / steps.length) * 100}%"></i></div>
    <div class="steps">${steps.map(([key, title, hint, link, go], i) => setup[key]
      ? `<div class="step done"><span class="dot">✓</span><div><b>${title}</b></div></div>`
      : `<a class="step" href="${link}"><span class="dot">${i + 1}</span><div><b>${title}</b><small>${hint}</small></div><span class="go">${go} →</span></a>`).join("")}</div></div>`;
}

// "2 h 15 min" from minutes
const timeText = (min) => (min >= 60 ? `${Math.floor(min / 60)} h ${min % 60 ? `${min % 60} min` : ""}` : `${min} min`);

// What the AI did: the reason a shop pays for MarketingFlow
function aiCard(ai, label) {
  return `<div class="card ai-card">
    <div class="ai-card-head"><span class="ai-badge">🤖</span><div><h3>Your AI worked for you</h3><p class="small muted">${label}</p></div></div>
    ${ai.minutesSaved ? `<div class="ai-saved"><b>≈ ${timeText(ai.minutesSaved)}</b><span>of typing saved</span></div>`
      : `<div class="ai-saved"><span>No customer chats yet in this period. The AI's work shows here as soon as customers message your Page.</span></div>`}
    <div class="ai-stats">
      <div><b>${num(ai.chats)}</b><span>chats answered</span></div>
      <div><b>${num(ai.replies)}</b><span>messages sent</span></div>
      <div><b>${num(ai.orders)}</b><span>orders taken</span></div>
      <div><b>${num(ai.comments)}</b><span>comments replied</span></div>
    </div></div>`;
}

// Bars for the last 7 days (sales in taka)
function weekCard(week) {
  const max = Math.max(1, ...week.map((d) => d.revenue));
  const total = week.reduce((s, d) => s + d.revenue, 0);
  const dayName = (ymd, i) => (i === 6 ? "Today" : showDay(ymd, { weekday: "short" }));
  return `<div class="card">
    <div class="row between"><div><h3>Last 7 days</h3><p class="small muted">${taka(total)} · ${num(week.reduce((s, d) => s + d.orders, 0))} orders</p></div></div>
    <div class="bars">${week.map((d, i) => `<div class="bar ${i === 6 ? "today" : ""}" title="${taka(d.revenue)} · ${d.orders} orders">
        <span class="bar-val">${d.revenue ? taka(d.revenue).replace(/,\d{3}$/, "k") : ""}</span>
        <i style="height:${Math.max(3, Math.round((d.revenue / max) * 100))}%"></i><span class="bar-day">${dayName(d.day, i)}</span></div>`).join("")}</div>
  </div>`;
}

// Content performance, spend and leads, each with the way to its page
function marketingCards(m, label) {
  if (!m) return "";
  const line = (k, v) => `<div><b>${v ?? "–"}</b><span>${esc(t(k))}</span></div>`;
  const box = (href, title, big, note, lines) => `<a class="card mk-card" href="${href}"><div class="row between"><h3>${esc(t(title))}</h3><span class="muted">→</span></div><div class="mk-big">${big}</div><p class="small muted">${note}</p><div class="ai-stats">${lines}</div></a>`;
  return `<div class="mk-cards">${[
    box("#analytics", "Content performance", num(m.content.reach), `${esc(t("people reached"))} ${esc(label)} ${changeText(m.content.reachChange)}`, line("posts published", num(m.content.published)) + line("engagement", m.content.engagementRate == null ? null : `${m.content.engagementRate}%`)),
    box("#ads", "Spend", m.spend.connected || m.spend.total ? taka(m.spend.total) : "–", m.spend.connected || m.spend.total ? `${esc(t("on ads, as Meta reports it"))} ${changeText(m.spend.change)}` : esc(t("Connect an ad account to see it")), line("per lead", m.spend.cpl == null ? null : taka(m.spend.cpl)) + line("ROAS", m.spend.roas)),
    box("#crm", "Leads", num(m.leads.total), `${esc(t("new"))} ${esc(label)} ${changeText(m.leads.change)}`, line("ready to buy", num(m.leads.qualified)) + line("of all leads", m.leads.total ? `${Math.round((m.leads.qualified / m.leads.total) * 100)}%` : null)),
  ].join("")}</div>`;
}

// The things waiting for you; only the ones with a number are shown
function doNow(todo, pageConnected) {
  const items = [
    ["#orders?status=pending", "phone", "amber", "Call to confirm", todo.toCall, "AI orders wait for your call"],
    ["#inbox?tab=needs_human", "chats", "red", "Chats need you", todo.needsHuman, "the AI handed them to you"],
    ["#comments", "comments", "blue", "Comments to answer", todo.newComments, "complaints and questions"],
    ["#orders?status=confirmed,processing", "box", "purple", "Orders to pack", Math.max(0, (todo.toPack || 0) - (todo.toCall || 0)), "confirmed, not packed yet"],
    ["#inventory?low=1", "inventory", "pink", "Running low", todo.lowStock, "products almost sold out"],
  ].filter((t) => t[4] > 0);
  return `<div class="card"><h3>Do now</h3><p class="small muted">${items.length ? "Open one to get it done." : "Nothing is waiting for you."}</p>
    ${items.length ? `<div class="m-list">${items.map(([href, ic, tone, label, n, hint]) => row({ href, lead: leadIcon(ic, tone), title: label, sub: hint, side: `<span class="m-count tone-${tone}">${n}</span>` })).join("")}</div>`
      : pageConnected ? `<div class="all-clear">${icon("check")} All caught up. The AI is answering your customers.</div>`
      : `<p class="muted mt">When your Facebook Page is connected, chats to answer and orders to call show up here.</p>`}</div>`;
}

async function draw(root) {
  const [o, alerts, rec, dg, wait] = await Promise.all([get(`/api/overview?period=${period}`), get("/api/alerts").catch(() => null), get("/api/overview/recovery").catch(() => null), get("/api/overview/digest").catch(() => null), get("/api/inventory/waitlist").catch(() => null)]);
  const label = { today: "today", "7d": "in the last 7 days", "30d": "in the last 30 days" }[period];
  const first = String(session.me?.user?.name || "").split(" ")[0];
  const setup = gettingStarted(o.setup);
  root.innerHTML = `
    <div class="page-head home-head"><div><h1>${greeting()}${first ? `, ${esc(first)}` : ""} 👋</h1><p>Here is your shop ${label}. Cancelled orders are not counted.</p></div>
      <div class="tabs">${[["today", "Today"], ["7d", "7 days"], ["30d", "30 days"]].map(([k, l]) => `<button class="tab ${k === period ? "on" : ""}" data-action="period" data-p="${k}">${l}</button>`).join("")}</div></div>
    ${setup}
    ${alertCards(alerts)}
    <div class="kpis ${setup || alerts?.urgent?.length || alerts?.lowStock?.count ? "mt" : ""}">
      <div class="kpi"><div class="label">Sales</div><div class="value">${taka(o.sales.revenue)}</div><p>${label} ${changeText(o.sales.revenueChange)}</p></div>
      <div class="kpi"><div class="label">Orders</div><div class="value">${num(o.sales.orders)}</div><p>${label} ${changeText(o.sales.ordersChange)}</p></div>
      <div class="kpi"><div class="label">Taken by the AI</div><div class="value">${num(o.sales.aiOrders)}</div><p>orders from chats & comments</p></div>
      <div class="kpi"><div class="label">Open chats</div><div class="value">${num(o.openChats)}</div><p>the AI is answering</p></div>
    </div>
    ${marketingCards(o.marketing, label)}
    ${growthCards(rec, dg, wait)}
    <div class="grid2 home-grid">${doNow(o.todo, o.setup.page)}${aiCard(o.ai, label[0].toUpperCase() + label.slice(1))}</div>
    <div class="grid2 home-grid">${weekCard(o.week)}
      <div class="card"><div class="row between"><h3>Latest orders</h3><a class="btn sm light" href="#orders">All orders</a></div>
        ${o.recentOrders.length ? `<div class="m-list">${o.recentOrders.slice(0, 5).map((r) => orderRow(r)).join("")}</div>` : `<div class="empty"><b>No orders yet</b>They appear here when the AI or you create one.</div>`}</div>
    </div>`;
}
