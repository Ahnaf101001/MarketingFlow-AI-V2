// Timers and queue handlers (SRS 4.2, WF-04). With Redis the timers are BullMQ schedules, so several workers share them;
// without Redis they run in this process. Turn off with JOBS=off in .env.
const { Conversation } = require("./models");
const queue = require("./platform/queue");
const { runSystem } = require("./lib/tenant");
const { tick } = require("./routes/internal");
const { CADENCES } = require("./data/workflows");
const { ORCHESTRATION_ENGINE } = require("./config");

require("./services/webhookEvents");
require("./platform/events");
require("./platform/notifications");
require("./services/governance");
require("./services/contentFlow");
require("./services/ads");
require("./ai/benchmark");

// Chats with no activity for 3 days are closed (a new message opens them again)
const closeOldChats = () => Conversation.updateMany({ status: "open", updatedAt: { $lt: new Date(Date.now() - 72 * 3600e3) } }, { status: "closed" }, { timestamps: false });


// name: [queue, every (ms), function]
const TIMERS = {
  "publish due posts": ["publish", 30e3, () => require("./services/publisher").publishDuePosts()],
  "comment replies": ["commerce", 10e3, () => require("./services/comments").sendWaitingReplies()],
  "expire reservations": ["commerce", 60e3, () => require("./services/stock").expireReservations()],
  "sla": ["commerce", 120e3, () => require("./services/support").checkSla()],
  "order reminders": ["commerce", 10 * 60e3, () => require("./services/cartRecovery").sweepAll()], // abandoned carts / unconfirmed quotes
  "daily digest": ["reports", 3600e3, () => require("./services/dailyDigest").runAll()], // once a day per shop, after 08:00
  "restock alerts": ["commerce", 15 * 60e3, () => require("./services/restockNotify").sweepAll()], // back-in-stock waitlists
  "complete orders": ["commerce", 6 * 3600e3, () => require("./services/orders").completeOld()],
  "close old chats": ["commerce", 3600e3, closeOldChats],
  "track parcels": ["sync", 30 * 60e3, () => require("./services/couriers").pollAll()],
  "check tokens": ["sync", 6 * 3600e3, () => require("./routes/meta").checkAllPages()],
  "ads insights": ["sync", 60 * 60e3, () => require("./services/ads").syncAll()],
  "organic insights": ["sync", 6 * 3600e3, () => require("./services/social").syncAllOrganic()],
  "meta catalogue": ["sync", 2 * 3600e3, () => require("./services/metaCatalogue").syncAll()],
  "website sync": ["sync", 2 * 3600e3, () => require("./services/storeSync").syncAll()],
  "chat photos": ["sync", 6 * 3600e3, () => require("./services/photos").sweepChatPhotos()],
  "import photos": ["sync", 6 * 3600e3, () => require("./services/bulkProductImport").sweepImportPhotos()],
  "knowledge": ["sync", 3600e3, () => require("./services/knowledge").syncDue()],
  "experiments": ["reports", 6 * 3600e3, () => require("./services/experiments").checkDue()],
  "reports": ["reports", 3600e3, () => require("./services/reports").sendDue()],
  "digest": ["notify", 86400e3, () => require("./platform/notifications").digests()],
  "credits": ["commerce", 300e3, () => require("./ai/credits").sweep()],
  "recover runs": ["automation", 600e3, () => require("./platform/events").recoverRuns()],
  "subscriptions": ["commerce", 3600e3, () => require("./ai/credits").renewDue()],
  "retention": ["reports", 86400e3, () => require("./services/governance").retention()],
  "archive": ["reports", 86400e3, () => require("./services/governance").archive()], // FR-DATA-02: old messages and AI usage to the cold archive
  "ai cost": ["reports", 3600e3, () => require("./services/platformAlerts").run()], // subscriptions, payments, Pages and AI cost (AI-COST-04)
  // DIT-AISA-SRS-001 (src/aisa/jobs.js)
  "aisa followups": ["commerce", 60e3, () => require("./aisa/jobs").followupsDue()],
  "aisa workflows": ["automation", 60e3, () => require("./aisa/jobs").workflowsDue()],
  "aisa booking holds": ["commerce", 60e3, () => require("./aisa/jobs").expireHolds()],
  "aisa wallet reconcile": ["reports", 86400e3, () => require("./aisa/jobs").reconcileWallets()],
};

// Without n8n (ORCHESTRATION_ENGINE=bullmq), or when n8n's timers don't come (stopped, not set up, stuck), ours start the
// scheduled workflows. What counts is that n8n's timer really came, not that n8n says it is healthy.
// Both are safe together: a workflow starts once per shop and period.
async function cadence(name) {
  if (ORCHESTRATION_ENGINE === "n8n" && name !== "daily" && queue.redis && (await queue.redis.exists(`mf2:tick:${name}`))) return; // n8n did it in this period
  await tick(name);
}

async function startJobs() {
  for (const [name, [q, every, fn]] of Object.entries(TIMERS)) {
    const key = name.replace(/ /g, "-");
    queue.handle(q, key, () => queue.withLock(`job:${key}`, Math.max(60e3, Math.min(every, 20 * 60e3)), () => runSystem(fn)));
    await queue.schedule(q, key, { every });
  }
  for (const [name, every] of Object.entries(CADENCES)) {
    queue.handle("automation", `tick-${name}`, () => cadence(name));
    await queue.schedule("automation", `tick-${name}`, { every });
  }
  queue.handle("ai", "knowledge", ({ org, id }) => require("./services/knowledge").sync(org, id));
  queue.startWorkers();
  console.log(`⏱️  Jobs on: ${Object.keys(TIMERS).length} timers, ${queue.QUEUES.length} queues${queue.redis ? " (Redis)" : " (in this process)"}`);
}

module.exports = { startJobs, TIMERS };
