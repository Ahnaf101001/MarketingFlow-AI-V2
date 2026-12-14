// FB Comments: what the comment engine did, and the comments that need you.
import { get, post } from "../api.js";
import { esc, dateTime, onAction, openModal, toast, pill, confirmBox, chips, moreMenu } from "../ui.js";
import { updateCounts } from "../app.js";

const TABS = [["needs_you", "Needs you"], ["waiting", "Replying soon"], ["replied", "Replied"], ["all", "All"]];
const CATEGORY = { price: ["Price", "blue"], stock: ["In stock?", "blue"], size: ["Size/colour", "blue"], delivery: ["Delivery", "purple"], order: ["Wants to order", "green"], complaint: ["Complaint", "red"], praise: ["Praise", "green"], spam: ["Spam", "grey"], other: ["Other", "grey"] };
const STATUS = { new: "New", waiting: "Reply scheduled", approval: "Waiting for your OK", replied: "Replied", needs_human: "Needs you", spam: "Spam", ignored: "Skipped", failed: "Failed" };
let tab = "needs_you";
let rows = [], kind = "";

export async function render(root) {
  onAction(root, {
    tab: (el) => { tab = el.dataset.value; return draw(root); },
    reply: (el) => {
      const c = rows.find((x) => x._id === el.dataset.id);
      openModal({
        title: `Reply to ${c.fromName}`, buttons: [["send", "Post reply"]],
        body: `<p class="small muted">“${esc(c.message)}”</p><label class="mt">Public reply</label><textarea name="text" rows="3" required>${esc(c.reply)}</textarea>`,
        onSubmit: async (d) => { await post(`/api/comments/${c._id}/reply`, d); toast("Reply posted"); draw(root); updateCounts(); },
      });
    },
    dm: async (el) => { await post(`/api/comments/${el.dataset.id}/dm`); toast("Message sent. The chat is in the inbox."); draw(root); },
    skip: async (el) => { await post(`/api/comments/${el.dataset.id}/skip`); draw(root); updateCounts(); },
    hide: async (el) => { if (!(await confirmBox("Hide this comment on Facebook?", "Hide"))) return; await post(`/api/comments/${el.dataset.id}/hide`); draw(root); updateCounts(); },
    remove: async (el) => { if (!(await confirmBox("Delete this comment for everybody? This can't be undone.", "Delete"))) return; await post(`/api/comments/${el.dataset.id}/delete`); toast("Deleted"); draw(root); updateCounts(); },
    report: (el) => openModal({ title: "Report", buttons: [["ok", "Report", "danger"]], body: `<p class="small muted">It is hidden on Facebook and kept in the spam list with your reason. On Instagram, also report it in the app.</p><label class="mt">Why</label><select name="reason"><option>Spam</option><option>Hate or harassment</option><option>False information</option><option>Scam or fraud</option><option>Something else</option></select>`, onSubmit: async (d) => { await post(`/api/comments/${el.dataset.id}/report`, d); toast("Reported"); draw(root); updateCounts(); } }),
    kind: (el) => { kind = el.dataset.value; return draw(root); },
    sync: async (el) => {
      el.disabled = true; el.textContent = "Syncing…";
      try {
        const r = await post("/api/comments/sync", {});
        toast(r.pages ? `Checked ${r.posts} posts: ${r.added} new comment${r.added === 1 ? "" : "s"}, ${r.answered} answered by the AI${r.errors.length ? ` · ${r.errors[0]}` : ""}` : "No Facebook Page is connected");
        if (r.added) tab = "all";
      } finally { await draw(root); updateCounts(); }
    },
    simulate: () => openModal({
      title: "Test a comment", buttons: [["go", "Run"]],
      body: `<p class="small muted">Runs the comment engine without Facebook. Try "dam koto?", "L size ache?", "fake page".</p><div class="f2 mt"><div><label>Name</label><input name="name" value="Test customer"></div><div><label>Comment</label><input name="message" required></div></div>`,
      onSubmit: async (d) => { const c = await post("/api/comments/simulate", d); toast(`Seen as "${CATEGORY[c.category][0]}" → ${STATUS[c.status]}`); tab = "all"; draw(root); },
    }),
  });
  await draw(root);
}

