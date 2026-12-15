// Events of the business ("order.confirmed", "lead.received"…). Each event:
//   1. runs the shop's own automation rules (no AI, no n8n)
//   2. starts the workflows that listen to it (data/workflows.js) in n8n, signed with HMAC
// n8n only orders the steps: every step calls back into this backend, which owns tokens, rules and all outside APIs
// (SRS 12.1). ORCHESTRATION_ENGINE=bullmq: n8n is not used at all, every step is a BullMQ job (advance). The same jobs
// take over when n8n can't be reached, so nothing stops (SRS 16 Availability).
const crypto = require("crypto");
const { WorkflowRun, WorkflowDefinition, AutomationRule, DeadLetter } = require("../models");
const { N8N, ORCHESTRATION_ENGINE } = require("../config");
const queue = require("./queue");
const { runSystem, runTenant } = require("../lib/tenant");
const { WORKFLOWS } = require("../data/workflows");

const sign = (secret, timestamp, body) => "sha256=" + crypto.createHmac("sha256", secret).update(`${timestamp}.${body}`).digest("hex");
function verify(secret, timestamp, body, signature) {
  if (!secret || !signature) return false;
  if (Math.abs(Date.now() - Number(timestamp)) > 5 * 60e3) return false; // replay protection
  const want = Buffer.from(sign(secret, timestamp, body)), got = Buffer.from(String(signature));
  return want.length === got.length && crypto.timingSafeEqual(want, got);
}

async function seed() {
  for (const w of WORKFLOWS) await runSystem(() => WorkflowDefinition.updateOne({ key: w.key }, { $set: { name: w.name, event: w.event || "", steps: w.steps, schedule: w.schedule || "" }, $setOnInsert: { engine: "n8n", enabled: true } }, { upsert: true }));
}
let defs = { until: 0, rows: [] };
async function definitions() {
  if (defs.until < Date.now()) defs = { until: Date.now() + 30000, rows: await runSystem(() => WorkflowDefinition.find({ enabled: true }).lean()) };
  return defs.rows;
}

// emit(org, "order.confirmed", {...}, { id }) : the same id starts each workflow only once
async function emit(org, event, payload = {}, { id = null } = {}) {
  try {
    const eventId = id || `${event}:${crypto.randomUUID()}`;
    await queue.enqueue("automation", "rules", { org, event, payload }, { id: `rules:${org}:${eventId}` });
    for (const w of (await definitions()).filter((d) => d.event === event)) await startRun(org, w, event, payload, `${w.key}:${eventId}`);
    aisaWorkflows(org, event, payload, eventId); // DIT-AISA-SRS-001 M20: the shop's own published workflows (not awaited)
  } catch (e) { console.error(`event ${event}:`, e.message); } // an event never breaks the action that caused it
}

// Shops with an enabled AISA workflow for this event type run it once per event id (aisa_workflow_runs is unique per event)
const aisaCache = { at: 0, orgs: new Set() };
function aisaWorkflows(org, event, payload, eventId) {
  const { TRIGGERS, dispatch } = require("../aisa/workflows");
  if (!TRIGGERS.includes(event)) return;
  (async () => {
    if (Date.now() - aisaCache.at > 60e3) { aisaCache.orgs = new Set((await runSystem(() => require("../models").AisaWorkflow.distinct("organizationId", { enabled: true }))).map(String)); aisaCache.at = Date.now(); }
    if (!aisaCache.orgs.has(String(org))) return;
    await runTenant(org, () => dispatch(org, { key: eventId, type: event, conversationId: payload.conversationId || null, data: payload }));
  })().catch((e) => console.warn(`aisa workflow ${event}:`, e.message));
}

async function startRun(org, w, event, payload, idemKey) {
  let run;
  try {
    run = await runTenant(org, () => WorkflowRun.create({ organizationId: org, workflowKey: w.key, event, idemKey, payload, engine: w.engine === "backend" ? "bullmq" : ORCHESTRATION_ENGINE }));
  } catch (e) { if (e.code === 11000) return null; throw e; }
  await queue.enqueue("automation", "dispatch", { org, id: run._id }, { id: `run:${run._id}` });
  return run;
}

