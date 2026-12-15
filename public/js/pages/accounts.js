// Connections: everything the shop connects, on one page.
//   Facebook Page + Instagram: add your own Meta app, connect your Page (and its Instagram), check, disconnect.
//   Your website (WooCommerce / Shopify / a developer-made website): see js/website.js
//   GET/PUT/DELETE /api/accounts/app  -> the shop's own Meta app (services/metaApp.js)
//   /api/meta/connect                 -> Facebook login (uses the own app if saved, otherwise the shared app)
//   /api/meta/connect?with=instagram  -> same login, also asks for Instagram and saves the linked account
import { get, post, put, del } from "../api.js";
import { esc, dateTime, onAction, toast, pill, table, confirmBox, $, openModal, taka } from "../ui.js";
import { isPhone } from "../app.js";
import { can } from "../kit.js";
import { t } from "../i18n.js";
import { drawWebsite } from "../website.js";
import { drawWebChat } from "../webchat.js";
import { drawAdAccounts } from "../adAccounts.js";

let showForm = false;
let waitTimer = null;
// the "Scan for products" running from this page: { ids, at } (the button becomes a status badge; nothing spins)
let scanJob = null;
let progressTimer = null;

export async function render(root, params) {
  if (params.connected) toast(Number(params.instagram) ? `Connected ${params.instagram} Instagram account(s)` : `Connected ${params.pages || 0} Page(s)`);
  if (params.taken) toast(`Not connected: ${params.taken}. This Page is already connected to another MarketingFlow account.`, true);
  if (params.error) toast(params.error, true);
  if (params.connected || params.error) history.replaceState(null, "", "#accounts");
  showForm = false;
  onAction(root, {
    check: async () => { await post("/api/accounts/check"); toast("Checked"); draw(root); },
    remove: async (el) => {
      const ig = el.dataset.platform === "Instagram";
      const q = ig ? "Disconnect this Instagram account? The AI will stop answering its messages and comments." : "Disconnect this Page? The AI will stop answering its messages and comments (and its Instagram, if connected).";
      if (!(await confirmBox(q, "Disconnect"))) return;
      await del(`/api/accounts/${el.dataset.id}`);
      draw(root);
    },
    openForm: () => { showForm = true; draw(root); },
    closeForm: () => { showForm = false; draw(root); },
    saveApp: async () => {
      const r = await put("/api/accounts/app", { appId: $("#appId").value, appSecret: $("#appSecret").value, configId: $("#configId").value });
      toast(r.webhookOk ? `Saved: ${r.name}` : `Saved ${r.name}, but messages are not switched on yet`, !r.webhookOk);
      showForm = false;
      draw(root);
    },
    removeApp: async () => {
      if (!(await confirmBox("Stop using your own Meta app?", "Remove"))) return;
      await del("/api/accounts/app");
      toast("Removed");
      draw(root);
    },
    // "Scan your Meta app / Page for products?" (services/metaProductScan.js): never added without this answer
    scanAuto: async () => {
      if (!(await confirmBox("Scan your connected Page(s) and add the products found to Products? Products that are already there are not changed; a product without a written price is saved as a draft.", "Scan & add"))) return;
      await post("/api/accounts/discovery", { decision: "auto" });
      toast("Scanning your Page for products…");
      waitForScan(root);
      draw(root);
    },
    scanPreview: async (el) => { if (!el.dataset.id) await post("/api/accounts/discovery", { decision: "preview" }); startPreview(root, el.dataset.id ? [el.dataset.id] : null); },
    scanLater: async () => { await post("/api/accounts/discovery", { decision: "later" }); toast("OK. You can scan any time with \"Scan for products\" beside your Page."); draw(root); },
    copy: async (el) => {
      try { await navigator.clipboard.writeText(el.dataset.text); toast("Copied"); } catch { toast(el.dataset.text); }
    },
  });
  await draw(root, params.connected);
}