async function draw(root) {
  const data = await get(`/api/comments?tab=${tab}${kind ? `&kind=${kind}` : ""}`);
  rows = data.rows;
  root.innerHTML = `
    <div class="page-head"><div><h1>Comments</h1><p>The AI answers buying questions with your real prices. Complaints wait for you here.</p></div>
      <div class="row"><button class="btn light" data-action="sync">🔄 Sync recent comments</button><button class="btn light" data-action="simulate">✨ Test a comment</button></div></div>
    <div class="mb">${chips(TABS.map(([k, l]) => [k, l, k === "needs_you" && data.needsYou ? data.needsYou : null]), tab, "tab")} ${chips([["", "Comments and mentions"], ["comment", "Comments"], ["mention", "Mentions"]], kind, "kind")}</div>
    <div class="stack">${rows.map(card).join("") || `<div class="card"><div class="empty"><b>${tab === "needs_you" ? "Nothing needs you" : "Nothing here"}</b>${tab === "needs_you" && data.replied ? `The AI answered ${data.replied} comment${data.replied === 1 ? "" : "s"} by itself. <a href="#" data-action="tab" data-value="replied">See them in Replied</a>.` : "New comments on your Page posts show up within seconds."}</div></div>`}</div>`;
}

// The posted reply on Facebook: the post, opened at the comment and its reply
function replyLink(c) {
  if (c.platform !== "Facebook" || !c.replyId || !c.postId || String(c.commentId).startsWith("sim_")) return "";
  const [page, post] = String(c.postId).split("_"), comment = String(c.commentId).split("_").pop(), reply = String(c.replyId).split("_").pop();
  if (!page || !post) return "";
  return ` <a href="https://www.facebook.com/${encodeURIComponent(page)}/posts/${encodeURIComponent(post)}?comment_id=${encodeURIComponent(comment)}&reply_comment_id=${encodeURIComponent(reply)}" target="_blank" rel="noopener">View on Facebook ↗</a>`;
}

function card(c) {
  const [label, color] = CATEGORY[c.category] || CATEGORY.other;
  const open = !["replied", "spam", "ignored"].includes(c.status);
  return `<div class="card">
    <div class="row between"><div><b>${esc(c.fromName)}</b> <span class="small muted">${c.platform === "Instagram" ? "Instagram · " : ""}${dateTime(c.createdAt)}${c.commentId.startsWith("sim_") ? " · test" : ""}</span>${c.kind === "mention" ? ` ${pill("Mention", "purple")}` : ""}${c.permalink ? ` <a class="small" target="_blank" rel="noopener" href="${esc(c.permalink)}">Open</a>` : ""}</div>
      <div class="row">${pill(label, color)} ${pill(STATUS[c.status] || c.status, c.status === "needs_human" || c.status === "failed" ? "red" : c.status === "replied" ? "green" : "grey")}</div></div>
    ${c.postText || c.productName ? `<p class="small muted mt">On the post${c.postText ? ` “${esc(c.postText.slice(0, 120))}${c.postText.length > 120 ? "…" : ""}”` : ""}${c.productName ? ` · product: <b>${esc(c.productName)}</b>` : ""}</p>` : ""}
    <p class="mt">“${esc(c.message)}”</p>
    ${c.note ? `<p class="small muted">${esc(c.note)}</p>` : ""}
    ${c.reply ? `<div class="box mt small">↳ ${c.status === "replied" ? "Replied under the comment" : c.status === "waiting" ? `Will reply under the comment at ${dateTime(c.replySendAt)}` : "Suggested reply"}: ${esc(c.reply)}${replyLink(c)}</div>` : ""}
    ${c.dmSent ? `<p class="small mt">✉️ Private message sent. The chat continues in the inbox.</p>` : ""}
    ${c.error ? `<p class="small mt" style="color:var(--red)">${esc(c.error)}</p>` : ""}
    <div class="row mt">
      ${open ? `<button class="btn sm" data-action="reply" data-id="${c._id}">${c.reply ? "Check & send reply" : "Write reply"}</button>` : ""}
      ${open ? `<button class="btn sm light" data-action="skip" data-id="${c._id}">Don't reply</button>` : ""}
      ${c.status !== "spam" ? moreMenu(`${!c.dmSent && c.kind !== "mention" ? `<button type="button" class="menu-item" data-action="dm" data-id="${c._id}">Send a private message</button>` : ""}${c.kind === "mention" ? "" : `<button type="button" class="menu-item" data-action="hide" data-id="${c._id}">Hide on ${esc(c.platform)}</button><button type="button" class="menu-item danger" data-action="remove" data-id="${c._id}">Delete comment</button>`}<button type="button" class="menu-item" data-action="report" data-id="${c._id}">Report</button>`) : ""}
    </div></div>`;
}
