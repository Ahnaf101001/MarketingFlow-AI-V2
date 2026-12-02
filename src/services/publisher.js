// Publishes content to Facebook Pages and Instagram accounts.
// The background job (jobs.js) calls publishDuePosts() every 30 seconds.
//
// Facebook: text only, 1 image, several images (album), 1 video.
// Instagram: 1 image, several images (carousel, up to 10), 1 video (Reel). A photo or video is required,
// and Instagram downloads it from our server, so the server must be public (https).
// Each Page is tried up to 3 times.
const fs = require("fs");
const path = require("path");
const { ContentItem, MediaAsset, SocialAccount, Product } = require("../models");
const { graph, refuseDemo, GRAPH, GRAPH_VIDEO } = require("../lib/graph");
const { decrypt } = require("../lib/crypto");
const { fail } = require("../lib/errors");
const { notify } = require("../lib/notify");
const { PUBLIC_BASE_URL } = require("../config");
const { CreativeAsset, PublishingAttempt } = require("../models");
const creative = require("./creative");
const mediaRules = require("./mediaRules");
const storage = require("../platform/storage");
const { withLock } = require("../platform/queue");
const { runTenant } = require("../lib/tenant");
const { emit } = require("../platform/events");
const { releasePostMedia, sweepOldMedia } = require("./tempMedia");