async function draw(root, justConnected) {
  const [all, app, scan] = await Promise.all([get("/api/accounts"), get("/api/accounts/app"), get("/api/accounts/discovery").catch(() => null)]);
  const pages = all.filter((a) => a.platform === "Facebook");
  const instagram = all.filter((a) => a.platform === "Instagram");
  const canConnect = !!(app.own || app.sharedApp);
  const formOpen = showForm || !canConnect; // no app at all: the form is the first step

  root.innerHTML = `
    <div class="page-head"><div><h1>Connections</h1><p>Your Facebook Page, Instagram, website and website chat, in one place.</p></div>
      <div class="row">${pages.length ? `<button class="btn light" data-action="check">Check connection</button>` : ""}
        ${canConnect ? `<a class="btn ${pages.length ? "light" : ""}" href="/api/meta/connect">${pages.length ? "Add another Page" : "Connect Facebook"}</a>` : ""}</div></div>
    ${scan?.pending && can("catalogue.edit") ? scanBanner(scan) : ""}
    ${justConnected ? `<div class="card good-card"><b>Connected. Next: train the AI on your shop.</b><p class="small muted">It reads this Page and your website and learns your delivery, payment and return rules.</p><a class="btn mt" href="#train">Train the AI →</a></div>` : ""}

    <h2 class="conn-title">📘 Facebook & Instagram</h2>
    <p class="small muted conn-sub">The AI answers Messenger and Instagram chats and comments, and your posts are published there.</p>
    ${isPhone()
      ? (canConnect ? "" : `<div class="note">Connecting needs a Meta app first. Set it up once from a computer (this Connections page), then connect here.</div>`) // the long app set-up is for a computer
      : `<div class="card">
      <h3>Meta app</h3>
      ${appStatus(app)}
      ${formOpen ? appForm(app) : ""}
    </div>`}

    <div class="card">
      <h3>Connected Page</h3>
      ${table([
        ["Page", (a) => `<div class="row">${a.pictureUrl ? `<img src="${esc(a.pictureUrl)}" alt="" data-onerr="remove" referrerpolicy="no-referrer" style="width:28px;height:28px;border-radius:50%">` : ""}<div><b>${esc(a.accountName)}</b><div class="small muted">${esc(a.accountId)}</div></div></div>`],
        ["Status", (a) => (a.status === "active" ? pill("Working", "green") : pill("Reconnect needed", "red")) + (a.statusNote ? `<div class="small muted">${esc(a.statusNote)}</div>` : "")],
        ["Messages & comments", (a) => (a.webhooksOn ? pill("On", "green") : pill("Off", "red"))],
        ["Last message from Facebook", (a) => (a.lastWebhookAt ? dateTime(a.lastWebhookAt) : `<span class="small muted">none yet</span>`)],
        ["", (a) => `<div class="row">${can("catalogue.edit") ? scanControl(a, scan) : ""}<button class="btn sm danger" data-action="remove" data-platform="Facebook" data-id="${a._id}">Disconnect</button></div>`],
      ], pages, { emptyText: canConnect ? "No Page connected yet. Press Connect Facebook, log in, and tick the Page you sell from." : isPhone() ? "No Page connected yet." : "First add your Meta app above." })}
      ${scan?.lastRun ? lastScan(scan.lastRun) : ""}
    </div>
    ${pages.length ? instagramCard(instagram, scan) : ""}
    <div class="card help-card"><h3>If messages don't arrive</h3><ol class="small" style="padding-left:18px;line-height:1.9">
      <li>Press <b>Check connection</b>. "Messages & comments" must say <b>On</b>, and Status must say <b>Working</b>.</li>
      <li>Send your Page a message from another Facebook account. "Last message from Facebook" should show the time within a few seconds.</li>
      ${app.own ? `<li>Using your own app: in developers.facebook.com check that the <b>Messenger</b> product is added and the app is not restricted.</li>` : ""}
      <li>Still "none yet"? Press <b>Connect Facebook</b> again and tick your Page in the Facebook window.</li></ol></div>

    <h2 class="conn-title">📣 Ad accounts</h2>
    <p class="small muted conn-sub">Choose the ad accounts MarketingFlow may read and use. Nothing is spent without an approval.</p>
    <div class="card" id="adBox"><p class="small muted">Loading…</p></div>

    <h2 class="conn-title">🌐 Your website</h2>
    <p class="small muted conn-sub">Products (with prices, photos, options and stock) come from your website by themselves. Confirmed orders can go to it too.</p>
    <div class="card" id="websiteBox"><p class="small muted">Loading…</p></div>

    <h2 class="conn-title">💬 Chat on your website</h2>
    <p class="small muted conn-sub">A chat button on your website. The AI answers there too, day and night.</p>
    <div class="card" id="webChatBox"><p class="small muted">Loading…</p></div>

`;
  if (running(scan) && !progressTimer) watchProgress(root); // a scan runs (this page, the workflow, or before a reload)
  drawAdAccounts(root.querySelector("#adBox"), { compact: true }).catch((e) => { const b = root.querySelector("#adBox"); if (b) b.innerHTML = `<p class="small muted">${esc(e.message)}</p>`; });
  if (!can("settings.view")) { for (const x of ["#webChatBox", "#websiteBox"]) root.querySelector(x).innerHTML = `<p class="small muted">Your role doesn't include this. Ask the owner.</p>`; return; }
  drawWebChat(root.querySelector("#webChatBox")).catch((e) => { const b = root.querySelector("#webChatBox"); if (b) b.innerHTML = `<p class="small muted">${esc(e.message)}</p>`; });
  drawWebsite(root.querySelector("#websiteBox")).catch((e) => { const b = root.querySelector("#websiteBox"); if (b) b.innerHTML = `<p class="small muted">${esc(e.message)}</p>`; });
}

