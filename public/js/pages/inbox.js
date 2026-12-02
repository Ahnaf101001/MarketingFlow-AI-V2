// Customer Inbox: chats on the left, the conversation in the middle, the order the AI is collecting on the right.
// Refreshes every 5 seconds while the page is open (the server answers "nothing new" when nothing changed).
// On a phone you see one part at a time: chat list -> chat -> order.
import { get, post, put, del } from "../api.js";
import { esc, taka, dateTime, shortTime, onAction, openModal, closeModal, toast, orderPill, $, confirmBox, debounce, icon, loading, moreMenu } from "../ui.js";
import { itemRow, readItems, districtList } from "../shared.js";
import { pickPhoto, shrinkPhoto } from "../photo.js";
import { updateCounts } from "../app.js";

const state = { tab: "open", q: "", openId: null, chat: null };
const channelTag = (c) => `<span class="pill ${c === "Simulator" ? "p-grey" : c === "Instagram" ? "p-pink" : c === "Website" ? "p-green" : "p-blue"}">${esc(c)}</span>`;

export async function render(root, params) {
  if (params.tab) state.tab = params.tab;
  if (params.open) state.openId = params.open;
  root.innerHTML = `
    <div class="page-head"><div><h1>Chats</h1><p>The AI answers Messenger and Instagram and takes orders. You can take over any time.</p></div>
      <button class="btn light" data-action="simulate">✨ Test the AI</button></div>
    <div class="inbox ${state.openId ? "show-chat" : ""}" id="inbox">
      <div class="chats"><div class="filters"><div class="tabs" id="tabs" style="margin:0"></div><input id="search" placeholder="Search name, message, phone…" value="${esc(state.q)}"></div><div class="chat-list" id="chatList">${loading()}</div></div>
      <div class="thread" id="thread"></div>
      <div class="side-panel" id="sidePanel"></div>
    </div>`;

  onAction(root, {
    tab: (el) => { state.tab = el.dataset.tab; drawList(); },
    older: async () => { const c = state.chat, first = state.older?.id === c._id ? state.older.first : c.messages[0]?.at; const r = await get(`/api/inbox/${c._id}/messages?before=${encodeURIComponent(first)}`); state.older = { id: c._id, first: r.rows[0]?.at || first, html: r.rows.map((m) => bubble(m, true, -1)).join("") + (state.older?.id === c._id ? state.older.html : "") }; if ($("#olderBox")) $("#olderBox").innerHTML = state.older.html; if (!r.more) document.querySelector('[data-action="older"]')?.remove(); },
    openChat: (el) => { state.openId = el.dataset.id; state.chat = null; $("#inbox").classList.add("show-chat"); $("#thread").innerHTML = loading(); return refreshAll(); },
    back: () => { state.openId = null; state.chat = null; $("#inbox").classList.remove("show-chat", "show-order"); return refreshAll(); },
    toggleOrder: () => $("#inbox").classList.toggle("show-order"),
    send: () => sendReply(),
    // test chat: tap a quick-reply button the AI offered (sizes, Confirm…), like a customer would
    teach: (el) => teachAI(Number(el.dataset.i)),
    quick: (el) => { if (!state.chat?.simulator) return; $("#replyBox").value = el.dataset.text; return sendReply(); },
    aiToggle: async () => { await post(`/api/inbox/${state.openId}/ai`, { on: state.chat.aiPaused }); refreshAll(); },
    assign: async () => {
      const agents = await get("/api/support/agents");
      openModal({ title: "Assign", body: `<label>Person</label><select name="userId"><option value="auto">Automatic</option>${agents.map((a) => `<option value="${a._id}">${esc(a.name)}</option>`).join("")}</select><label class="mt">Priority</label><select name="priority">${["low", "normal", "high", "urgent"].map((x) => `<option>${x}</option>`).join("")}</select><label class="mt">Department</label><input name="department" value="${esc(state.chat?.department || "")}">`, onSubmit: async (f) => { await post(`/api/inbox/${state.openId}/assign`, f); toast("Assigned"); state.chat = null; await refreshAll(); } });
    },
    useSuggestion: () => { $("#replyBox").value = state.chat.suggestion.text; $("#replyBox").focus(); },
    closeChat: async () => { await post(`/api/inbox/${state.openId}/status`, { status: state.chat.status === "closed" ? "open" : "closed" }); refreshAll(); },
    deleteChat: async () => { if (!(await confirmBox("Delete this test chat?", "Delete"))) return; await del(`/api/inbox/${state.openId}`); state.openId = null; state.chat = null; $("#inbox").classList.remove("show-chat", "show-order"); refreshAll(); },
    suggest: async (el) => {
      el.disabled = true;
      try { const s = await post(`/api/inbox/${state.openId}/suggest`); $("#replyBox").value = s.reply || ""; toast(s.summary || "Suggestion ready"); }
      finally { el.disabled = false; }
    },
    editDraft: () => editDraft(),
    placeOrder: async () => {
      if (!(await confirmBox("Create the order from this chat? The customer gets a confirmation message.", "Create order", false))) return;
      const order = await post(`/api/inbox/${state.openId}/place-order`, { tellCustomer: true });
      toast(`Order ${order.orderNo} created`);
      refreshAll();
    },
    simulate: () => startSimulator(),
    photo: () => sendPhoto(state.openId),
  });
  $("#search").addEventListener("input", debounce((e) => { state.q = e.target.value; drawList(); }));
  root.addEventListener("change", (e) => {
    if (e.target.id !== "simPhoto" || !e.target.files[0]) return;
    sendTestPhoto(e.target.files[0]).catch((err) => toast(err.message, true));
    e.target.value = "";
  });
  // the reply box grows with the text (up to ~5 lines)
  root.addEventListener("input", (e) => { if (e.target.id !== "replyBox") return; const t = e.target; t.style.height = "44px"; t.style.height = Math.min(t.scrollHeight + 2, 130) + "px"; });
  root.addEventListener("keydown", (e) => { if (e.target.id === "replyBox" && e.key === "Enter" && !e.shiftKey) { e.preventDefault(); sendReply().catch((err) => toast(err.message, true)); } });

  await refreshAll();
  // computer: a chat is open right away. One that was read already, because opening marks a chat as read
  const first = !state.openId && !params.simulate && innerWidth > 800 && $("#chatList .chat-row:not(.unread)");
  if (first) { state.openId = first.dataset.id; await refreshAll(); }
  if (params.simulate) startSimulator();
  const timer = setInterval(() => {
    if (!root.isConnected) return clearInterval(timer);
    if (!document.hidden) refreshAll(true); // no need to ask while the tab is in the background
  }, 5000);
}