const MAX_TRIES = 3;
const UPLOAD_DIR = path.join(__dirname, "..", "..", "uploads");
const isPublicServer = () => /^https:\/\//.test(PUBLIC_BASE_URL) && !/localhost|127\.0\.0\.1/.test(PUBLIC_BASE_URL);
const publicUrl = (media) => (/^https?:\/\//.test(media.url) ? media.url : isPublicServer() ? PUBLIC_BASE_URL + media.url : null);

function captionFor(item) {
  const text = item.text;
  const tags = (item.hashtags || []).filter((h) => !text.includes(h));
  return [text, tags.join(" ")].filter(Boolean).join("\n\n").trim();
}

async function mediaOf(item) {
  const rows = await MediaAsset.find({ _id: { $in: item.mediaIds }, organizationId: item.organizationId }).lean();
  const library = await CreativeAsset.find({ _id: { $in: item.assetIds || [] }, organizationId: item.organizationId }).lean();
  return [...item.mediaIds.map((id) => rows.find((m) => m._id === id)).filter(Boolean), ...library.map((a) => ({ _id: a._id, name: a.name, kind: a.kind, mimeType: a.mimeType, size: a.size, width: a.width, height: a.height, durationSec: a.durationSec, url: `/assets/${a._id}`, storageKey: a.file, problems: creative.publishProblems(a) }))];
}

// Problems that would make Meta reject the post. Shown before scheduling and stored on failure.
function checkPost(item, platform, media) {
  const problems = [];
  const text = captionFor(item);
  const videos = media.filter((m) => m.kind === "video");
  for (const m of media) if (m.problems?.length) problems.push(`"${m.name}" ${m.problems.join(", ")}`);
  if (item.format === "story") problems.push("Stories can't be published through the API for this account: use manual publishing");
  if (text.length > 63206) problems.push("The text is too long");
  if (videos.length && media.length > 1) problems.push("Use either one video or images, not both");
  if (!text && !media.length) problems.push("Write a caption or add a photo");
  problems.push(...mediaRules.problems(platform, media));
  if (platform === "Instagram") {
    if (!media.length) problems.push("Instagram needs a photo or video");
    if (text.length > 2200) problems.push("Instagram caption is too long (max 2200 letters)");
    if (media.length && !media.every(publicUrl)) problems.push("Instagram can only post from the live website (https)");
  }
  return problems;
}

async function checkItem(item) {
  const media = await mediaOf(item);
  const problems = [];
  for (const t of item.targets) problems.push(...checkPost(item, t.platform, media).map((p) => `${t.accountName}: ${p}`));
  if (!item.targets.length) problems.push("Choose a Page or Instagram account to post to");
  return problems;
}

// Facebook upload: by public URL when the server is public, otherwise by sending the file
async function uploadToFacebook(endpoint, token, media, fields, isVideo) {
  refuseDemo(token);
  const base = isVideo ? GRAPH_VIDEO : GRAPH;
  const url = publicUrl(media);
  if (url) return graph(endpoint, { token, method: "POST", base, body: { ...fields, [isVideo ? "file_url" : "url"]: url } });
  const file = path.join(UPLOAD_DIR, media.file || "");
  const stored = media.storageKey ? await storage.get(media.storageKey) : null;
  if (!stored && (!media.file || !fs.existsSync(file))) throw fail(400, `File missing: ${media.name}`);
  const form = new FormData();
  for (const [k, v] of Object.entries(fields)) form.append(k, String(v));
  form.append("source", new Blob([stored || fs.readFileSync(file)], { type: media.mimeType }), media.file || `${media._id}.${media.mimeType.split("/")[1]}`);
  await require("../lib/outbound").take("meta");
  const res = await fetch(`${base}${endpoint}?access_token=${encodeURIComponent(token)}`, { method: "POST", body: form });
  const json = await res.json().catch(() => ({}));
  if (!res.ok || json.error) throw fail(502, json.error?.message || `Upload failed (${res.status})`);
  return json;
}

// scheduleAt (Date) = Facebook keeps the post and publishes it itself at that time ("scheduled post")
async function publishToFacebook(item, account, media, scheduleAt = null) {
  const token = decrypt(account.accessToken), page = account.accountId, text = captionFor(item);
  const later = scheduleAt ? { published: false, scheduled_publish_time: Math.floor(scheduleAt.getTime() / 1000) } : {};
  const video = media.find((m) => m.kind === "video");
  const images = media.filter((m) => m.kind === "image");
  let postId;
  if (video) postId = (await uploadToFacebook(`/${page}/videos`, token, video, { description: text, ...later }, true)).id;
  else if (images.length === 1) { const r = await uploadToFacebook(`/${page}/photos`, token, images[0], { message: text, ...later }); postId = r.post_id || r.id; }
  else if (images.length > 1) {
    const photoIds = [];
    for (const img of images.slice(0, 10)) photoIds.push((await uploadToFacebook(`/${page}/photos`, token, img, { published: false, ...(scheduleAt ? { temporary: true } : {}) })).id);
    postId = (await graph(`/${page}/feed`, { token, method: "POST", body: { message: text, attached_media: photoIds.map((id) => ({ media_fbid: id })), ...later, ...(scheduleAt ? { unpublished_content_type: "SCHEDULED" } : {}) } })).id;
  } else postId = (await graph(`/${page}/feed`, { token, method: "POST", body: { message: text, ...later } })).id;
  if (scheduleAt) return { postId, permalink: null };
  const info = await graph(`/${postId}`, { token, params: { fields: "permalink_url" } }).catch(() => ({}));
  return { postId, permalink: info.permalink_url || null };
}

// Schedule a post that has photos: Facebook keeps its part itself (10 minutes to 30 days ahead). Instagram has no such
// thing: for Instagram our own copy of the files is kept until the time of the post, then our job publishes it.
// Text-only posts are scheduled by our own job too.
async function scheduleOnFacebook(item, when) {
  const media = await mediaOf(item);
  const facebook = item.targets.filter((t) => t.platform === "Facebook");
  if (!media.length || !facebook.length) return false;
  const soon = Date.now() + 10 * 60e3, far = Date.now() + 30 * 86400e3;
  if (when < soon) throw fail(400, "Posts with photos must be scheduled at least 10 minutes ahead");
  if (when > far) throw fail(400, "Facebook schedules posts up to 30 days ahead");
  try {
    for (const t of facebook) {
      const account = await SocialAccount.findOne({ _id: t.accountId, organizationId: item.organizationId }).select("+accessToken");
      if (!account || account.health === "Disconnected") throw fail(400, `${t.accountName}: account was disconnected`);
      const r = await publishToFacebook(item, account, media, when);
      Object.assign(t, { status: "on_facebook", postId: r.postId, permalink: null, error: null, attempts: 0, mediaType: media.some((m) => m.kind === "video") ? "video" : "image" });
    }
  } catch (e) {
    await cancelOnFacebook(item); // don't leave half of it scheduled
    throw e;
  }
  item.markModified("targets");
  if (facebook.length === item.targets.length) await releasePostMedia(item); // nobody here needs the files any more
  return true;
}

// Drag & drop in the calendar: the time of a post Facebook is keeping moves there as well
async function moveOnFacebook(item, when) {
  const kept = item.targets.filter((x) => x.status === "on_facebook" && x.postId);
  if (!kept.length) return;
  if (when < Date.now() + 10 * 60e3 || when > Date.now() + 30 * 86400e3) throw fail(400, "Facebook keeps this post: choose a time 10 minutes to 30 days ahead");
  for (const t of kept) {
    const account = await SocialAccount.findOne({ _id: t.accountId, organizationId: item.organizationId }).select("+accessToken");
    if (!account) throw fail(400, `${t.accountName}: account was disconnected`);
    await graph(`/${t.postId}`, { token: decrypt(account.accessToken), method: "POST", body: { scheduled_publish_time: Math.floor(+when / 1000), is_published: false } });
  }
}

// Unschedule / delete: remove the post Facebook is keeping for later
async function cancelOnFacebook(item) {
  for (const t of item.targets.filter((x) => x.status === "on_facebook" && x.postId)) {
    const account = await SocialAccount.findOne({ _id: t.accountId, organizationId: item.organizationId }).select("+accessToken");
    if (account) await graph(`/${t.postId}`, { token: decrypt(account.accessToken), method: "DELETE" }).catch(() => {});
    Object.assign(t, { status: "pending", postId: null });
  }
  item.markModified("targets");
}

// At the scheduled time: Facebook published it by itself, we only fetch the link
async function checkOnFacebook(item, t) {
  const account = await SocialAccount.findOne({ _id: t.accountId, organizationId: item.organizationId }).select("+accessToken");
  if (!account) throw fail(400, "Account was disconnected");
  const info = await graph(`/${t.postId}`, { token: decrypt(account.accessToken), params: { fields: "permalink_url,is_published" } }).catch(() => ({}));
  if (info.is_published === false && Date.now() < new Date(item.scheduledAt).getTime() + 60 * 60e3) return { processing: true };
  return { postId: t.postId, permalink: info.permalink_url || null };
}

// Instagram: 1) make a "container" with the photo/video, 2) wait until Instagram has it ready, 3) publish.
// Videos take a while: the target stays "processing" and the job checks again in 20 seconds.
async function publishToInstagram(item, account, media, target) {
  const token = decrypt(account.accessToken), ig = account.accountId, caption = captionFor(item);
  if (!target.containerId) {
    const video = media.find((m) => m.kind === "video");
    if (video) target.containerId = (await graph(`/${ig}/media`, { token, method: "POST", body: { media_type: "REELS", video_url: publicUrl(video), caption } })).id;
    else if (media.length === 1) target.containerId = (await graph(`/${ig}/media`, { token, method: "POST", body: { image_url: publicUrl(media[0]), caption } })).id;
    else {
      const children = [];
      for (const img of media.slice(0, 10)) children.push((await graph(`/${ig}/media`, { token, method: "POST", body: { image_url: publicUrl(img), is_carousel_item: true } })).id);
      target.containerId = (await graph(`/${ig}/media`, { token, method: "POST", body: { media_type: "CAROUSEL", children: children.join(","), caption } })).id;
    }
  }
  const { status_code } = await graph(`/${target.containerId}`, { token, params: { fields: "status_code" } });
  if (status_code === "ERROR" || status_code === "EXPIRED") { target.containerId = null; throw fail(502, "Instagram could not use this photo/video (check its size and format)"); }
  if (status_code !== "FINISHED") return { processing: true };
  const postId = (await graph(`/${ig}/media_publish`, { token, method: "POST", body: { creation_id: target.containerId } })).id;
  target.containerId = null;
  const info = await graph(`/${postId}`, { token, params: { fields: "permalink" } }).catch(() => ({}));
  return { postId, permalink: info.permalink || null };
}

// Why Meta refused, in words, and what to do next (FR-MKT-PUB-03, AC 8)
const FAILURES = [
  ["token", /expired|session|access token|190/i, "Connect the account again, then press Retry"], ["permission", /permission|\(#?(10|200|299)\)/i, "Connect again and allow publishing"],
  ["rate", /limit|#4\b|#17\b|#32\b|#613/i, "It is tried again later by itself"], ["media", /image|photo|video|format|size|aspect|duration|container/i, "Edit the post and use another file or size"],
  ["text", /caption|too long|character/i, "Edit the text"], ["account", /restrict|disabled|blocked|spam/i, "Meta restricted the account: publish by hand or ask Meta Support"], ["network", /reach|took too long|timeout|50\d/i, "It is tried again by itself"],
];
function classifyFailure(message) { const f = FAILURES.find(([, re]) => re.test(message)); return { kind: f?.[0] || "other", nextAction: f?.[2] || "Edit the post, press Retry, or publish by hand" }; }

// Only one process works on a post, and every target remembers its post id: a retry never posts twice
const publishItem = (item) => withLock(`publish:${item._id}`, 120000, () => runTenant(item.organizationId, () => publishNow(item)));
async function publishNow(item) {
  const media = await mediaOf(item);
  let retryLater = false, stillProcessing = false;
  for (const t of item.targets) {
    if (t.status === "published" || (t.status === "failed" && t.attempts >= MAX_TRIES)) continue;
    try {
      if (t.status === "on_facebook") {
        const r = await checkOnFacebook(item, t);
        if (r.processing) { stillProcessing = true; continue; }
        Object.assign(t, { status: "published", permalink: r.permalink, error: null });
        continue;
      }
      const account = await SocialAccount.findOne({ _id: t.accountId, organizationId: item.organizationId }).select("+accessToken");
      if (!account || account.health === "Disconnected") throw fail(400, "Account was disconnected");
      const problems = checkPost(item, account.platform, media);
      if (problems.length) { Object.assign(t, { status: "failed", attempts: MAX_TRIES, error: problems.join("; ") }); continue; }
      const r = account.platform === "Instagram" ? await publishToInstagram(item, account, media, t) : await publishToFacebook(item, account, media);
      if (r.processing) { t.status = "processing"; stillProcessing = true; }
      else {
        Object.assign(t, { status: "published", postId: r.postId, permalink: r.permalink, error: null, mediaType: media.some((m) => m.kind === "video") ? "video" : media.length ? "image" : "" });
        item.markModified("targets");
        await item.save(); // saved at once: a crash after this point can't post again
        await PublishingAttempt.create({ organizationId: item.organizationId, contentId: item._id, target: t.accountName, idemKey: `${item._id}:${t.accountId}`, ok: true, postId: r.postId });
        if (item.firstComment) await graph(`/${r.postId}/comments`, { token: decrypt(account.accessToken), method: "POST", body: { message: item.firstComment } }).catch((e) => console.warn("first comment:", e.message));
      }
    } catch (e) {
      t.attempts += 1;
      const c = classifyFailure(e.message);
      await PublishingAttempt.create({ organizationId: item.organizationId, contentId: item._id, target: t.accountName, idemKey: `${item._id}:${t.accountId}`, ok: false, error: e.message, errorClass: c.kind, nextAction: c.nextAction });
      if (["token", "permission", "account", "text", "media"].includes(c.kind)) t.attempts = MAX_TRIES; // trying again can't help
      t.error = e.message;
      t.status = t.attempts >= MAX_TRIES ? "failed" : "pending";
      if (t.status === "pending") retryLater = true;
    }
  }
  if (retryLater || stillProcessing) {
    item.status = "Publishing";
    item.nextTryAt = new Date(Date.now() + (retryLater ? 2 * 60e3 : 20e3));
  } else {
    const ok = item.targets.filter((t) => t.status === "published").length;
    item.status = ok && ok === item.targets.length ? "Published" : ok ? "Partly published" : "Failed";
    item.publishedAt = ok ? new Date() : null;
    item.nextTryAt = null;
    const failed = item.targets.filter((t) => t.status === "failed");
    item.lastError = failed.map((t) => `${t.accountName}: ${t.error}`).join(" | ") || (item.targets.length ? null : "No Page or Instagram account is chosen");
    if (failed.length) await emit(item.organizationId, "post.failed", { contentId: item._id, title: item.title, target: failed.map((t) => t.accountName).join(", "), error: item.lastError }, { id: `failed:${item._id}:${Date.now()}` });
    if (ok) await startPostOffer(item);
    await releasePostMedia(item); // the photos were sent (or can't be): delete them
  }
  item.lockedUntil = null;
  item.markModified("targets");
  await item.save();
}

// A post can carry an offer (Posts → "Offer with this post"). It goes on the products once the post is live,
// so the AI quotes the sale price from the moment customers see the post.
async function startPostOffer(item) {
  const o = item.offer;
  if (!o || !(o.value > 0) || o.appliedAt) return;
  const q = { organizationId: item.organizationId, archived: { $ne: true } };
  if (!o.all) q._id = { $in: o.productIds || [] };
  const r = await Product.updateMany(q, { $set: { offer: { kind: o.kind, value: o.value, until: o.until || null } } });
  o.appliedAt = new Date();
  item.markModified("offer");
  const label = o.kind === "amount" ? `৳${o.value} off` : `${o.value}% off`;
  await notify(item.organizationId, `Offer started: ${label}`, `${o.all ? "All products" : `${r.modifiedCount ?? o.productIds.length} product(s)`} now show the offer price. The AI tells customers about it.`, "inventory", { push: false }); // the shop started it: no phone alert
}

// Picks scheduled posts one by one. The lock stops two servers publishing the same post.
async function publishDuePosts() {
  await require("../lib/tenant").runSystem(sweepOldMedia).catch((e) => console.error("media sweep:", e.message));
  const now = new Date();
  for (let i = 0; i < 20; i++) {
    const item = await ContentItem.findOneAndUpdate(
      {
        status: { $in: ["Scheduled", "Publishing"] },
        scheduledAt: { $lte: now },
        $and: [{ $or: [{ nextTryAt: null }, { nextTryAt: { $lte: now } }] }, { $or: [{ lockedUntil: null }, { lockedUntil: { $lt: now } }] }],
      },
      { $set: { status: "Publishing", lockedUntil: new Date(Date.now() + 5 * 60e3) } },
      { new: true, sort: { scheduledAt: 1 } }
    );
    if (!item) return;
    await publishItem(item).catch(async (e) => {
      console.error("publish:", e.message);
      await ContentItem.updateOne({ _id: item._id, organizationId: item.organizationId }, { lockedUntil: null, nextTryAt: new Date(Date.now() + 2 * 60e3) });
    });
  }
}

module.exports = { classifyFailure, checkItem, publishDuePosts, captionFor, checkPost, scheduleOnFacebook, moveOnFacebook, cancelOnFacebook };