// Instagram works through the Facebook Page, so this card shows only after a Page is connected
function instagramCard(list, scan) {
  const rows = list.map((a) => `<div class="row between ig-row">
      <div class="row">${a.pictureUrl ? `<img src="${esc(a.pictureUrl)}" alt="" data-onerr="remove" referrerpolicy="no-referrer" style="width:28px;height:28px;border-radius:50%">` : ""}
        <div><b>${esc(a.accountName)}</b><div class="small muted">${a.lastWebhookAt ? `Last message ${dateTime(a.lastWebhookAt)}` : "No message yet"}</div></div></div>
      <div class="row">${a.status === "active" ? pill("Working", "green") : pill("Reconnect needed", "red")}
        ${can("catalogue.edit") ? scanControl(a, scan) : ""}
        <button class="btn sm danger" data-action="remove" data-platform="Instagram" data-id="${a._id}">Disconnect</button></div></div>`).join("");
  return `<div class="card">
    <div class="row between"><h3>Instagram</h3><a class="btn ${list.length ? "light sm" : ""}" href="/api/meta/connect?with=instagram">${list.length ? "Reconnect Instagram" : "Connect Instagram"}</a></div>
    ${rows || `<p class="small muted">The AI can also answer Instagram DMs and comments, and post there.</p>`}
    <details class="mt small" ${list.length ? "" : "open"}><summary>Before you connect (one time)</summary>
      <ol class="small steps-list mt">
        <li>In the Instagram app: <b>Settings → Account type</b> → switch to a <b>Business</b> account, and link it to your Facebook Page.</li>
        <li>In the Instagram app: <b>Settings → Messages → Connected tools</b> → turn on <b>Allow access to messages</b>.</li>
        <li>In developers.facebook.com, open your Meta app and add the <b>Instagram</b> product (Instagram API with Facebook Login).</li>
        <li>Press <b>Connect Instagram</b> and tick your Page and your Instagram account.</li>
      </ol></details>
  </div>`;
}

function appStatus(app) {
  if (app.own) {
    return `<div class="row between">
        <div><b>${esc(app.own.name || "Your app")}</b> <span class="small muted">App ID ${esc(app.own.appId)}</span>
          <div class="mt">${app.own.webhookOk ? pill("Messages switched on", "green") : pill("Messages not switched on", "red")}
          ${app.own.webhookNote ? `<span class="small muted">${esc(app.own.webhookNote)}</span>` : ""}</div></div>
        <div class="row"><button class="btn sm light" data-action="openForm">Change</button><button class="btn sm danger" data-action="removeApp">Remove</button></div></div>`;
  }
  if (app.sharedApp) {
    return `<p class="small muted">You connect with MarketingFlow's app. Until it is approved by Meta, only people invited as Testers can connect.</p>
      ${showForm ? "" : `<button class="btn sm light" data-action="openForm">Use my own Meta app instead</button>`}`;
  }
  return `<p class="small muted">To connect your Page, make your own Meta app once (about 10 minutes) and paste its App ID and App Secret here.</p>`;
}

