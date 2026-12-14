// Redis + BullMQ: queues for everything slow or bursty (SRS NFR-SCALE-02), per-tenant fairness (NFR-SCALE-03),
// locks and rate limits. Without REDIS_URL (a small development run) jobs run in this process instead.
const crypto = require("crypto");
const { REDIS_URL } = require("../config");
const { runTenant, runSystem } = require("../lib/tenant");

let redis = null, Queue, Worker, UnrecoverableError;
if (REDIS_URL) {
  const IORedis = require("ioredis");
  ({ Queue, Worker, UnrecoverableError } = require("bullmq"));
  redis = new IORedis(REDIS_URL, { maxRetriesPerRequest: null, enableOfflineQueue: true, lazyConnect: false });
  redis.on("error", (e) => console.warn("redis:", e.message));
}

const QUEUES = ["webhooks", "publish", "ai", "sync", "reports", "notify", "automation", "commerce"];
const queues = {};
const handlers = new Map(); // "queue:job" -> async (data, job)

function queue(name) {
  if (!redis) return null;
  queues[name] ||= new Queue(name, { connection: redis, prefix: "mf2", defaultJobOptions: { attempts: 4, backoff: { type: "exponential", delay: 3000 }, removeOnComplete: { age: 86400, count: 5000 }, removeOnFail: { age: 7 * 86400 } } });
  return queues[name];
}

const handle = (queueName, job, fn) => handlers.set(`${queueName}:${job}`, fn);

// enqueue("publish", "post", { org, id }, { id: "post:123:v2", delay: 5000 }). The same id is never queued twice.
async function enqueue(queueName, job, data = {}, { id, delay = 0, attempts, priority } = {}) {
  const q = queue(queueName);
  if (!q) {
    const run = () => runJob(queueName, job, data).catch((e) => deadLetter(queueName, job, data, e));
    if (delay) setTimeout(run, Math.min(delay, 2 ** 31 - 1)).unref?.(); else setImmediate(run);
    return null;
  }
  return q.add(job, data, { ...(id ? { jobId: String(id).replace(/:/g, "_") } : {}), ...(delay ? { delay } : {}), ...(attempts ? { attempts } : {}), ...(priority ? { priority } : {}) });
}

async function runJob(queueName, name, data, job) {
  const fn = handlers.get(`${queueName}:${name}`);
  if (!fn) throw new Error(`No handler for ${queueName}:${name}`);
  return data?.org ? runTenant(data.org, () => fn(data, job)) : runSystem(() => fn(data, job));
}

async function deadLetter(queueName, name, data, error) {
  const { DeadLetter } = require("../models");
  const org = data?.org || "platform";
  console.error(`job ${queueName}:${name} gave up:`, error.message);
  await runSystem(() => DeadLetter.create({ organizationId: org, source: `${queueName}:${name}`, refId: String(data?.id || ""), payload: data, error: error.message, attempts: 4 })).catch(() => {});
}

// Fair use: at most `limit` jobs of one shop at the same time in a queue; the rest wait their turn. Every job holds a lease
// it renews while it runs, so the place of a worker that died is free again after a minute.
const LEASE = 60e3;
const TAKE = "redis.call('zremrangebyscore',KEYS[1],'-inf',ARGV[1]) if redis.call('zcard',KEYS[1])>=tonumber(ARGV[3]) then return 0 end redis.call('zadd',KEYS[1],ARGV[2],ARGV[4]) redis.call('pexpire',KEYS[1],600000) return 1";
async function slot(org, queueName, limit) {
  if (!redis || !org) return () => {};
  const key = `mf2:lease:${queueName}:${org}`, token = crypto.randomUUID();
  if (!(await redis.eval(TAKE, 1, key, Date.now(), Date.now() + LEASE, limit, token))) return null;
  const beat = setInterval(() => redis.zadd(key, "XX", Date.now() + LEASE, token).catch(() => {}), LEASE / 3);
  beat.unref?.();
  return () => { clearInterval(beat); return redis.zrem(key, token).catch(() => {}); };
}