async function refreshAll(quiet = false) {
  // the open chat first: opening it marks it as read, so the list shows the right unread count
  // (stop quietly if you already left this page while it was loading)
  try { await drawChat(quiet); await drawList(); } catch (e) { if (!quiet && $("#inbox")) toast(e.message, true); }
}

// the same customer always gets the same colour
const hue = (id) => [...String(id)].reduce((h, ch) => (h * 31 + ch.charCodeAt(0)) % 360, 7);
const face = (c) => `<div class="face" style="--h:${hue(c._id)}">${c.avatar ? `<img src="${esc(c.avatar)}" alt="" data-onerr="remove">` : ""}<span>${esc(c.customerName[0] || "?")}</span></div>`;

/* ---------- left: chat list ---------- */
async function drawList() {
  const data = await get(`/api/inbox?tab=${state.tab}&q=${encodeURIComponent(state.q)}`);
  if (!$("#chatList")) return; // you left the page
  $("#tabs").innerHTML = [["open", "Open"], ["needs_human", `Needs you${data.needsHuman ? ` (${data.needsHuman})` : ""}`], ["mine", "Mine"], ["closed", "Closed"]]
    .map(([k, l]) => `<button class="tab ${state.tab === k ? "on" : ""}" data-action="tab" data-tab="${k}">${l}</button>`).join("");
  // like a messaging app: name and time, the last message, then who is answering
  $("#chatList").innerHTML = data.rows.map((c) => `
    <div class="chat-row ${c._id === state.openId ? "on" : ""} ${c.unread ? "unread" : ""}" data-action="openChat" data-id="${c._id}">
      ${face(c)}
      <div class="who">
        <div class="who-top"><b>${esc(c.customerName)}</b><time>${shortTime(c.updatedAt)}</time></div>
        <div class="who-msg"><small>${esc(c.lastMessage)}</small>${c.unread ? `<span class="dot-count">${c.unread}</span>` : ""}</div>
        <div class="who-tags"><span class="ch ch-${esc(String(c.channel).toLowerCase())}">${esc(c.channel === "Simulator" ? "Test chat" : c.channel)}</span>${c.status === "needs_human" ? `<span class="tag-red">Needs you</span>` : !data.aiOn || c.aiPaused ? `<span>AI off</span>` : `<span class="tag-ai">AI answering</span>`}${c.draftStatus === "placed" ? `<span class="tag-green">Ordered</span>` : ""}</div></div>
    </div>`).join("") || `<div class="empty"><b>No chats here</b>New Messenger and Instagram messages appear here.</div>`;
}

