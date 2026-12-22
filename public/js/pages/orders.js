// Orders: list with filters, order details pop-up, new order form.
import { get, post, put } from "../api.js";
import { esc, taka, table, orderPill, dateTime, shortTime, onAction, openModal, closeModal, toast, options, ORDER_STATUS, readForm, $, liveSearch, moreMenu, confirmBox } from "../ui.js";
import { itemRow, readItems, districtList } from "../shared.js";
import { updateCounts } from "../app.js";
import { ask } from "../kit.js";

// Tabs follow the work: call -> confirm -> pack -> ship. Finished orders are together under "Done".
const TABS = [["", "All"], ["pending", "📞 To call"], ["on_hold,draft", "On hold"], ["confirmed,processing", "Confirmed"], ["packed", "Packed"], ["shipped,partially_fulfilled", "Shipped"], ["delivered,completed,returned,cancelled", "Done"]];
const SOURCE = { manual: "added by you", ai_chat: "AI chat", comment: "comment" };
let filters = { status: "", q: "", page: 1 };
let places = null;

export async function render(root, params) {
  if (params.status !== undefined) filters = { ...filters, status: params.status, page: 1 };
  onAction(root, {
    tab: (el) => { filters.status = el.dataset.status; filters.page = 1; draw(root); },
    page: (el) => { filters.page = Number(el.dataset.page); draw(root); },
    open: (el) => openOrder(el.dataset.id, () => draw(root)),
    newOrder: () => orderForm(() => draw(root)),
  });
  liveSearch(root, filters, () => draw(root));
  await draw(root);
  if (params.open) openOrder(params.open, () => draw(root));
}

async function draw(root) {
  const qs = new URLSearchParams(Object.entries(filters).filter(([, v]) => v !== "")).toString();
  const data = await get(`/api/orders?${qs}`);
  const count = (k) => (k ? k.split(",").reduce((n, s) => n + (data.counts[s] || 0), 0) : Object.values(data.counts).reduce((a, b) => a + b, 0));
  root.innerHTML = `
    <div class="page-head"><div><h1>Orders</h1><p>Orders from chats, comments and the ones you add. Call the customer, then confirm.</p></div>
      <div class="row">${moreMenu(`<a class="menu-item" href="/api/orders/export.csv?${qs}">Download as Excel (CSV)</a>`)}<button class="btn" data-action="newOrder">+ New order</button></div></div>
    <div class="tabs">${TABS.map(([k, l]) => `<button class="tab ${filters.status === k ? "on" : ""}" data-action="tab" data-status="${k}">${l}${count(k) ? `<span class="n">${count(k)}</span>` : ""}</button>`).join("")}</div>
    <div class="card">
      <div class="filters"><input data-filter="q" placeholder="Search name, phone, order no or tracking…" value="${esc(filters.q)}"></div>
      ${table([
        ["Order", (o) => `<b>${esc(o.orderNo)}</b><div class="small muted">${shortTime(o.createdAt)} · ${SOURCE[o.source] || esc(o.source)}</div>`],
        ["Customer", (o) => `${esc(o.customerName)}<div class="small muted">${esc(o.phone)}${o.district ? ` · ${esc(o.district)}` : ""}</div>`],
        ["Items", (o) => o.items.map((i) => `${esc(i.name)}${i.variantName ? ` (${esc(i.variantName)})` : ""} ×${i.qty}`).join("<br>")],
        ["Total", (o) => `<b>${taka(o.total)}</b><div class="small muted">${o.paymentMethod}${o.paid ? " · paid" : ""}</div>`],
        ["Status", (o) => `${orderPill(o.status)}${o.status === "pending" && o.callTries ? `<div class="small muted">No answer ×${o.callTries}</div>` : ""}${o.duplicateOf && ["pending", "confirmed"].includes(o.status) ? `<div class="small warn-text">⚠️ Ordered twice?</div>` : ""}`],
      ], data.rows, { emptyText: filters.q ? "No orders match your search" : !count("") ? "No orders yet. Orders from the AI and the ones you add show up here." : filters.status === "pending" ? "No orders to call. New AI orders show up here." : "No orders here", rowAttrs: (o) => `class="click" data-action="open" data-id="${o._id}"` })}
      ${data.pages > 1 ? `<div class="row between mt"><span class="small muted">${data.total} orders</span>
        <div class="row">${data.page > 1 ? `<button class="btn sm light" data-action="page" data-page="${data.page - 1}">‹ Previous</button>` : ""}
        <span class="small">Page ${data.page} of ${data.pages}</span>
        ${data.page < data.pages ? `<button class="btn sm light" data-action="page" data-page="${data.page + 1}">Next ›</button>` : ""}</div></div>` : ""}
    </div>`;
}

