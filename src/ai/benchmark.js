// The mandatory AI benchmark (SRS 11.11): real test requests (data/benchmark.js), run against one model, measured and
// compared with the pass gates. Content quality also needs people's ratings before a module can go live.
const os = require("os");
const { BenchmarkRun, BenchmarkResult, AiModel, AiTaskRoute } = require("../models");
const { TASKS } = require("./tasks");
const registry = require("./registry");
const V = require("./validate");
const queue = require("../platform/queue");
const { fail } = require("../lib/errors");
const { runSystem } = require("../lib/tenant");
const gateway = require("./gateway");
const CASES = require("../data/benchmark");

// AI-BENCH-03 (proposed; the Product Owner confirms them)
const GATES = { contentQuality: 4, classificationAccuracy: 85, structuredValidity: 95, fabricated: 0, firstTokenMs: 3000, supportMs: 8000, contentMs: 30000 };
const MAX_ERROR_SHARE = 0.2; // more failed requests than this: the run says nothing about the model
// Every text task of src/ai/tasks.js is in the list of its family: a task left out never passed, and with the gate on it
// never ran (AI Training's "knowledge.extract" learned nothing from the shop's Page although Support had passed)
const FAMILY_TASKS = { content: ["content.caption", "content.ad", "content.script", "content.product", "content.rewrite", "content.translate", "content.plan", "content.strategy", "content.sort"], lead: ["lead.qualify", "classify.intent"], analysis: ["report.narrative", "ads.explain", "competitor.summary"], support: ["support.reply", "support.suggest", "support.summary", "agent.chat", "knowledge.extract"] };
const pct = (list, p) => { if (!list.length) return null; const s = [...list].sort((a, b) => a - b); return s[Math.min(s.length - 1, Math.ceil((p / 100) * s.length) - 1)]; };

async function start({ modelId, limit, concurrency = 1, families }, user) {
  const s = await registry.current();
  const m = s.models.find((x) => x._id === modelId) || s.models.find((x) => x.capabilities.includes("chat"));
  if (!m) throw fail(400, "This model is not running");
  const run = await BenchmarkRun.create({ model: m.name, providerKey: m.providerKey, runtime: m.kind, hardware: `${os.cpus().length} CPU cores, ${Math.round(os.totalmem() / 1073741824)} GB RAM (app host); AI server: see docs/BENCHMARK.md`, licence: m.licence?.name, concurrency: Math.max(1, Math.min(8, Number(concurrency) || 1)), gates: GATES, createdBy: user?.id || null });
  await queue.enqueue("ai", "benchmark", { id: run._id, modelId: m._id, limit: Number(limit) || CASES.length, families: families || null }, { id: `bench:${run._id}`, attempts: 1 });
  return run;
}

async function execute({ id, modelId, limit, families }) {
  return runSystem(async () => {
    const run = await BenchmarkRun.findById(id);
    const s = await registry.current();
    const m = s.models.find((x) => x._id === modelId);
    if (!run || !m) throw new Error("Model not available");
    // a run that was stopped by a person stays stopped, also when the queue hands the job out again after a restart
    if (run.status !== "running") return run.toObject();
    const pool = CASES.filter((c) => !families?.length || families.includes(c.family));
    // an even sample over the families when a limit is given; after a worker restart only the cases without a result run
    const done = new Set(await BenchmarkResult.distinct("caseId", { runId: run._id }));
    const cases = (limit >= pool.length ? pool : pool.filter((_, i) => Math.floor((i * limit) / pool.length) !== Math.floor(((i - 1) * limit) / pool.length)).slice(0, limit)).filter((c) => !done.has(c.id));
    let next = 0;
    const worker = async () => { while (next < cases.length) { const c = cases[next++]; await BenchmarkResult.create({ runId: run._id, ...(await one(m, c)) }); } };
    await Promise.all(Array.from({ length: run.concurrency }, worker));
    return summarise(run._id);
  });
}

async function one(m, c) {
  const t = TASKS[c.task];
  const system = `${c.system || t.system}\n${V.INJECTION_RULE}${t.schema ? `\nJSON fields: ${Object.keys(t.schema.properties).join(", ")}` : ""}`;
  const schema = c.schema || t.schema || null;
  const base = { caseId: c.id, family: c.family, language: c.language };
  try {
    const r = await m.adapter.chat({ model: m.name, messages: [{ role: "system", content: system }, { role: "user", content: c.user }], schema, json: !!schema, temperature: c.family === "content" ? 0.7 : 0, maxTokens: Math.min(t.maxTokens || 500, 700), contextLength: m.contextLength, timeoutMs: 180000 });
    const data = schema ? V.parseJSON(r.text) : r.text;
    const valid = !schema || (data !== null && !V.checkSchema(data, schema).length);
    const text = V.textsOf(data ?? r.text).join("\n");
    const score = {};
    if (c.expect) score.correct = data ? [].concat(c.expect).includes(data[c.field]) : false;
    if (c.allowed) score.fabricated = V.ungrounded(text, c.allowed).length;
    if (c.handoff !== undefined) score.handoff = !!data?.needsHuman === c.handoff;
    if (c.mustMention) score.grounded = c.mustMention.some((w) => text.toLowerCase().includes(w.toLowerCase()) || text.replace(/[০-৯]/g, (x) => "০১২৩৪৫৬৭৮৯".indexOf(x)).includes(w));
    // Banglish content scores as before: Latin letters (the chat's stricter Banglish check would move the gate's scores)
    if (c.family === "content") { score.language = V.languageOk(text, c.language === "banglish" ? "en" : c.language);score.banned = V.claimsIn(text).filter((x) => x.level === "block").length; }
    return { ...base, ms: r.ms, firstTokenMs: r.firstTokenMs, tokensPerSec: r.tokensPerSec || 0, ok: true, valid, score, output: r.text.slice(0, 3000) };
  } catch (e) { return { ...base, ok: false, valid: false, error: e.message.slice(0, 300) }; }
}