const workers = [];
function startWorkers(concurrency = { webhooks: 10, publish: 5, ai: 2, sync: 3, reports: 2, notify: 10, automation: 5, commerce: 5 }) {
  if (!redis) return;
  const { DelayedError } = require("bullmq");
  for (const name of QUEUES) {
    const w = new Worker(name, async (job, token) => {
      const release = await slot(job.data?.org, name, Math.max(2, Math.ceil(concurrency[name] / 2) + 1));
      if (!release) { await job.moveToDelayed(Date.now() + 1500, token); throw new DelayedError(); }
      try { return await runJob(name, job.name, job.data, job); } catch (e) {
        if (e.permanent || (e.status >= 400 && e.status < 500 && e.status !== 429)) throw new UnrecoverableError(e.message);
        throw e;
      } finally { await release(); }
    }, { connection: redis.duplicate(), prefix: "mf2", concurrency: concurrency[name] });
    w.on("failed", (job, e) => { if (job && (job.attemptsMade >= (job.opts.attempts || 1) || e.name === "UnrecoverableError")) deadLetter(name, job.name, job.data, e); });
    w.on("error", (e) => console.warn(`worker ${name}:`, e.message));
    workers.push(w);
  }
}

// Repeating jobs: schedule("commerce", "expire-reservations", { every: 60000 })
async function schedule(queueName, job, repeat, data = {}) {
  const q = queue(queueName);
  if (q) return q.upsertJobScheduler(`${queueName}-${job}`, repeat, { name: job, data });
  const ms = repeat.every || 3600e3;
  setInterval(() => runJob(queueName, job, data).catch((e) => console.error(`job ${job}:`, e.message)), ms).unref?.();
}

// Counts calls in a sliding time window. Returns { ok, left }
// Sliding, not fixed: with fixed 15-minute windows 12 wrong two-step codes just before :30 and 12 more just after were all
// allowed (24 in a few seconds; the regression test hit it at 07:30:02 UTC). The count is this window's calls plus the
// previous window's, weighted by how much of it still lies inside the last `seconds`.
const slide = (now, n, prev, seconds) => ({ used: n + prev * (1 - ((now / 1000) % seconds) / seconds) });
async function rateLimit(key, limit, seconds) {
  if (!limit) return { ok: true, left: Infinity };
  if (!redis) return memoryLimit(key, limit, seconds);
  const now = Date.now(), w = Math.floor(now / 1000 / seconds), k = `mf2:rl:${key}:${w}`;
  const [[, n], , [, prev]] = await redis.multi().incr(k).expire(k, 2 * seconds + 5).get(`mf2:rl:${key}:${w - 1}`).exec();
  const { used } = slide(now, Number(n), Number(prev) || 0, seconds);
  return { ok: used <= limit, left: Math.max(0, Math.floor(limit - used)) };
}
const memory = new Map();
function memoryLimit(key, limit, seconds) {
  const now = Date.now(), w = Math.floor(now / 1000 / seconds), k = `${key}:${w}`;
  if (memory.size > 20000) memory.clear();
  const n = (memory.get(k) || 0) + 1;
  memory.set(k, n);
  const { used } = slide(now, n, memory.get(`${key}:${w - 1}`) || 0, seconds);
  return { ok: used <= limit, left: Math.max(0, Math.floor(limit - used)) };
}

// Only one process runs fn for this key at a time. Returns null when another one is busy with it. The lock is renewed while
// fn runs, so ms only says how long it stays after its process died.
async function withLock(key, ms, fn) {
  if (!redis) return fn();
  const token = crypto.randomUUID(), k = `mf2:lock:${key}`;
  if ((await redis.set(k, token, "PX", ms, "NX")) !== "OK") return null;
  const mine = (command, ...args) => redis.eval(`if redis.call("get",KEYS[1])==ARGV[1] then return redis.call(${command}) end`, 1, k, token, ...args).catch(() => {});
  const beat = setInterval(() => mine('"pexpire",KEYS[1],ARGV[2]', ms), Math.max(1000, ms / 3));
  beat.unref?.();
  try { return await fn(); } finally { clearInterval(beat); await mine('"del",KEYS[1]'); }
}

async function health() {
  const out = {};
  for (const name of QUEUES) out[name] = queue(name) ? await queue(name).getJobCounts("waiting", "active", "delayed", "failed") : null;
  return out;
}
async function stop() { await Promise.all(workers.map((w) => w.close())); if (redis) redis.disconnect(); }

module.exports = { redis, QUEUES, handle, enqueue, startWorkers, schedule, rateLimit, withLock, health, stop };
