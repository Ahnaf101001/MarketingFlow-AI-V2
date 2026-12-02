// How many calls one shop may send to an outside service (SRS NFR-SCALE-03). One busy shop can't use up the limits of the
// shared Meta app, a courier or a payment gateway: its calls wait a little, then they are refused.
const { rateLimit, redis } = require("../platform/queue");
const { currentOrg } = require("./tenant");
const { fail } = require("./errors");
const { OUTBOUND } = require("../config");

const WINDOW = 60;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const counts = {}; // provider -> { calls, waited, refused } of this process (/metrics)
const count = (provider, what) => { (counts[provider] ||= { calls: 0, waited: 0, refused: 0 })[what]++; };

const paused = new Map(); // provider:org -> until (Meta said "slow down")
async function pause(provider, org, seconds) {
  if (!org) return;
  paused.set(`${provider}:${org}`, Date.now() + seconds * 1000);
  if (redis) await redis.set(`mf2:outpause:${provider}:${org}`, "1", "EX", Math.ceil(seconds)).catch(() => {});
}
async function isPaused(provider, org) {
  if ((paused.get(`${provider}:${org}`) || 0) > Date.now()) return true;
  return redis ? !!(await redis.exists(`mf2:outpause:${provider}:${org}`).catch(() => 0)) : false;
}

// Call before every request to the provider. maxWait: how long a background job may wait for its turn.
async function take(provider, { org = currentOrg(), limit = OUTBOUND[provider] ?? OUTBOUND.default, maxWait = 8000 } = {}) {
  count(provider, "calls");
  if (!org || !limit) return;
  const until = Date.now() + maxWait;
  for (;;) {
    const ok = !(await isPaused(provider, org)) && (await rateLimit(`out:${provider}:${org}`, limit, WINDOW)).ok;
    if (ok) return;
    if (Date.now() >= until) { count(provider, "refused"); throw fail(429, `Too many ${provider} calls for this shop. Try again in a minute.`, "OUTBOUND_LIMIT"); }
    count(provider, "waited");
    await sleep(Math.min(1000, Math.max(50, until - Date.now())));
  }
}

// Meta writes how much of the limit is used in a header; at 95 % this shop waits. The highest share is kept for /metrics.
const metaUsage = {}; // header -> { pct, at }
function watchMeta(headers, org = currentOrg()) {
  for (const h of ["x-business-use-case-usage", "x-app-usage", "x-ad-account-usage"]) {
    let v;
    try { v = JSON.parse(headers.get(h) || "null"); } catch { v = null; }
    if (!v) continue;
    const rows = Object.values(v).flatMap((x) => (Array.isArray(x) ? x : typeof x === "object" ? [x] : [])).concat([v]);
    for (const r of rows) {
      const used = Math.max(Number(r?.call_count) || 0, Number(r?.total_cputime) || 0, Number(r?.total_time) || 0, Number(r?.acc_id_util_pct) || 0);
      metaUsage[h] = { pct: Math.max(used, metaUsage[h] && Date.now() - metaUsage[h].at < 300e3 ? metaUsage[h].pct : 0), at: Date.now() };
      if (used >= 95) return pause("meta", org, Math.min(600, Math.max(30, (Number(r.estimated_time_to_regain_access) || 1) * 60)));
    }
  }
}

module.exports = { take, pause, isPaused, watchMeta, counts, metaUsage };