const copyRow = (label, text) => `<div class="copy-row"><span>${label}</span><code>${esc(text)}</code><button type="button" class="btn sm light" data-action="copy" data-text="${esc(text)}">Copy</button></div>`;

function appForm(app) {
  const c = app.copy;
  return `
    <ol class="small steps-list mt">
      <li>Open <a href="https://developers.facebook.com/apps" target="_blank" rel="noopener">developers.facebook.com/apps</a>, log in with the Facebook account that manages your Page, and press <b>Create app</b>. Choose the <b>Business</b> type.</li>
      <li>In <b>App settings → Basic</b> fill in these, then press <b>Save changes</b>:
        ${copyRow("App domain", c.domain)}${copyRow("Privacy policy URL", c.privacy)}${copyRow("Terms of service URL", c.terms)}${copyRow("User data deletion URL", c.deletion)}</li>
      <li>Add the products <b>Facebook Login for Business</b> (or Facebook Login) and <b>Messenger</b>. In the login product's <b>Settings</b>, add this to <b>Valid OAuth Redirect URIs</b>:
        ${copyRow("Redirect URI", c.redirectUri)}</li>
      <li>At the top of the app page, switch <b>App Mode</b> to <b>Live</b> (otherwise only you can message your Page).</li>
      <li>Back in <b>App settings → Basic</b>, copy the <b>App ID</b> and the <b>App secret</b> (press Show) into the boxes below.</li>
      <li>Press <b>Save app</b>. MarketingFlow checks it and switches on messages by itself. Then press <b>Connect Facebook</b>.</li>
    </ol>
    <div class="f2 mt">
      <div><label>App ID</label><input id="appId" inputmode="numeric" placeholder="e.g. 1234567890123456" value="${esc(app.own?.appId || "")}"></div>
      <div><label>App secret</label><input id="appSecret" type="password" autocomplete="off" placeholder="${app.own ? "type it again to change" : "32 letters and numbers"}"></div>
    </div>
    <details class="mt small"><summary>Advanced: Facebook Login for Business configuration</summary>
      <div class="mt"><label>Configuration ID (only if Facebook asks for one)</label><input id="configId" inputmode="numeric" value="${esc(app.own?.configId || "")}"></div></details>
    <div class="row mt"><button class="btn" data-action="saveApp">Save app</button>${app.own || app.sharedApp ? `<button class="btn light" data-action="closeForm">Cancel</button>` : ""}</div>`;
}

/* ---------- products on the connected Page ---------- */
function scanBanner(scan) {
  return `<div class="card scan-card" id="scanBanner">
    <div class="row between"><div><b>🛍️ Scan your connected Meta app / Page for products and add them to Products?</b>
      <p class="small muted">${esc(scan.reason || "A Page was connected")}. We read your Page${scan.accounts.some((a) => a.platform === "Instagram") ? " and Instagram" : ""} posts${" "}(and your Meta catalogue, if you allowed it). Prices are only copied when they are written; a product without a price is saved as a draft for you to finish. Nothing is added until you choose.</p></div></div>
    <div class="row mt"><button class="btn" data-action="scanAuto">Scan & add automatically</button><button class="btn light" data-action="scanPreview">Preview first</button><button class="btn light" data-action="scanLater">Not now</button></div></div>`;
}

// "Scan for products", or while a scan runs a status badge in its place (updated every 2 seconds, no spinner)
const running = (scan) => !!scanJob || !!(scan?.progress && !scan.progress.done);
const progressText = (p) => !p ? "Starting…" : p.done ? `Done: ${p.found || 0} found${p.created != null ? `, ${p.created} added` : ""}`
  : `${p.stage || "Scanning"}${p.read ? ` · ${p.read} posts read` : ""}${p.found ? ` · ${p.found} products` : ""}${p.picturesTotal ? ` · pictures ${p.pictures || 0}/${p.picturesTotal}` : ""}`;
