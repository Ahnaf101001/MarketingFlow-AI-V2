// The ad accounts card, the same in Setup → Connections and Meta Ads → Accounts (FR-MKT-ACC-05, FR-MKT-ADS-01):
//   a tick per account (used or not, saved at once), Meta's status in words (disabled, payment problem, review),
//   currency and time zone, the person's role, spend cap, the Business Portfolio (or "personal"), the last sync,
//   "Sync now" (asks Meta again, read only), "Add ad accounts" (Facebook login with the ads permission),
//   and the Page and ad permissions of every Meta login, shown apart.
import { get, post, put } from "./api.js";
import { esc, pill, table, toast, dateTime } from "./ui.js";
import { can } from "./kit.js";

const money = (n, cur) => (Number(n) > 0 ? `${Number(n).toLocaleString("en-US", { maximumFractionDigits: 2 })} ${esc(cur || "")}` : `<span class="muted">no cap</span>`);
const statePill = (a) => {
  if (a.state === "Connected" && !a.problem) return pill("Active", "green");
  if (a.paymentIssue) return pill("Payment problem", "red");
  if (a.state === "Restricted" || a.accountStatus === 2) return pill("Disabled", "red");
  if (a.state === "Token Expired") return pill("Login expired", "red");
  if (a.state === "Rate Limited") return pill("Meta limit, retrying", "yellow");
  return pill(a.state || "Unknown", a.state === "Connected" ? "green" : "yellow");
};
const verified = (v) => (v === "verified" ? pill("Verified", "green") : v ? pill(v.replace(/_/g, " ").replace(/^./, (c) => c.toUpperCase()), "yellow") : "");
const scopeList = (l) => (l.length ? l.map((s) => `<code class="scope">${esc(s)}</code>`).join(" ") : `<span class="muted">none</span>`);

export async function drawAdAccounts(box, { compact = false } = {}) {
  if (!can("ads.view")) { box.innerHTML = `<p class="small muted">Your role doesn't include this.</p>`; return; }
  const [rows, logins] = await Promise.all([get("/api/ads/accounts"), get("/api/ads/permissions").catch(() => [])]);
  if (!box.isConnected) return;
  const edit = can("accounts.edit");
  const noAdsPermission = logins.length && logins.every((l) => l.missingAds.length === 2);
  box.innerHTML = `
    ${table([
      ["Use", (a) => `<input type="checkbox" data-ad="${a._id}" ${a.selected ? "checked" : ""} ${edit ? "" : "disabled"} aria-label="Use ${esc(a.name)}">`],
      ["Ad account", (a) => `<b>${esc(a.name)}</b><div class="small muted">act_${esc(a.accountId)}</div>`],
      ["Currency · time zone", (a) => `${esc(a.currency || "–")}<div class="small muted">${esc(a.timezone || "–")}</div>`],
      ["Status at Meta", (a) => `${statePill(a)}<div class="small muted">${esc(a.statusLabel)}${a.disableLabel ? ` · ${esc(a.disableLabel)}` : ""}</div>${a.lastError ? `<div class="small bad-text">${esc(a.lastError)}</div>` : ""}`],
      ...(compact ? [] : [["Your role", (a) => (a.tasks.length ? a.tasks.map((t) => pill(t, "grey")).join(" ") : `<span class="small muted">–</span>`) + (a.canSpend ? "" : `<div class="small muted">view only: no ads can be made</div>`)], ["Spend cap", (a) => money(a.spendCap, a.currency)]]),
      ["Business Portfolio", (a) => (a.portfolio ? `${esc(a.portfolio.name)} ${verified(a.portfolio.verification)}` : `<span class="small muted">${a.personal ? "Personal ad account (no portfolio)" : "–"}</span>`)],
      ["Last sync", (a) => (a.lastSyncAt ? `<span class="small">${dateTime(a.lastSyncAt)}</span>` : `<span class="small muted">never</span>`)],
    ], rows, { emptyText: noAdsPermission ? "The Facebook login has no ads permission yet: press Connect with ads permission." : "No ad account connected yet." })}
    ${logins.length ? `<div class="perm-grid mt">${logins.map((l) => `<div class="box">
        <div class="row between"><b>Meta login: ${esc(l.name || "–")}</b>${l.status === "Connected" ? pill("Connected", "green") : pill(l.status, "red")}</div>
        <div class="small mt"><b>Page permissions:</b> ${scopeList(l.page)}</div>
        <div class="small mt"><b>Ad permissions:</b> ${scopeList(l.ads)}${l.missingAds.length ? ` <span class="bad-text">missing: ${l.missingAds.join(", ")}</span>` : ""}</div>
        ${l.declined.length ? `<div class="small muted mt">Declined in the Facebook window: ${esc(l.declined.join(", "))}</div>` : ""}
        <div class="small muted mt">${l.expiresAt ? `Login valid until ${dateTime(l.expiresAt)}` : "Login without end date"}${l.lastCheckAt ? ` · checked ${dateTime(l.lastCheckAt)}` : ""}${l.lastError ? ` · <span class="bad-text">${esc(l.lastError)}</span>` : ""}</div></div>`).join("")}</div>` : ""}
    <div class="row mt">
      ${edit && logins.length ? `<button type="button" class="btn light" data-ads-sync>Sync now</button>` : ""}
      ${edit ? `<a class="btn ${rows.length ? "light" : ""}" href="/api/meta/connect?with=ads">${rows.length ? "Add ad accounts" : "Connect with ads permission"}</a>` : ""}
    </div>
    <p class="small muted mt">Only ticked accounts are read and used. Nothing is spent without an approval. Sync only reads from Meta.</p>`;
  box.onchange = async (e) => {
    const id = e.target.dataset?.ad;
    if (!id) return;
    e.target.disabled = true;
    try {
      const a = await put(`/api/ads/accounts/${id}`, { selected: e.target.checked });
      e.target.checked = !!a.selected; // what was saved, not what was clicked
      toast(a.selected ? "It is used now" : "It is not used any more");
    } catch (err) { e.target.checked = !e.target.checked; toast(err.message, true); }
    e.target.disabled = !edit;
  };
  const sync = box.querySelector("[data-ads-sync]");
  if (sync) sync.onclick = async () => {
    sync.disabled = true; sync.textContent = "Syncing…";
    try {
      const r = await post("/api/ads/accounts/refresh");
      toast(r.problems?.length ? r.problems.join(" · ") : `${r.accounts} ad account(s) and ${r.portfolios} portfolio(s) checked`, !!r.problems?.length);
    } catch (err) { toast(err.message, true); }
    await drawAdAccounts(box, { compact });
  };
}
