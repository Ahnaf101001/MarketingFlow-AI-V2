// The post editor pop-up, used by Posts and the Calendar.
// A post can carry an offer: when the post goes live, the offer goes on all products or the chosen ones,
// so the AI quotes the sale price and orders use it (see services/publisher.js → startPostOffer).
import { get, post, put, del, uploadFiles } from "./api.js";

// Photos from the device are not kept by MarketingFlow: they are uploaded when you press Publish now / Schedule, sent to
// Facebook / Instagram (Instagram: at the time of the post) and then deleted (services/tempMedia.js). Files of the Creative
// Library stay there; only approved ones can be attached.
import { esc, onAction, openModal, toast, toLocalInput, confirmBox, options, dateTime } from "./ui.js";
import { fromInput, zoneLabel, ymdIn } from "./tz.js";
import { session } from "./app.js";
import { t } from "./i18n.js";

const LOCKED = ["Publishing", "Published", "Partly published"];

// openPostEditor(existingPost | { text, hashtags } | null, { date, onDone })
export async function openPostEditor(item, { date = null, preset = {}, onDone = () => {} } = {}) {
  const can = (p) => (session.me?.perms || []).some((g) => g === "*" || g === p || g === `${p.split(".")[0]}.*`);
  const [accounts, products, meta] = await Promise.all([get("/api/accounts"), get("/api/products").catch(() => []), get("/api/content/filters")]);
  const saved = item?._id ? await get(`/api/content/${item._id}`) : null;
  const p = saved || { text: item?.text || "", hashtags: item?.hashtags || [], mediaIds: [], assetIds: [], targets: [], status: "Draft", ...preset };
  let assets = [...(p.assetIds || [])];
  const locked = LOCKED.includes(p.status);
  let files = []; // File objects chosen on this device, in order
  const onFacebook = (p.targets || []).some((t) => t.status === "on_facebook");
  const chosenAccounts = new Set((p.targets || []).map((t) => t.accountId));
  const when = p.scheduledAt || date;
  const o = p.offer || null;
  const chosenProducts = new Set(o?.productIds || []);

  const own = () => assets.map((id) => `<div class="thumb on"><img src="/api/creative/assets/${esc(id)}/file" alt=""><button type="button" class="thumb-x" data-action="unlink" data-id="${esc(id)}" title="${esc(t("Remove"))}">×</button></div>`).join("");
  const thumbs = () => files.map((f, i) => {
    const url = f._url || (f._url = URL.createObjectURL(f));
    return `<div class="thumb on"><span class="n">${i + 1}</span>${f.type.startsWith("video") ? `<video src="${url}" muted></video>` : `<img src="${url}" alt="">`}
      <button type="button" class="thumb-x" data-action="unpick" data-i="${i}" title="Remove">×</button></div>`;
  }).join("");

  const body = openModal({
    title: saved ? `Post · ${p.status}` : "New post", wide: true,
    buttons: locked && p.status !== "Partly published" ? [] : onFacebook ? [["unschedule", t("Unschedule"), "light"], ["delete", t("Delete"), "danger"]]
      : [...(saved && can("content.publish") ? [["manual", t("Published by hand"), "light"]] : []), ...(locked ? [] : [["draft", t("Save draft"), "light"], ["schedule", t("Schedule")], ["now", t("Publish now"), "dark"], ...(saved ? [["delete", t("Delete"), "danger"]] : [])])],
    body: `
      ${p.lastError ? `<div class="note">${esc(p.lastError)}</div>` : ""}
      ${(p.targets || []).some((t) => t.permalink) ? `<div class="good">${p.targets.filter((t) => t.permalink).map((t) => `<a target="_blank" href="${esc(t.permalink)}">View on ${esc(t.accountName)}</a>`).join(" · ")}</div>` : ""}
      <div class="grid2 mt">
        <div class="stack">
          <div><label>Caption</label><textarea name="text" rows="8" ${locked ? "disabled" : ""}>${esc(p.text)}</textarea></div>
          <div><label>Hashtags</label><input name="hashtags" value="${esc((p.hashtags || []).join(" "))}" placeholder="#eid #panjabi" ${locked ? "disabled" : ""}></div>
          <div class="grid2">${pickOne("campaignId", "Campaign", meta.campaigns, p, locked)}${pickOne("pillarId", "Pillar", meta.pillars, p, locked)}${pickOne("brandId", "Brand", meta.brands, p, locked)}<div><label>${t("Occasion")}</label><input name="occasion" list="occasions" value="${esc(p.occasion || "")}" placeholder="Eid, launch, 11.11…" ${locked ? "disabled" : ""}><datalist id="occasions">${meta.occasions.map((x) => `<option value="${esc(x)}">`).join("")}</datalist></div></div>
          ${offerBox(o, products, chosenProducts, locked)}
        </div>
        <div class="stack">
          <div><label>Post to</label>${accounts.map((a) => `<label class="check"><input type="checkbox" name="account[]" value="${a._id}" ${chosenAccounts.has(a._id) ? "checked" : ""} ${locked ? "disabled" : ""}> ${esc(a.accountName)} <span class="small muted">${a.platform === "Instagram" ? "Instagram" : "Facebook"}</span></label>`).join("") || `<p class="note small">No Page connected. Go to Facebook & Instagram first.</p>`}</div>
          <div><label>${t("Date & time (for Schedule)")} <span class="small muted">${esc(zoneLabel())}</span></label><input type="datetime-local" name="when" value="${toLocalInput(when)}"></div>
          ${mediaBox(p, locked || onFacebook, can("media.view"))}
          ${versionsBox(p, locked)}
        </div>
      </div>`,
    onSubmit: async (f, button) => {
      if (button === "delete") {
        if (!(await confirmBox("Delete this post?", "Delete"))) return true;
        await del(`/api/content/${p._id}`);
        toast("Post deleted");
        return onDone();
      }
      if (button === "unschedule") {
        if (!(await confirmBox("Unschedule? Facebook removes the scheduled post. Its photos are not kept, so add them again before scheduling.", "Unschedule"))) return true;
        await post(`/api/content/${p._id}/unschedule`);
        toast("Back to draft. Add the photos again.");
        return onDone();
      }
      if (button === "manual") {
        openModal({ title: t("Published by hand"), body: `<p class="small muted">${t("For formats the API doesn't offer (e.g. stories). Publish it in the app first, then paste its link here.")}</p><label>${t("Link to the post")}</label><input name="permalink" type="url" placeholder="https://…">`, buttons: [["ok", t("Mark as published")]], onSubmit: async (x) => { await post(`/api/content/${p._id}/manual`, { permalink: x.permalink }); toast(t("Marked as published")); onDone(); } });
        return true;
      }
      if (button === "schedule" && !f.when) { toast("Choose a date and time", true); return true; }
      // Photos go up only now, and only for Publish now / Schedule (drafts keep the text only)
      let mediaIds = [], savedPost = null;
      if (files.length && button !== "draft") {
        const up = await uploadFiles(files), insta = accounts.some((a) => a.platform === "Instagram" && (f.account || []).includes(a._id));
        // a photo Instagram refuses can be fitted here (white border or cut), instead of failing later
        for (const m of up) if (insta && m.kind === "image" && m.problems?.Instagram?.length) {
          if (await confirmBox(`${m.problems.Instagram[0]}\n${t("Fit it for Instagram now?")}`, t("Fit for Instagram"), false)) await post(`/api/media/${m._id}/fit`, { shape: m.width >= m.height * 1.3 ? "landscape" : m.width > m.height * 0.95 ? "square" : "portrait", mode: "contain" });
        }
        mediaIds = up.map((m) => m._id);
      }
      try {
        const data = { text: f.text, hashtags: f.hashtags, assetIds: assets, campaignId: f.campaignId || null, pillarId: f.pillarId || null, brandId: f.brandId || null, occasion: f.occasion || "", ...(mediaIds.length || !saved ? { mediaIds } : {}), accountIds: f.account || [], offer: offerFromForm(f) };
        savedPost = saved ? await put(`/api/content/${p._id}`, data) : await post("/api/content", data);
        if (button === "schedule") {
          const r = await post(`/api/content/${savedPost._id}/schedule`, { scheduledAt: fromInput(f.when).toISOString() });
          toast([t("Post scheduled"), ...(r.warnings || [])].join(" · "));
        } else if (button === "now") {
          const r = await post(`/api/content/${savedPost._id}/publish`);
          const offerOn = r.offer?.appliedAt ? " · offer started 🏷️" : "";
          toast(r.status === "Published" ? `Published! 🎉${offerOn}` : `Status: ${r.status}${r.lastError ? " · " + r.lastError : ""}`, r.status === "Failed");
        } else toast(files.length ? "Draft saved (text only: photos are added when you publish)" : "Draft saved");
      } catch (e) {
        if (e.code === "NEEDS_APPROVAL" && savedPost) { // the post waits for a person; its photos are kept until then
          await post(`/api/content/${savedPost._id}/submit`);
          toast("Sent for approval. Publish or schedule it after that.");
          return onDone();
        }
        if (mediaIds.length) post("/api/media/discard", { ids: mediaIds }).catch(() => {}); // don't keep photos of a post that didn't go out
        throw e;
      }
      onDone();
    },
  });

  // "All products" / "Choose products": show the product list only when choosing
  const scope = body.querySelector("[name=offerScope]");
  const showList = () => { const list = body.querySelector("#offerProducts"); if (list && scope) list.hidden = scope.value !== "some"; };
  scope?.addEventListener("change", showList);
  showList();

  onAction(body, {
    unlink: (el) => { assets = assets.filter((x) => x !== el.dataset.id); body.querySelector("#own").innerHTML = own(); },
    library: async () => { const list = body.querySelector("#libraryPick"); list.hidden = !list.hidden; if (!list.hidden) await drawLibrary(); },
    attach: (el) => { const id = el.dataset.id; assets = assets.includes(id) ? assets.filter((x) => x !== id) : [...assets, id].slice(0, 10); body.querySelector("#own").innerHTML = own(); el.classList.toggle("on", assets.includes(id)); },
    restore: async (el) => {
      if (!(await confirmBox(t("Put this version back? The text of now is kept as a version."), t("Restore"), false))) return;
      await post(`/api/content/${p._id}/restore/${el.dataset.n}`);
      toast(t("Restored"));
      onDone();
      await openPostEditor({ _id: p._id }, { date, onDone });
    },
    unpick: (el) => { files.splice(Number(el.dataset.i), 1); body.querySelector("#thumbs").innerHTML = thumbs(); },
  });
  if (body.querySelector("#own")) body.querySelector("#own").innerHTML = own();
  // approved files of the Creative Library
  async function drawLibrary(q = "") {
    const list = body.querySelector("#libraryPick");
    const rows = (await get(`/api/creative/assets?approval=approved${q ? `&q=${encodeURIComponent(q)}` : ""}`)).filter((a) => !a.problems.length);
    list.innerHTML = `<input type="search" id="libQ" placeholder="${esc(t("Search name or tag"))}" value="${esc(q)}"><div class="thumbs mt">${rows.slice(0, 40).map((a) => `<button type="button" class="thumb ${assets.includes(a._id) ? "on" : ""}" data-action="attach" data-id="${a._id}" title="${esc(a.name)}">${a.kind === "image" ? `<img src="/api/creative/assets/${a._id}/file" alt="${esc(a.name)}" loading="lazy">` : `<video src="/api/creative/assets/${a._id}/file" muted preload="metadata"></video>`}</button>`).join("") || `<p class="small muted">${t("No approved files found")}</p>`}</div>`;
    let timer;
    const box = list.querySelector("#libQ");
    box.addEventListener("input", () => { clearTimeout(timer); timer = setTimeout(async () => { await drawLibrary(box.value); const b = list.querySelector("#libQ"); b.focus(); b.setSelectionRange(b.value.length, b.value.length); }, 350); });
    box.addEventListener("keydown", (e) => { if (e.key === "Enter") e.preventDefault(); });
  }
  body.querySelector("#choose")?.addEventListener("change", (e) => {
    const chosen = [...e.target.files].filter((f) => /^(image|video)\//.test(f.type));
    if (chosen.some((f) => f.size > 200 * 1024 * 1024)) toast("A file is bigger than 200 MB", true);
    files = [...files, ...chosen.filter((f) => f.size <= 200 * 1024 * 1024)].slice(0, 10);
    e.target.value = "";
    body.querySelector("#thumbs").innerHTML = thumbs();
  });
}

const pickOne = (name, label, list, p, locked) => `<div><label>${t(label)}</label><select name="${name}" ${locked ? "disabled" : ""}>${options([["", "–"], ...list.map((x) => [x._id, x.name])], p[name] || "")}</select></div>`;

// Every saved change of the text, newest first
function versionsBox(p, locked) {
  const list = (p.versions || []).map((v, n) => ({ ...v, n })).reverse();
  if (!list.length) return "";
  return `<details class="box"><summary>${t("Earlier versions")} (${list.length})</summary>${list.map((v) => `<div class="line"><div><b>${esc(dateTime(v.at))}</b> <span class="small muted">${esc(v.by || "")}</span><p class="small pre">${esc((v.text || "").slice(0, 220))}</p></div>${locked ? "" : `<button type="button" class="btn sm light" data-action="restore" data-n="${v.n}">${t("Restore")}</button>`}</div>`).join("")}</details>`;
}

// Photos: chosen from this device, or approved files of the library. Nothing is stored before Publish now / Schedule.
function mediaBox(p, readOnly, library) {
  if (readOnly) {
    const n = p.mediaCount || p.mediaIds?.length || 0;
    return n ? `<div><label>Photos / video</label><p class="small muted">${n} file(s) sent with this post.${(p.targets || []).some((t) => t.status === "on_facebook") ? " Facebook is keeping the post for its time." : ""}</p></div>` : "";
  }
  return `<div><div class="row between"><label style="margin:0">Photos / video</label>
      <label class="btn sm light" style="margin:0">+ Choose from device<input type="file" id="choose" accept="image/*,video/*" multiple hidden></label>${library ? `<button type="button" class="btn sm light" data-action="library">+ ${t("From the library")}</button>` : ""}</div>
    <div class="thumbs mt" id="own"></div><div class="thumbs mt" id="thumbs"></div><div id="libraryPick" class="box mt" hidden></div>
    <p class="small muted mt">One video, or up to 10 photos. Photos from the device are deleted after they were sent.
      Facebook with photos: schedule 10 minutes to 30 days ahead. Instagram: JPG between 4:5 and 1.91:1, or an MP4 of 3 seconds to 15 minutes; the files wait here until the time of the post.</p></div>`;
}

/* ---------- offer with this post ---------- */
const offerLabel = (o) => (o.kind === "amount" ? `৳${o.value} off` : `${o.value}% off`);
const bdDate = (d) => (d ? ymdIn(d) : "");

function offerBox(o, products, chosen, locked) {
  const live = products.filter((x) => !x.archived);
  if (locked) {
    if (!o?.value) return "";
    return `<div class="box"><h4>🏷️ Offer with this post</h4><p>${offerLabel(o)} on ${o.all ? "all products" : `${o.productIds.length} product(s)`}${o.until ? ` until ${bdDate(o.until)}` : ""}</p>
      <p class="small muted">${o.appliedAt ? "Started when the post went live." : "Starts when the post goes live."}</p></div>`;
  }
  return `<details class="box offer-box" ${o?.value ? "open" : ""}>
    <summary>🏷️ Offer with this post <span class="small muted">(optional)</span></summary>
    <p class="small muted mt">When the post goes live, this discount goes on the products. The AI quotes the sale price and orders are charged at it.</p>
    <div class="offer-row mt">
      <div><label>Discount</label><select name="offerKind">${options([["percent", "% off"], ["amount", "৳ off"]], o?.kind || "percent")}</select></div>
      <div><label>How much</label><input type="number" name="offerValue" min="0" placeholder="e.g. 10" value="${o?.value || ""}"></div>
      <div><label>Until <span class="small muted">(optional)</span></label><input type="date" name="offerUntil" value="${bdDate(o?.until)}"></div>
    </div>
    <div class="mt"><label>On</label><select name="offerScope">${options([["all", "All products"], ["some", "Choose products"]], o && !o.all ? "some" : "all")}</select></div>
    <div id="offerProducts" class="offer-products mt">
      ${live.map((x) => `<label class="check"><input type="checkbox" name="offerProduct[]" value="${x._id}" ${chosen.has(x._id) ? "checked" : ""}> ${esc(x.name)}</label>`).join("") || `<p class="small muted">No products yet.</p>`}
    </div>
  </details>`;
}

function offerFromForm(f) {
  const value = Number(f.offerValue) || 0;
  if (!value) return null;
  const all = f.offerScope !== "some";
  return { kind: f.offerKind, value, until: f.offerUntil || null, all, productIds: all ? [] : [].concat(f.offerProduct || []) };
}