function scanControl(a, scan) {
  const mine = scanJob ? !scanJob.ids || scanJob.ids.includes(a._id) : scan?.progress && !scan.progress.done && (!scan.progress.accountIds?.length || scan.progress.accountIds.includes(a._id));
  if (mine) return `<span class="pill p-blue scan-status" data-scan-status role="status" aria-live="polite">${esc(progressText(scan?.progress && !scan.progress.done ? scan.progress : null))}</span>`;
  if (scan?.progress?.done && !running(scan)) return `<span class="pill p-green scan-status" role="status">✓ ${esc(progressText(scan.progress))}</span><button class="btn sm light" data-action="scanPreview" data-id="${a._id}" title="Find products in this Page's posts">Scan again</button>`;
  return `<button class="btn sm light" data-action="scanPreview" data-id="${a._id}" title="Find products in this Page's posts" ${running(scan) ? "disabled" : ""}>Scan for products</button>`;
}
// asks the server how far the scan is and writes it into the badge(s)
const stopWatching = () => { clearInterval(progressTimer); progressTimer = null; };
function watchProgress(root) {
  stopWatching();
  const started = Date.now();
  progressTimer = setInterval(async () => {
    if (!document.body.contains(root)) return stopWatching();
    const s = await get("/api/accounts/discovery").catch(() => null);
    if (s?.progress && !s.progress.done) root.querySelectorAll("[data-scan-status]").forEach((b) => (b.textContent = progressText(s.progress)));
    // finished (or a workflow scan that never started within a minute): the page is drawn again with the result
    if (!scanJob && (s?.progress?.done || (!s?.progress && Date.now() - started > 60e3))) { stopWatching(); draw(root); }
  }, 2000);
}
// The preview runs in the background of the page: the button gives way to the badge at once, the list opens when ready
function startPreview(root, accountIds) {
  if (scanJob) { toast("A scan is already running"); return; }
  scanJob = { ids: accountIds, at: Date.now() };
  const job = post("/api/accounts/discovery/preview", accountIds ? { accountIds } : {});
  draw(root);
  job.then((r) => { scanJob = null; stopWatching(); if (document.body.contains(root)) { draw(root); showPreview(root, r); } })
    .catch((e) => { scanJob = null; stopWatching(); toast(e.message, true); if (document.body.contains(root)) draw(root); });
}

function lastScan(r) {
  const when = r.at ? dateTime(r.at) : "";
  return `<p class="small muted mt">Last product scan ${esc(when)}: ${r.found || 0} found, ${r.created || 0} added${r.drafts ? ` (${r.drafts} as drafts: price to check)` : ""}, ${r.skipped || 0} already in Products${r.linked ? ` (${r.linked} linked to the new posts)` : ""}.${r.ms ? ` Took ${Math.max(1, Math.round(r.ms / 1000))} s.` : ""}${(r.sources || []).filter((x) => x.error).map((x) => ` ${esc(x.name)}: ${esc(x.error)}`).join("")}</p>`;
}

// After "Scan & add automatically" the workflow does the work; the page asks until the result is there (max 5 minutes)
function waitForScan(root) {
  clearInterval(waitTimer);
  const started = Date.now();
  waitTimer = setInterval(async () => {
    if (!document.body.contains(root) || Date.now() - started > 300000) return clearInterval(waitTimer);
    const s = await get("/api/accounts/discovery").catch(() => null);
    if (s?.lastRun && new Date(s.lastRun.at).getTime() >= started - 5000) {
      clearInterval(waitTimer);
      toast(`${s.lastRun.created} products added${s.lastRun.drafts ? `, ${s.lastRun.drafts} as drafts (price to check)` : ""}, ${s.lastRun.skipped} already there`);
      draw(root);
    }
  }, 4000);
}

