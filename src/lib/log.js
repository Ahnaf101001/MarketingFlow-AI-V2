// Log lines with the tenant, the person and the request in them (SRS FR-TEN-01, NFR-OBS). Everything that writes with console.*
// is turned into one JSON line, so a log search finds all lines of one shop or one request. LOG_FORMAT=text for reading along.
const util = require("util");
const { context } = require("./tenant");

// Text a log must never hold
const SECRET = /(access_token=|Bearer\s+|"?(?:password|secret|token|api_?key|authorization)"?\s*[:=]\s*"?)[^\s"&,}]{6,}/gi;
const hide = (s) => s.replace(SECRET, "$1[hidden]");

function line(level, service, args, now = new Date()) {
  const ctx = context();
  const msg = hide(util.format(...args)).slice(0, 8000);
  return { time: now.toISOString(), level, service, tenantId: ctx?.org || (ctx?.system ? "platform" : null), ...(ctx?.actor?.id ? { userId: ctx.actor.id } : {}), ...(ctx?.requestId ? { requestId: ctx.requestId } : {}), msg };
}

function install(service) {
  if ((process.env.LOG_FORMAT || (process.env.NODE_ENV === "production" ? "json" : "text")) !== "json") return;
  for (const [method, level] of [["log", "info"], ["info", "info"], ["warn", "warn"], ["error", "error"]]) {
    const out = method === "log" || method === "info" ? process.stdout : process.stderr;
    console[method] = (...args) => out.write(JSON.stringify(line(level, service, args)) + "\n");
  }
}

module.exports = { install, line, hide };