/* ---------- middle + right: one chat ---------- */
async function drawChat(quiet = false) {
  if (!state.openId) {
    $("#thread").innerHTML = `<div class="empty" style="margin:auto"><b>Choose a chat</b>or test your AI with the simulator.</div>`;
    $("#sidePanel").innerHTML = "";
    return;
  }
  const id = state.openId;
  const same = state.chat?._id === id;
  const c = await get(`/api/inbox/${id}${quiet && same ? `?since=${encodeURIComponent(state.chat.updatedAt)}` : ""}`);
  if (c.unchanged || id !== state.openId || !$("#thread")) return; // nothing new (keeps what you are typing), or you left the page
  state.chat = c;
  const typing = same ? $("#replyBox")?.value || "" : "";
  const atBottom = !same || !$("#messages") || $("#messages").scrollHeight - $("#messages").scrollTop - $("#messages").clientHeight < 80;
  const oldScroll = $("#messages")?.scrollTop;

  $("#thread").innerHTML = `
    <div class="thread-head"><div class="row" style="flex-wrap:nowrap"><button class="btn sm light back" data-action="back" title="Back to all chats">${icon("back")}</button><div><b>${esc(c.customerName)}</b> ${channelTag(c.channel)}
      ${c.status === "needs_human" ? `<div class="small" style="color:var(--red)">Needs you: ${esc(c.handoffReason || "")}</div>` : ""}</div></div>
      <div class="row">
        <button class="btn sm light order-btn" data-action="toggleOrder">🧾 Order${c.draft?.items?.length && c.draft.status !== "placed" ? " •" : ""}</button>
        ${c.aiOn === false
          ? `<a class="btn sm light" href="#settings?tab=ai" title="The AI is off for all chats">🤖 AI off · Settings</a>`
          : `<button class="btn sm ${c.aiPaused ? "" : "light"}" data-action="aiToggle">${c.aiPaused ? "🤖 Turn AI on" : "✋ Take over"}</button>`}
        ${moreMenu(`<button type="button" class="menu-item" data-action="assign">Assign…</button><button type="button" class="menu-item" data-action="closeChat">${c.status === "closed" ? "Reopen chat" : "Close chat"}</button>${c.simulator ? `<button type="button" class="menu-item danger" data-action="deleteChat">Delete test chat</button>` : ""}`)}</div></div>
    ${c.replyWindow === "human_agent" && !c.simulator ? `<div class="note small">More than 24 hours passed. A person (not the AI) may still answer for 7 days, about the customer's question only, no promotion.</div>` : ""}
    <div class="messages" id="messages">${c.messages.length >= 300 || state.older?.id === c._id ? `<button type="button" class="btn sm light" data-action="older">Earlier messages</button><div id="olderBox">${state.older?.id === c._id ? state.older.html : ""}</div>` : ""}${c.messages.map((m, i) => bubble(m, c.simulator, i)).join("")}</div>
    <div class="composer">
      ${c.simulator
        ? `<textarea id="replyBox" rows="1" placeholder="Write as the customer…"></textarea>
           <label class="btn light icon-btn" title="Send a photo as the customer">📷<input type="file" id="simPhoto" accept="image/*" hidden></label><button class="btn send-btn" data-action="send" title="Send">${icon("send")}<span>Send</span></button>`
        : `<textarea id="replyBox" rows="1" placeholder="${c.canReply ? "Write a reply… (the AI pauses)" : "24 hours passed: wait for the customer to write"}" ${c.canReply ? "" : "disabled"}></textarea>
           <button class="btn light icon-btn" data-action="photo" title="Send a photo" ${c.canReply ? "" : "disabled"}>📷</button><button class="btn light icon-btn" data-action="suggest" title="AI writes a reply for you">✨</button><button class="btn send-btn" data-action="send" title="Send" ${c.canReply ? "" : "disabled"}>${icon("send")}<span>Send</span></button>`}
    </div>`;
  $("#replyBox").value = typing;
  $("#messages").scrollTop = atBottom ? 1e9 : oldScroll; // stay where you were reading unless you were at the end
  drawSidePanel(c);
}

// One chat message. Photos from the customer are shown; quick-reply buttons appear under the AI message.
function bubble(m, simulator, i) {
  const who = { customer: "Customer", ai: "AI", agent: "You", system: "" }[m.from];
  const photo = m.image ? `<a href="${esc(m.image)}" target="_blank" rel="noopener"><img class="msg-photo" src="${esc(m.image)}" alt="photo" data-onerr="📷 photo (link expired)"></a>` : "";
  const buttons = m.buttons?.length ? `<div class="quick">${m.buttons.map((b) => `<button type="button" class="quick-btn" ${simulator ? `data-action="quick" data-text="${esc(b)}"` : "disabled"}>${esc(b)}</button>`).join("")}</div>` : "";
  const via = m.meta?.via ? ` · ${esc(m.meta.via)}${m.meta.confidence != null ? ` ${m.meta.confidence}%` : ""}${m.meta.sources?.length ? ` · ${m.meta.sources.length} source(s)` : ""}` : "";
  return `<div class="bubble ${m.from}">${photo}${m.image && /^\[image/.test(m.text) ? "" : esc(m.text)}${m.error ? `<div class="error">Not delivered: ${esc(m.error)}</div>` : ""}${buttons}<small>${who} ${dateTime(m.at)}${via}${m.from === "agent" && !m.image ? ` · <a href="#" class="teach-link" data-action="teach" data-i="${i}">🧠 Teach AI</a>` : ""}</small></div>`;
}

// The shop answered something the AI didn't know: save the question + answer so the AI answers it next time
function teachAI(i) {
  const msgs = state.chat.messages;
  const answer = msgs[i]?.text || "";
  const question = [...msgs.slice(0, i)].reverse().find((m) => m.from === "customer")?.text || "";
  openModal({
    title: "🧠 Teach the AI",
    buttons: [["save", "Teach"]],
    body: `<p class="muted">Next time a customer asks this, the AI answers by itself. Write it so it works for every customer.</p>
      <div class="mt"><label>Customer's question</label><input name="question" value="${esc(question)}"></div>
      <div class="mt"><label>The right answer</label><textarea name="answer" rows="4">${esc(answer)}</textarea></div>`,
    onSubmit: async (f) => { await post("/api/settings/teach", f); toast("The AI learned it ✅"); },
  });
}

// The shop sends a photo: tap a product's photo, or upload one from this phone / computer
async function sendPhoto(id) {
  const products = (await get("/api/products")).filter((p) => p.imageUrl);
  const body = openModal({
    title: "Send a photo", buttons: [],
    body: `${products.length ? `<p class="small muted">Tap a product to send its photo.</p>
        <div class="photo-grid mt">${products.map((p) => `<button type="button" class="photo-pick" data-action="pick" data-id="${p._id}"><img src="${esc(p.imageUrl)}" alt="" loading="lazy"><span>${esc(p.name)}</span></button>`).join("")}</div>`
        : `<p class="small muted">Add photos to your products (Products → Edit) to send them with one tap. The AI sends them too.</p>`}
      <button type="button" class="btn light full mt" data-action="upload">📷 Upload a photo from this device</button>`,
  });
  const send = async (data) => { await post(`/api/inbox/${id}/photo`, data); closeModal(); toast("Photo sent"); state.chat = null; await refreshAll(); };
  onAction(body, {
    pick: (el) => send({ productId: el.dataset.id }),
    upload: async () => { const file = await pickPhoto(); if (file) await send({ image: await shrinkPhoto(file) }); },
  });
}

// Test chat: send a photo as the customer. Made smaller first (max 1024 px) so it uploads fast.
async function sendTestPhoto(file) {
  const img = await createImageBitmap(file);
  const scale = Math.min(1, 1024 / Math.max(img.width, img.height));
  const canvas = Object.assign(document.createElement("canvas"), { width: Math.round(img.width * scale), height: Math.round(img.height * scale) });
  canvas.getContext("2d").drawImage(img, 0, 0, canvas.width, canvas.height);
  $("#messages").insertAdjacentHTML("beforeend", `<div class="bubble customer">📷 [photo]</div><div class="bubble ai typing"><i></i><i></i><i></i></div>`);
  $("#messages").scrollTop = 1e9;
  try { await post("/api/inbox/simulate", { conversationId: state.openId, image: canvas.toDataURL("image/jpeg", 0.85) }); }
  finally { state.chat = null; await refreshAll(); }
}

function drawSidePanel(c) {
  const d = c.draft || { items: [] };
  const placed = d.status === "placed";
  $("#sidePanel").innerHTML = `
    <button class="btn sm light order-btn" data-action="toggleOrder">✕ Close</button>
    ${c.suggestion?.text ? `<div class="box"><h4>AI suggestion${c.suggestion.confidence != null ? ` (${c.suggestion.confidence}%)` : ""}</h4>${c.suggestion.summary ? `<p class="small muted">${esc(c.suggestion.summary)}</p>` : ""}<p>${esc(c.suggestion.text)}</p><button class="btn sm mt" data-action="useSuggestion">Use</button></div>` : ""}
    ${c.summary || c.department || c.slaDueAt ? `<div class="box"><h4>For the agent</h4>${c.summary ? `<p>${esc(c.summary)}</p>` : ""}<p class="small muted">${esc([c.department, c.priority, c.language].filter(Boolean).join(" · "))}${c.slaDueAt ? ` · answer by ${shortTime(c.slaDueAt)}` : ""}</p>${c.customerId ? `<a class="small" href="#crm?tab=people">CRM</a>` : ""}</div>` : ""}
    <div class="box"><h4>Order in this chat ${placed ? "· ✅ placed" : d.status === "awaiting_confirm" ? "· waiting for Confirm" : ""}</h4>
      ${placed ? `<p>Order <b>${esc(d.orderNo)}</b> was created.</p>` : `
        ${(d.items || []).map((i) => `<div class="line"><span>${esc(i.name)}${i.variantName ? ` (${esc(i.variantName)})` : ""} × ${i.qty}</span><b>${taka(i.price * i.qty)}</b></div>`).join("") || `<p class="small muted">No products yet.</p>`}
        ${d.items?.length ? `<div class="line"><span>Delivery ${esc(d.zone?.name || "")}</span><b>${taka(c.totals.fee)}</b></div><div class="line"><span><b>Total</b></span><b>${taka(c.totals.total)}</b></div>` : ""}
        <div class="small mt">👤 ${esc(d.name || "—")}<br>📞 ${esc(d.phone || "—")}<br>📍 ${esc(d.address || "—")}${d.district ? ", " + esc(d.district) : ""}</div>
        ${c.missing.length ? `<div class="note small mt">Still missing: ${esc(c.missing.join(", "))}</div>` : `<div class="good small mt">Ready to order</div>`}`}
      <div class="row mt"><button class="btn sm light" data-action="editDraft">${placed ? "Start a new order" : "Edit"}</button>
        ${!placed && !c.missing.length ? `<button class="btn sm" data-action="placeOrder">Create order</button>` : ""}</div></div>
    <div class="box"><h4>Orders from this customer</h4>${c.orders.map((o) => `<div class="line"><a href="#orders?open=${o._id}">${esc(o.orderNo)}</a>${orderPill(o.status)}</div>`).join("") || `<p class="small muted">None yet.</p>`}</div>`;
}

async function sendReply() {
  const box = $("#replyBox");
  const text = box.value.trim();
  if (!text) return;
  box.value = ""; box.style.height = "";
  try {
    if (state.chat.simulator) {
      box.placeholder = "AI is typing…";
      $("#messages").insertAdjacentHTML("beforeend", `<div class="bubble customer">${esc(text)}</div><div class="bubble ai typing"><i></i><i></i><i></i></div>`);
      $("#messages").scrollTop = 1e9;
      await post("/api/inbox/simulate", { conversationId: state.openId, text });
    } else {
      await post(`/api/inbox/${state.openId}/reply`, { text });
    }
  } catch (e) {
    box.value = text;
    state.chat = null;
    refreshAll(true); // removes the "typing" dots
    throw e;
  }
  state.chat = null; // force a full redraw
  await refreshAll();
  updateCounts();
}

async function editDraft() {
  const [products, settings] = await Promise.all([get("/api/products"), get("/api/settings")]);
  const d = state.chat.draft?.status === "placed" ? { name: state.chat.draft.name, phone: state.chat.draft.phone, address: state.chat.draft.address, district: state.chat.draft.district, items: [] } : state.chat.draft || {};
  const body = openModal({
    title: "Order details", wide: true,
    body: `${districtList(settings.districts)}
      <div class="f3"><div><label>Name</label><input name="name" value="${esc(d.name || "")}"></div><div><label>Phone</label><input name="phone" value="${esc(d.phone || "")}"></div><div><label>District</label><input name="district" list="districts" value="${esc(d.district || "")}"></div></div>
      <div class="mt"><label>Address</label><input name="address" value="${esc(d.address || "")}"></div>
      <h4 class="mt">Products</h4><div id="itemRows">${(d.items?.length ? d.items : [{}]).map((i) => itemRow(products, i)).join("")}</div>
      <button type="button" class="btn sm light mt" data-action="addRow">+ Add product</button>`,
    onSubmit: async (f) => {
      await put(`/api/inbox/${state.openId}/draft`, { name: f.name, phone: f.phone, address: f.address, district: f.district, items: readItems(f) });
      toast("Order details saved");
      state.chat = null;
      refreshAll();
    },
  });
  onAction(body, {
    addRow: () => body.querySelector("#itemRows").insertAdjacentHTML("beforeend", itemRow(products)),
    removeRow: (el) => { if (body.querySelectorAll(".item-row").length > 1) el.closest(".item-row").remove(); },
  });
}

function startSimulator() {
  openModal({
    title: "Test the AI", buttons: [["start", "Start chat"]],
    body: `<p class="small muted">You play the customer. Nothing is sent to Facebook. The AI uses your real products, stock and delivery fees.</p>
      <div class="mt"><label>Customer name</label><input name="name" value="Test customer"></div>
      <div class="mt"><label>First message</label><input name="text" required value="Assalamu alaikum, ki ki product ache?"></div>`,
    onSubmit: async (f) => {
      const r = await post("/api/inbox/simulate", f);
      state.openId = r.conversationId;
      state.chat = null;
      state.tab = "open";
      $("#inbox").classList.add("show-chat");
      await refreshAll();
    },
  });
}