function showPreview(root, r) {
  const rows = r.rows || [];
  // a product already in Products comes only for its photo: "Attach photo to existing product", ticked by default
  const photoOnly = (x) => x.duplicate && x.attachPhoto && x.images?.[0];
  const line = (x) => `<tr class="${x.duplicate && !photoOnly(x) ? "muted" : ""}">
      <td><input type="checkbox" class="scan-pick" data-key="${esc(x.key)}" ${x.duplicate && !photoOnly(x) ? "disabled" : "checked"} aria-label="${photoOnly(x) ? `Attach photo to ${esc(x.matchName || x.name)}` : `Add ${esc(x.name)}`}"></td>
      <td>${x.images?.[0] ? `<img src="${esc(x.images[0])}" alt="" style="width:40px;height:40px;object-fit:cover;border-radius:6px">` : ""}</td>
      <td><b>${esc(x.name)}</b>${x.sku ? `<div class="small muted">${esc(x.sku)}</div>` : ""}</td>
      <td>${x.price != null ? `${taka(x.price)}${x.needsCheck ? `<div>${pill("Read from the picture: check it (saved as draft)", "yellow")}</div>` : ""}` : pill("No price written: saved as draft", "yellow")}</td>
      <td>${esc(x.mainCategory || "Not sorted")}${x.subCategory ? `<div class="small muted">${esc(x.subCategory)}</div>` : ""}</td>
      <td class="small">${x.metaSource?.permalink ? `<a href="${esc(x.metaSource.permalink)}" target="_blank" rel="noopener">${esc(x.from)}</a>` : esc(x.from)}${x.engagement ? `<div class="muted">${x.engagement.reactions || 0} reactions · ${x.engagement.comments || 0} comments${x.engagement.views ? ` · ${x.engagement.views} views` : ""}</div>` : ""}${x.metaSource?.postIds?.length > 1 ? `<div class="muted">in ${x.metaSource.postIds.length} posts / photos</div>` : ""}</td>
      <td>${x.duplicate ? `${pill("Already in Products", "grey")}${x.matchName && x.matchName !== x.name ? `<div class="small muted">as “${esc(x.matchName)}”</div>` : ""}${photoOnly(x) ? `<div class="small">${pill(t("Attach photo to existing product"), "green")}</div><div class="small muted">${t("It has no photo yet: this one is put on it. A product's own photo is never replaced.")}</div>` : ""}` : ""}</td></tr>`;
  const sources = (r.sources || []).map((x) => `${esc(x.name)}: ${x.error ? `<span class="bad-text">${esc(x.error)}</span>` : `${x.read != null ? `${x.read} posts, photos and videos read, ` : ""}${x.found} with a product in the words`}${(x.notes || []).filter((n) => n !== x.error).map((n) => `<br><span class="bad-text">${esc(n)}</span>`).join("")}`).join("<br>");
  const remembered = r.summary?.picturesRemembered ? `, ${r.summary.picturesRemembered} remembered from the last scan` : "";
  const fromPictures = r.summary?.fromPictures ? `<br>${r.summary.fromPictures} more found by reading the pictures (${r.summary.picturesRead} pictures read${remembered}).` : r.summary?.picturesRead || remembered ? `<br>${r.summary.picturesRead || 0} pictures read${remembered}.` : "";
  openModal({
    title: `Products found on your Meta assets: ${r.summary?.new || 0} new`,
    wide: true,
    body: `<p class="small muted">${sources || "No connected Page"}${fromPictures}${r.warnings?.length ? `<br>${r.warnings.map(esc).join("<br>")}` : ""}</p>
      ${rows.length ? `<div class="table"><table><thead><tr><th></th><th></th><th>Product</th><th>Price</th><th>Main category</th><th>Found in</th><th></th></tr></thead><tbody>${rows.map(line).join("")}</tbody></table></div>
      <p class="small muted mt">Ticked products are added. Products already in Products are never changed. Stock starts at 0: set it in Products. Products without a written price, or with a price read from a picture, are saved as drafts: check the price in Products to put them on sale.</p>` : `<p>No product was found in the posts, photos or videos. A product needs its name in the words or printed in the picture, e.g. "Cotton Panjabi – ৳1,450" or "Product Code: IH 60 · PRICE 10,000 TK".</p>`}`,
    buttons: rows.some((x) => !x.duplicate || photoOnly(x)) ? [["add", "Add ticked products"]] : [],
    onSubmit: async () => {
      const keys = new Set([...document.querySelectorAll("#modal .scan-pick:checked")].map((b) => b.dataset.key));
      const picked = rows.filter((x) => keys.has(x.key) && (!x.duplicate || photoOnly(x)));
      if (!picked.length) { toast("Tick at least one product", true); return true; }
      const out = await post("/api/accounts/discovery/add", { rows: picked });
      toast(`${out.created} products added${out.drafts ? `, ${out.drafts} as drafts (price to check)` : ""}${out.photos ? `, ${out.photos} photos put on products that had none` : ""}${out.popular ? `, ${out.popular} most popular` : ""}`);
      draw(root);
    },
  });
}