// Sends a run to n8n. Three tries (queue), then the steps run here. With ORCHESTRATION_ENGINE=bullmq always here.
async function dispatch({ org, id }, job) {
  const run = await WorkflowRun.findOne({ _id: id, organizationId: org });
  if (!run || !["queued", "retry"].includes(run.status)) return;
  const def = (await definitions()).find((d) => d.key === run.workflowKey);
  run.attempts += 1;
  const viaN8n = ORCHESTRATION_ENGINE === "n8n" && N8N.WEBHOOK_URL && N8N.TRIGGER_SECRET && def?.engine !== "backend";
  if (viaN8n) {
    try {
      const body = JSON.stringify({ workflow: run.workflowKey, executionId: run._id, tenantId: org, event: run.event, payload: run.payload, steps: def?.steps || [] });
      const ts = String(Date.now());
      const res = await fetch(N8N.WEBHOOK_URL, { method: "POST", headers: { "Content-Type": "application/json", Connection: "close", "X-MF-Timestamp": ts, "X-MF-Signature": sign(N8N.TRIGGER_SECRET, ts, body) }, body, signal: AbortSignal.timeout(10000) });
      if (!res.ok) throw new Error(`n8n answered ${res.status}`);
      Object.assign(run, { status: "sent", engine: "n8n", error: "" });
      await run.save();
      // n8n took it but never reported back: finish it here after 15 minutes
      await queue.enqueue("automation", "watch", { org, id }, { id: `watch:${id}`, delay: 15 * 60e3 });
      return;
    } catch (e) {
      run.error = e.message;
      run.status = "retry";
      await run.save();
      if (job && job.attemptsMade + 1 < 3) throw e;
    }
  } else await run.save();
  await runHere(org, id, viaN8n ? "backend" : "bullmq"); // "backend" = took over from n8n
}

/* ---------- the native driver: one BullMQ job for each step ---------- */
// Claims the run and queues its first unfinished step. Only one claim wins.
async function runHere(org, id, engine = "backend") {
  const run = await WorkflowRun.findOneAndUpdate({ _id: id, organizationId: org, status: { $in: ["queued", "retry", "sent"] } }, { status: "running", engine }, { new: true }).lean();
  if (run) await queueStep(org, run);
  return run;
}
// The job's name is the run, its try and how far it is: a step is never queued twice, and a retry of the run gets new names
const queueStep = (org, run, extra = "") => queue.enqueue("automation", "advance", { org, id: run._id }, { id: `adv:${run._id}:${run.attempts}:${(run.steps || []).filter((s) => s.ok).length}${extra}`, attempts: 3 });

// One step, then the next one is queued. A failing step is tried 3 times with growing pauses; a worker that dies in the
// middle leaves the job in the queue, and the run goes on after its last finished step.
async function advance({ org, id }, job) {
  const run = await WorkflowRun.findOne({ _id: id, organizationId: org, status: "running" }).select("attempts").lean();
  if (!run) return;
  const next = await nextStep(org, id);
  if (next.lane === "done") return finish(org, id, { status: "succeeded" });
  if (next.lane === "unknown") return finish(org, id, { status: "failed", error: next.error });
  try { await stepOnce(org, id, next.step, next.lane === "fast" ? { aiText: (await fastAnswer(org, id))?.aiText } : {}); } catch (e) {
    const hopeless = e.permanent || (e.status >= 400 && e.status < 500 && e.status !== 429 && e.status !== 409);
    if (!job || hopeless || job.attemptsMade + 1 >= (job.opts?.attempts || 1)) return finish(org, id, { status: "failed", error: e.message });
    throw e;
  }
  await queueStep(org, await WorkflowRun.findOne({ _id: id, organizationId: org }).select("attempts steps").lean());
}