/* ---------- order details ---------- */
export async function openOrder(id, refresh) {
  const o = await get(`/api/orders/${id}`);
  const early = ["draft", "pending", "on_hold", "confirmed", "processing"].includes(o.status);
  const body = openModal({
    title: `Order ${o.orderNo}`, wide: true, buttons: [],
    body: `
      <div class="row">${orderPill(o.status)} <span class="small muted">${dateTime(o.createdAt)}</span></div>
      ${o.duplicateOf && ["pending", "confirmed"].includes(o.status) ? `<div class="note mt">⚠️ <b>Ordered twice?</b> The same phone has another order with the same products: <a href="#" data-action="openOther">#${esc(o.duplicateOf)}</a>. Ask on the call and cancel one if it is the same order.</div>` : ""}
      ${o.status === "pending" ? callBox(o) : ""}
      <div class="grid2 mt">
        <div class="box"><h4>Customer</h4><b>${esc(o.customerName)}</b><div>${esc(o.phone)}</div><div class="small">${esc(o.address)}</div><div class="small muted">${esc(o.district || "")} · ${esc(o.zone || "")}</div>
          <div class="mt">${customerLine(o.customer)}</div>
          <div class="row mt">${o.customer.orders ? `<a class="btn sm light" href="#customers?open=${encodeURIComponent(o.phone)}">All their orders</a>` : ""}
          ${o.conversationId ? `<button type="button" class="btn sm light" data-action="openChat">Open chat</button>` : ""}</div></div>
        <div class="box"><h4>Items</h4>${o.items.map((i) => `<div class="line"><span>${esc(i.name)}${i.variantName ? ` (${esc(i.variantName)})` : ""} × ${i.qty}${i.fullPrice > i.price ? ` <span class="pill p-pink">offer</span>` : ""}</span><b>${i.fullPrice > i.price ? `<s class="small muted">${taka(i.fullPrice * i.qty)}</s> ` : ""}${taka(i.price * i.qty)}</b></div>`).join("")}
          <div class="line"><span>Delivery</span><b>${taka(o.deliveryFee)}</b></div>${o.discount ? `<div class="line"><span>Discount</span><b>−${taka(o.discount)}</b></div>` : ""}
          ${o.loyaltyPointsUsed ? `<div class="line"><span>Loyalty points (${o.loyaltyPointsUsed})</span><b>−${taka(o.loyaltyDiscount)}</b></div>` : ""}
          ${o.fulfilment?.mode && o.fulfilment.mode !== "delivery" ? `<div class="line"><span>Delivery</span><b>${o.fulfilment.mode === "pickup" ? `Collect at the branch${o.fulfilment.pickupCode ? ` · code ${esc(o.fulfilment.pickupCode)}` : ""}` : "Digital download"}</b></div>` : ""}
          <div class="line"><span><b>Total</b></span><b>${taka(o.total)}</b></div><div class="small muted">${o.paymentMethod} · ${o.paid ? "paid" : "not paid yet"}</div></div>
      </div>
      ${o.trackingNo ? `<div class="box mt"><h4>Courier</h4>${esc(o.courierName)} · <b>${esc(o.trackingNo)}</b></div>` : ""}
      <div class="box mt" id="trxBox" hidden></div>
      <div class="box mt" id="aiBox" hidden></div>
      <div class="box mt"><h4>🔗 Public tracking link</h4><p class="small muted">The customer opens it with the last 4 digits of their phone. It shows the status, steps and items: no name, phone, address or price.</p><button type="button" class="btn sm light" data-action="trackLink">Copy tracking link</button> <span class="small" id="trackOut"></span></div>
      <div class="box mt"><h4>${o.status === "pending" ? "More" : "Change status"}</h4><div class="row">
        ${(o.status === "pending" ? [] : o.next).map((s) => `<button type="button" class="btn sm ${s === "cancelled" || s === "returned" ? "danger" : ""}" data-action="status" data-to="${s}">→ ${ORDER_STATUS[s][0]}</button>`).join("") || (o.next.length ? "" : `<span class="muted small">This order is finished.</span>`)}
        ${o.paymentMethod === "COD" && !o.codVerified && ["pending", "on_hold"].includes(o.status) ? `<button type="button" class="btn sm light" data-action="verifyCod">☎️ COD verified</button>` : o.codVerified ? `<span class="pill p-green">COD verified</span>` : ""}
        <a class="btn sm light" target="_blank" href="/api/orders/${o._id}/invoice">Print invoice</a>
        ${early ? `<button type="button" class="btn sm light" data-action="edit">Edit details</button>` : ""}
        ${o.fulfilment?.mode === "pickup" && ["confirmed", "processing", "packed"].includes(o.status) && !o.fulfilment.pickupCode ? `<button type="button" class="btn sm" data-action="ready">🏬 Ready for collection</button>` : ""}
        ${o.fulfilment?.mode === "pickup" && o.fulfilment.pickupCode && !o.fulfilment.collectedAt ? `<button type="button" class="btn sm" data-action="collect">✅ Collected (code)</button>` : ""}
        ${o.fulfilment?.mode === "digital" && o.paid && !["delivered", "completed", "cancelled"].includes(o.status) ? `<button type="button" class="btn sm" data-action="sendDownload">⬇️ Send download link</button>` : ""}
        <button type="button" class="btn sm light" data-action="togglePaid">${o.paid ? "Mark as not paid" : "Mark as paid"}</button></div></div>
      <div class="box mt"><h4>Notes</h4><textarea id="orderNotes" rows="2">${esc(o.notes || "")}</textarea><button type="button" class="btn sm light mt" data-action="saveNotes">Save notes</button></div>
      <div class="box mt"><h4>History</h4>${o.history.slice().reverse().map((h) => `<div class="line small"><span>${esc(o.labels[h.status] || h.status)}${h.note ? ` · ${esc(h.note)}` : ""}</span><span>${esc(h.by || "")} · ${dateTime(h.at)}</span></div>`).join("")}</div>`,
  });

  const done = async (msg) => { toast(msg); closeModal(); refresh(); updateCounts(); };
  onAction(body, {
    openChat: () => { closeModal(); location.hash = `inbox?open=${o.conversationId}`; },
    openOther: () => openOrder(o.duplicateOfId, refresh),
    status: (el) => changeStatus(o, el.dataset.to, done),
    saveNotes: async () => { await put(`/api/orders/${o._id}`, { notes: $("#orderNotes").value }); toast("Notes saved"); },
    togglePaid: async () => { await put(`/api/orders/${o._id}`, { paid: !o.paid }); done("Payment updated"); },
    verifyCod: async () => { if (!(await confirmBox("Did you reach the customer, and do they take the parcel and pay cash?", "Yes, verified", false))) return; await post(`/api/orders/${o._id}/verify-cod`); done("Cash on delivery verified"); },
    edit: () => editDetails(o, done),
    noAnswer: async () => { await post(`/api/orders/${o._id}/no-answer`); done("Saved. Try again later"); },
    ready: async () => { const r = await post(`/api/orders/${o._id}/ready`); done(`Ready. Collection code: ${r.pickupCode}`); },
    collect: () => ask("Collected", [{ name: "code", label: "Collection code from the customer", required: true }], { label: "Hand over", save: async (d) => { await post(`/api/orders/${o._id}/collect`, d); done("Handed over"); } }),
    sendDownload: async () => { const r = await post(`/api/orders/${o._id}/send-download`); done(r.sent ? "Download link sent" : `Send this link to the customer: ${r.link}`); },
    trackLink: async () => { const r = await get(`/api/orders/${o._id}/tracking-link`); if (!r.url) return toast("Set PUBLIC_BASE_URL first"); $("#trackOut").textContent = r.url; navigator.clipboard?.writeText(r.url).then(() => toast("Tracking link copied"), () => {}); },
    // Order AI: book the suggested courier (staff press it: autoDispatch stays off), clear a check, approve a large order
    aiBook: async (el) => { await post("/api/fulfilment/shipments", { orderId: o._id, courierKey: el.dataset.key || undefined }); done("Parcel booked"); },
    aiClear: async () => { await post(`/api/orders/${o._id}/order-ai/clear`); done("Check cleared"); },
    aiApprove: async () => { await post(`/api/orders/${o._id}/order-ai/approve`); done("Order approved"); },
    aiRefresh: async () => { await post(`/api/orders/${o._id}/order-ai/refresh`); done("Order AI checked again"); },
    trxOk: async (el) => { await post(`/api/payments/trx-claims/${el.dataset.id}/verify`, { ok: true }); done("Payment verified"); },
    trxNo: async (el) => { await post(`/api/payments/trx-claims/${el.dataset.id}/verify`, { ok: false, note: "not in the statement" }); done("TrxID rejected"); },
  });
  // Order AI: the risk score with its reasons, the suggested courier and why, and what still stops dispatch
  get(`/api/orders/${o._id}/order-ai`).then((a) => {
    const box = body.querySelector("#aiBox");
    if (!box || ["cancelled", "returned"].includes(o.status)) return;
    box.hidden = false;
    const lv = a.risk?.level || "";
    const tone = lv === "hold" ? "p-red" : lv === "verify" ? "p-amber" : "p-green";
    const words = { low: "Low", verify: "Verify", hold: "Hold" };
    const reasons = (a.risk?.reasons || []).map((r) => r.toLowerCase().replace(/_/g, " ")).join(", ");
    const c = a.courier;
    const canBook = c?.id && !a.dispatchStop && ["confirmed", "processing", "packed"].includes(o.status) && !o.trackingNo && c.key && c.kind !== "rider";
    box.innerHTML = `<h4>🤖 Order AI</h4>
      <div class="line"><span>Risk check</span><b>${a.risk ? `<span class="pill ${tone}">${esc(words[lv] || lv)} · ${a.risk.score}/100</span>` : '<span class="muted small">not scored yet</span>'}</b></div>
      ${reasons ? `<div class="small muted">${esc(reasons)}</div>` : ""}
      ${a.needsApproval ? `<div class="line"><span>Large order (from ${taka(a.approvalFrom)})</span><b>${a.approvedBy ? `<span class="pill p-green">approved by ${esc(a.approvedBy)}</span>` : '<span class="pill p-amber">needs a person\'s approval</span>'}</b></div>` : ""}
      <div class="line"><span>Suggested courier</span><b>${c?.id ? `${esc(c.name)} · ${c.score}` : `<span class="muted small">${esc((c?.why || ["not suggested yet"]).join(", "))}</span>`}</b></div>
      ${c?.why?.length && c.id ? `<div class="small muted">${esc(c.why.join(" · "))}</div>` : ""}
      ${a.dispatchStop ? `<div class="small warn-text mt">Not ready for a courier: ${esc(a.dispatchStop)}</div>` : ""}
      <div class="row mt">${canBook ? `<button type="button" class="btn sm" data-action="aiBook" data-key="${esc(c.key)}">📦 Book ${esc(c.name)}</button>` : ""}
        ${(lv === "hold" || lv === "verify") && !a.holdClearedBy ? '<button type="button" class="btn sm light" data-action="aiClear">✓ Check done</button>' : ""}
        ${a.needsApproval && !a.approvedBy ? '<button type="button" class="btn sm light" data-action="aiApprove">✓ Approve order</button>' : ""}
        <button type="button" class="btn sm light" data-action="aiRefresh">↻ Check again</button></div>
      <p class="small muted mt">Automatic booking is ${a.autoDispatch ? "on" : "off"}: a person presses Book.</p>`;
  }).catch(() => {});
  // bKash / Nagad / Rocket TrxIDs the customer sent in the chat (services/payments.claimTrx): a person checks the statement
  get("/api/payments/trx-claims").then((rows) => {
    const mine = rows.filter((p) => p.orderId === o._id);
    const box = body.querySelector("#trxBox");
    if (!mine.length || !box) return;
    box.hidden = false;
    box.innerHTML = `<h4>💳 TrxID to verify</h4>${mine.map((p) => `<div class="line"><span><b>${esc(p.providerRef)}</b> · ${esc(p.reference || p.gateway)} · ${taka(p.amount)}${Math.round(p.amount) !== Math.round(o.total - (o.paidAmount || 0)) ? ` <span class="warn-text">(due ${taka(o.total - (o.paidAmount || 0))})</span>` : ""}</span><span><button type="button" class="btn sm" data-action="trxOk" data-id="${esc(p._id)}">✓ In statement</button> <button type="button" class="btn sm light" data-action="trxNo" data-id="${esc(p._id)}">✗ Not found</button></span></div>`).join("")}`;
  }).catch(() => {});
}

// "New customer" or what happened to their other orders (returns and cancels in red: think before sending)
function customerLine(c) {
  if (!c?.orders) return `<span class="pill p-blue">New customer</span>`;
  const bad = c.returned + c.cancelled;
  return `<div class="small">${c.orders} other order${c.orders > 1 ? "s" : ""} · ${c.delivered} delivered${bad ? ` · <b class="warn-text">${c.returned} returned, ${c.cancelled} cancelled</b>` : ""}</div>`;
}

// Orders the AI takes wait here until the shop calls the customer and presses Confirm
function callBox(o) {
  const tel = String(o.phone).replace(/[^0-9+]/g, "");
  return `<div class="call-box mt">
    <div><div class="small muted">Call the customer, then confirm the order</div>
      <a class="call-number" href="tel:${esc(tel)}">📞 ${esc(o.phone)}</a>
      ${o.callTries ? `<div class="small muted">No answer ${o.callTries} time(s)${o.lastCallAt ? `, last ${dateTime(o.lastCallAt)}` : ""}</div>` : ""}</div>
    <div class="call-actions">
      <a class="btn light" href="tel:${esc(tel)}">📞 Call</a>
      ${o.paymentMethod === "COD" && !o.codVerified ? `<button type="button" class="btn light" data-action="verifyCod">☎️ COD verified</button>` : ""}
      <button type="button" class="btn" data-action="status" data-to="confirmed">✅ Confirm</button>
      <button type="button" class="btn light" data-action="noAnswer">No answer</button>
      <button type="button" class="btn danger" data-action="status" data-to="cancelled">Cancel</button>
    </div></div>`;
}

// Some statuses need extra information first
function changeStatus(o, to, done) {
  const send = async (extra = {}) => {
    const r = await post(`/api/orders/${o._id}/status`, { status: to, ...extra });
    // r.told: did the customer get a message on Messenger / Instagram?
    const told = !r.told ? "" : r.told.sent ? " · the customer got a message" : " · the customer was NOT messaged (no chat from them in 24 hours). Tell them on the phone.";
    done(`Order is now ${ORDER_STATUS[to][0]}${told}`);
  };
  if (to === "shipped") {
    return openModal({ title: "Ship order", buttons: [["ok", "Mark as shipped"]],
      body: `<div class="f2"><div><label>Courier</label><input name="courierName" placeholder="Steadfast, Pathao, own rider…"></div><div><label>Tracking number</label><input name="trackingNo"></div></div>`,
      onSubmit: (d) => send(d) });
  }
  if (to === "cancelled") {
    return openModal({ title: "Cancel order", buttons: [["ok", "Cancel order", "danger"]],
      body: `<label>Why is it cancelled?</label><input name="note" required placeholder="Customer didn't pick up the phone" value="${o.callTries ? `No answer after ${o.callTries} calls` : ""}">`,
      onSubmit: (d) => send(d) });
  }
  if (to === "returned") {
    return openModal({ title: "Parcel returned", buttons: [["ok", "Save return", "danger"]],
      body: `<label>Reason</label><input name="note" placeholder="Customer refused"><p class="small muted mt">The parcel waits in Returns for an inspection before its items can be sold again.</p>`,
      onSubmit: (d) => send(d) });
  }
  return send();
}

function editDetails(o, done) {
  openModal({ title: "Edit customer details",
    body: `<div class="f2"><div><label>Name</label><input name="customerName" value="${esc(o.customerName)}"></div><div><label>Phone</label><input name="phone" value="${esc(o.phone)}"></div></div>
      <div class="mt"><label>Address</label><input name="address" value="${esc(o.address)}"></div>
      <div class="f2 mt"><div><label>District</label><input name="district" value="${esc(o.district || "")}"></div><div><label>Discount (৳)</label><input type="number" name="discount" value="${o.discount || 0}"></div></div>
      <p class="small muted mt">The delivery fee is recalculated from the address.</p>`,
    onSubmit: async (d) => { await put(`/api/orders/${o._id}`, d); done("Order updated"); } });
}

/* ---------- new order ---------- */
export async function orderForm(refresh) {
  const [products, settings, branches] = await Promise.all([get("/api/products"), places || get("/api/settings"), get("/api/team/branches").catch(() => [])]);
  places = settings;
  const body = openModal({
    title: "New order", wide: true, buttons: [["save", "Create order"]],
    body: `${districtList(settings.districts)}
      <div class="f3"><div><label>Customer name</label><input name="customerName" required></div><div><label>Phone</label><input name="phone" required placeholder="01XXXXXXXXX"></div><div><label>District</label><input name="district" list="districts" placeholder="Dhaka"></div></div>
      <div class="f3 mt"><div><label>Delivery</label><select name="fulfilment" aria-label="Delivery">${options([["delivery", "Home delivery (courier)"], ["pickup", "Collect at a branch"], ["digital", "Digital download"]])}</select></div>
        <div><label>Branch for collection</label><select name="pickupBranchId" aria-label="Branch for collection">${options([["", "–"], ...branches.filter((b) => b.active !== false).map((b) => [b._id, b.name])])}</select></div>
        <div><label>Use loyalty points</label><input type="number" name="redeemPoints" min="0" value="0" aria-label="Use loyalty points"></div></div>
      <div class="mt"><label>Full address</label><input name="address" placeholder="House, road, area (not needed for collection or downloads)"></div>
      <h4 class="mt">Products</h4><div id="itemRows">${itemRow(products)}</div>
      <button type="button" class="btn sm light mt" data-action="addRow">+ Add product</button>
      <div class="f3 mt"><div><label>Payment</label><select name="paymentMethod">${options(["COD", "bKash", "Nagad"])}</select></div><div><label>Discount (৳)</label><input type="number" name="discount" min="0" value="0"></div>
        <div><label>Status</label><select name="confirmed">${options([["yes", "Confirmed (I called the customer)"], ["", "Pending"]], "yes")}</select></div></div>
      <div class="mt"><label>Notes</label><input name="notes"></div>
      <div class="box mt" id="price"><span class="muted small">Choose products to see the total.</span></div>`,
    onSubmit: async (d) => {
      const data = { ...d, items: readItems(d), confirmed: !!d.confirmed };
      let order;
      try { order = await post("/api/orders", data); }
      catch (e) {
        if (e.code !== "DOUBLE_ORDER") throw e;
        // the same customer already has this order: ask before making a second one
        if (!(await confirmBox(`${e.message} Create a second order anyway?`, "Create anyway", false))) return true; // keep the form open
        order = await post("/api/orders", { ...data, allowDouble: true });
      }
      toast(`Order ${order.orderNo} created`);
      refresh();
      updateCounts();
    },
  });
  onAction(body, {
    addRow: () => body.querySelector("#itemRows").insertAdjacentHTML("beforeend", itemRow(products)),
    removeRow: (el) => { if (body.querySelectorAll(".item-row").length > 1) el.closest(".item-row").remove(); showPrice(); },
  });
  // Live total from the server (same maths as the real order)
  const showPrice = async () => {
    const d = readForm($("#modalForm"));
    const items = readItems(d);
    if (!items.length) return;
    try {
      const p = await post("/api/orders/quote", { items, address: d.address, district: d.district, discount: d.discount, fulfilment: d.fulfilment, phone: d.phone, redeemPoints: d.redeemPoints });
      body.querySelector("#price").innerHTML = `<div class="line"><span>Products</span><b>${taka(p.subtotal)}</b></div><div class="line"><span>Delivery (${esc(p.zone?.zone || "")})</span><b>${taka(p.deliveryFee)}</b></div>${p.discount ? `<div class="line"><span>Discount</span><b>−${taka(p.discount)}</b></div>` : ""}<div class="line"><span><b>Total</b></span><b>${taka(p.total)}</b></div>`;
    } catch (e) { body.querySelector("#price").innerHTML = `<span class="small" style="color:var(--red)">${esc(e.message)}</span>`; }
  };
  body.addEventListener("change", showPrice);
}