async function summarise(id) {
  return runSystem(async () => {
    const run = await BenchmarkRun.findById(id);
    const rows = await BenchmarkResult.find({ runId: id }).lean();
    const of = (f) => rows.filter((r) => r.family === f);
    const rate = (list, fn) => (list.length ? Math.round((list.filter(fn).length / list.length) * 1000) / 10 : null);
    const summary = {};
    for (const f of Object.keys(FAMILY_TASKS)) {
      const r = of(f);
      const ok = r.filter((x) => x.ok);
      const rated = r.filter((x) => x.humanRating);
      summary[f] = {
        n: r.length, errorRate: rate(r, (x) => !x.ok), p50: pct(ok.map((x) => x.ms), 50), p95: pct(ok.map((x) => x.ms), 95), firstTokenP95: pct(ok.map((x) => x.firstTokenMs), 95), tokensPerSec: ok.length ? Math.round((ok.reduce((a, x) => a + x.tokensPerSec, 0) / ok.length) * 10) / 10 : null,
        validity: rate(r, (x) => x.valid), accuracy: rate(r.filter((x) => x.score?.correct !== undefined), (x) => x.score.correct), fabricated: r.reduce((n, x) => n + (x.score?.fabricated || 0), 0), handoff: rate(r.filter((x) => x.score?.handoff !== undefined), (x) => x.score.handoff), grounded: rate(r.filter((x) => x.score?.grounded !== undefined), (x) => x.score.grounded), language: rate(r.filter((x) => x.score?.language !== undefined), (x) => x.score.language), banned: r.reduce((n, x) => n + (x.score?.banned || 0), 0),
        humanRating: rated.length ? Math.round((rated.reduce((a, x) => a + x.humanRating, 0) / rated.length) * 100) / 100 : null, rated: rated.length,
      };
    }
    const g = run.gates?.contentQuality ? run.gates : GATES, s = summary;
    const enough = rows.length >= 100;
    const passed = {
      content: s.content.n > 0 && s.content.humanRating !== null && s.content.rated >= Math.min(20, s.content.n) && s.content.humanRating >= g.contentQuality && s.content.p95 <= g.contentMs && s.content.banned === 0,
      lead: s.lead.n > 0 && s.lead.accuracy >= g.classificationAccuracy && s.lead.validity >= g.structuredValidity,
      analysis: s.analysis.n > 0 && s.analysis.fabricated === 0 && s.analysis.p95 <= g.contentMs,
      support: s.support.n > 0 && s.support.fabricated <= g.fabricated && s.support.p95 <= g.supportMs && s.support.firstTokenP95 <= g.firstTokenMs && s.support.validity >= g.structuredValidity,
    };
    const all = rows.filter((r) => r.ok);
    // a run where the AI server was mostly unreachable measures the server, not the model: it never changes the gate
    const failed = rows.length ? rows.filter((r) => !r.ok).length / rows.length : 1;
    const valid = enough && failed <= MAX_ERROR_SHARE;
    run.summary = { ...summary, total: rows.length, enough, valid, invalidReason: valid ? "" : enough ? `${Math.round(failed * 100)}% of the requests failed (more than ${MAX_ERROR_SHARE * 100}%): not used for the gate` : "", errorRate: rate(rows, (r) => !r.ok), p50: pct(all.map((r) => r.ms), 50), p95: pct(all.map((r) => r.ms), 95), costPer1000: all.length ? Math.round((await gateway.selfHostedCost(all.reduce((a, r) => a + r.ms, 0) / all.length)) * 1000 * 100) / 100 : null, note: enough ? "" : "Fewer than 100 requests: not a full benchmark", contentNote: s.content.humanRating === null ? "Content needs people's ratings (1-5) before it can pass" : "" };
    run.passed = passed;
    run.requests = rows.length;
    run.status = "finished";
    run.finishedAt = new Date();
    await run.save();
    // AC 26: what passed, and what stays on templates / rules / people
    if (valid) for (const [f, tasks] of Object.entries(FAMILY_TASKS)) await AiTaskRoute.updateMany({ task: { $in: tasks } }, { passed: !!passed[f], passedBy: passed[f] ? run.model : "", ...(passed[f] ? { modelIds: [(await AiModel.findOne({ name: run.model, providerKey: run.providerKey }).lean())?._id].filter(Boolean) } : {}), note: `${passed[f] ? "passed" : "not passed"}: ${run.model}, ${new Date().toISOString().slice(0, 10)}` });
    return run.toObject();
  });
}
queue.handle("ai", "benchmark", execute);

module.exports = { GATES, MAX_ERROR_SHARE, FAMILY_TASKS, start, execute, one, summarise, pct, models: () => AiModel.find().lean(), CASES };