// Runs nobody finishes (Redis lost its jobs, a worker was killed): they go on from where they were. Every 10 minutes.
async function recoverRuns(minutes = 30) {
  const rows = await runSystem(() => WorkflowRun.find({ status: { $in: ["queued", "retry", "sent", "running"] }, updatedAt: { $lt: new Date(Date.now() - minutes * 60e3) }, createdAt: { $gt: new Date(Date.now() - 86400e3) } }).select("organizationId status attempts steps").limit(200).lean());
  for (const r of rows) await runTenant(r.organizationId, async () => {
    if (r.status === "running") { await WorkflowRun.updateOne({ _id: r._id, organizationId: r.organizationId }, { updatedAt: new Date() }); await queueStep(r.organizationId, r, `:r${Date.now()}`); }
    else if (r.status === "sent") await runHere(r.organizationId, r._id);
    else await queue.enqueue("automation", "dispatch", { org: r.organizationId, id: r._id });
  }).catch((e) => console.warn("recover run:", e.message));
  return rows.length;
}

// A step never runs twice at the same time, whoever asks (n8n's retry, n8n and the queue, two workers): the second one
// waits and gets the first one's result (WF-02)
async function stepOnce(org, id, step, input = {}) {
  for (const end = Date.now() + 240e3; Date.now() < end; await new Promise((r) => setTimeout(r, 1000))) {
    const out = await queue.withLock(`step:${id}:${step}`, 30e3, () => runStep(org, id, step, input));
    if (out !== null) return out;
  }
  throw Object.assign(new Error("This step is still running"), { status: 409 });
}

// One step of a run. Called by n8n (POST /internal/n8n/step) or runHere. A step that is done is not done twice.
async function runStep(org, id, step, input = {}) {
  const { STEPS } = require("../services/workflowSteps");
  const run = await WorkflowRun.findOne({ _id: id, organizationId: org }).lean();
  if (!run) throw Object.assign(new Error("Unknown execution"), { status: 404 });
  const def = WORKFLOWS.find((w) => w.key === run.workflowKey);
  if (!def?.steps.includes(step) || !STEPS[step]) throw Object.assign(new Error(`Step ${step} does not belong to ${run.workflowKey}`), { status: 400 });
  const done = (run.steps || []).find((s) => s.step === step && s.ok);
  if (done) return done.output;
  if ((run.steps || []).some((s) => s.ok && s.output?.stop)) return { skipped: true, stop: true }; // an earlier step found nothing to do
  const state = Object.assign({}, run.payload, ...(run.steps || []).filter((s) => s.ok).map((s) => s.output || {}), input);
  const started = Date.now();
  try {
    const output = (await STEPS[step](org, state, run)) || {};
    await WorkflowRun.updateOne({ _id: id, organizationId: org }, { $push: { steps: { step, ok: true, output, ms: Date.now() - started, at: new Date() } } });
    return output;
  } catch (e) {
    await WorkflowRun.updateOne({ _id: id, organizationId: org }, { $push: { steps: { step, ok: false, error: e.message, ms: Date.now() - started, at: new Date() } } });
    throw e;
  }
}

// What n8n does next in a run. The order of the steps is only in data/workflows.js; n8n holds no list of its own.
//   { lane: "step", step }                  run this step
//   { lane: <AI task>, step, task, aiUser } ask the AI Gateway first, then run the step with the text
//   { lane: "fast", step, task }            the live data already answers it (services/fastLane.js): POST /internal/n8n/fast
//                                           gives the grounded text, then the step runs with it (no model)
//   { lane: "done" }                        no step left, or a step found nothing to do (stop)
//   { lane: "unknown", error }              not a workflow of ours
// A run that is tried again goes on after its last finished step.
async function nextStep(org, id, workflow = null) {
  const run = await WorkflowRun.findOne({ _id: id, organizationId: org }).select("workflowKey steps payload").lean();
  if (!run) throw Object.assign(new Error("Unknown execution"), { status: 404 });
  const def = WORKFLOWS.find((w) => w.key === run.workflowKey);
  if (!def || (workflow !== null && workflow !== run.workflowKey)) return { lane: "unknown", error: `Unknown workflow ${String(workflow ?? run.workflowKey).slice(0, 60)}` };
  const ok = (run.steps || []).filter((s) => s.ok);
  const step = ok.some((s) => s.output?.stop) ? null : def.steps.find((s) => !ok.some((o) => o.step === s));
  if (!step) return { lane: "done" };
  if (def.ai?.before !== step) return { lane: "step", step };
  const { aiUser } = Object.assign({}, ...ok.map((s) => s.output || {})); // made by our own step, never taken from the event
  if (aiUser && (await fastText(org, def, run))) return { lane: "fast", step, task: def.ai.task };
  return aiUser ? { lane: def.ai.task, step, task: def.ai.task, aiUser } : { lane: "step", step };
}
// The grounded answer of a run's AI step, when the live data already has it (services/fastLane.js), else null
async function fastText(org, def, run) {
  if (!def?.ai?.task) return null;
  const state = Object.assign({}, run.payload, ...(run.steps || []).filter((s) => s.ok).map((s) => s.output || {}));
  return require("../services/fastLane").grounded(org, def.ai.task, state).catch(() => null);
}
async function fastAnswer(org, id) {
  const run = await WorkflowRun.findOne({ _id: id, organizationId: org }).select("workflowKey steps payload").lean();
  const def = run && WORKFLOWS.find((w) => w.key === run.workflowKey);
  return (def && (await fastText(org, def, run))) || null;
}

