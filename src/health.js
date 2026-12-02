// Is this process able to work? (Docker health checks, load balancers)
const mongoose = require("mongoose");
const queue = require("./platform/queue");

let up = false;
async function check() {
  const db = mongoose.connection.readyState === 1;
  let redis = null;
  if (queue.redis) redis = await Promise.race([queue.redis.ping().then((x) => x === "PONG", () => false), new Promise((r) => setTimeout(() => r(false), 2000))]);
  return { ok: up && db && redis !== false, database: db, redis, uptime: Math.round(process.uptime()) };
}
const live = (_req, res) => res.json({ ok: true });
const ready = async (_req, res) => { const c = await check(); res.status(c.ok ? 200 : 503).json(c); };

module.exports = { check, live, ready, started: () => { up = true; } };
