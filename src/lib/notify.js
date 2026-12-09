// Bell notifications shown in the dashboard. They also go to the shop's phones / computers
// that turned alerts on (services/push.js), unless { push: false }.
const { Notification } = require("../models");

// { wait: true } waits for email and push and returns what happened: { inApp, emails, pushes }
async function notify(organizationId, title, message = "", view = null, { push = true, wait = false } = {}) {
  const inApp = await Notification.create({ organizationId, title, message: String(message).slice(0, 300), view })
    .then(() => true, (e) => { console.warn("notify:", e.message); return false; });
  const emails = require("../platform/notifications").staffEmail(organizationId, title, message, view).catch((e) => { console.warn("email:", e.message); return 0; });
  const pushes = push ? require("../services/push").pushToShop(organizationId, { title, body: String(message).slice(0, 160), url: view ? `/#${view}` : "/" })
    .catch((e) => { console.warn("push:", e.message); return 0; }) : Promise.resolve(0);
  if (!wait) return { inApp };
  return { inApp, emails: await emails, pushes: await pushes };
}

module.exports = { notify };