async function finish(org, id, { status, output = null, error = "", n8nExecutionId = "" }) {
  const run = await WorkflowRun.findOneAndUpdate({ _id: id, organizationId: org, status: { $nin: status === "failed" ? ["succeeded", "failed"] : ["succeeded"] } }, { status, output, error, finishedAt: new Date(), ...(n8nExecutionId ? { n8nExecutionId: String(n8nExecutionId) } : {}) }, { new: true }).lean();
  if (run && status === "failed") {
    await DeadLetter.create({ organizationId: org, source: run.workflowKey, refId: id, payload: run.payload, error: error || "failed", attempts: run.attempts });
    await require("../lib/notify").notify(org, `Automation stopped: ${run.workflowKey}`, error, "automation", { push: false });
  }
  return run;
}

async function retry(org, id) {
  const run = await WorkflowRun.findOneAndUpdate({ _id: id, organizationId: org, status: { $in: ["failed", "sent", "retry"] } }, { status: "queued", error: "" }, { new: true }).lean();
  if (!run) throw Object.assign(new Error("This run can't be started again"), { status: 400 });
  await DeadLetter.updateMany({ organizationId: org, refId: id }, { status: "retried" });
  await queue.enqueue("automation", "dispatch", { org, id });
  return run;
}

/* ---------- the shop's own rules: IF event + conditions THEN actions ---------- */
const at = (o, path) => String(path).split(".").reduce((x, k) => (x == null ? undefined : x[k]), o);
const TEST = { eq: (a, b) => String(a) === String(b), ne: (a, b) => String(a) !== String(b), gt: (a, b) => Number(a) > Number(b), lt: (a, b) => Number(a) < Number(b), contains: (a, b) => String(a ?? "").toLowerCase().includes(String(b).toLowerCase()), exists: (a) => a !== undefined && a !== null && a !== "" };
async function runRules({ org, event, payload }) {
  const { ACTIONS } = require("../services/workflowSteps");
  for (const r of await AutomationRule.find({ organizationId: org, event, enabled: true }).sort({ order: 1 }).lean()) {
    if (!(r.conditions || []).every((c) => TEST[c.op]?.(at(payload, c.field), c.value))) continue;
    for (const a of r.actions || []) if (ACTIONS[a.type]) await ACTIONS[a.type](org, payload, a.params || {});
    await AutomationRule.updateOne({ _id: r._id, organizationId: org }, { $inc: { runs: 1 }, lastRunAt: new Date() });
  }
}

queue.handle("automation", "rules", runRules);
queue.handle("automation", "dispatch", dispatch);
queue.handle("automation", "advance", advance);
queue.handle("automation", "watch", async ({ org, id }) => { const r = await WorkflowRun.findOne({ _id: id, organizationId: org }).select("status").lean(); if (r?.status === "sent") await runHere(org, id); });

module.exports = { sign, verify, seed, emit, startRun, dispatch, runHere, advance, recoverRuns, stepOnce, runStep, nextStep, fastAnswer, finish, retry, definitions, runRules };
