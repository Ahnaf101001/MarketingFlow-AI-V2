// The stack WITHOUT n8n (SRS WF-LIC-01): all workflows (38) on the backend's own BullMQ driver.   npm run test:bullmq
// Needs ORCHESTRATION_ENGINE=bullmq (the default), no n8n container of this stack, SANDBOX_MODE=on and ALLOW_SIGNUP=on.
const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { execFileSync } = require("child_process");
const { WORKFLOWS } = require("../src/data/workflows");
const { shop, sleep, mongo } = require("./workflowFixtures");
// timeout guards: a stuck "docker exec" or wait ends the test (and the run) instead of keeping it open for ever. The worker
// scripts end with process.exit(), so no BullMQ queue or Redis client of theirs stays open.
const docker = (...a) => execFileSync("docker", a, { timeout: 300000 }).toString();
const inWorker = (js) => docker("exec", "mf2-worker", "node", "-e", `require("./src/db").connectDB().then(async()=>{const e=require("./src/platform/events"),{runTenant,runSystem}=require("./src/lib/tenant");${js};process.exit()})`).trim();
const s = shop("Bull");

before(() => s.start());
after(() => s.stop());

test("n8n is not there and not used", { timeout: 300000 }, async () => {
  assert.equal((await s.call("GET", "/api/automation")).engine, "bullmq");
  assert.doesNotMatch(docker("ps", "--format", "{{.Names}}"), /^mf2-n8n/m, "no n8n container of this stack runs");
  assert.match(inWorker(`console.log(JSON.stringify(require("./src/config").N8N.WEBHOOK_URL))`), /^""$/m);
});

test("all workflows finish with real data", { timeout: 1800000 }, async () => {
  const payload = await s.payload(), bad = [], started = [];
  for (const w of WORKFLOWS) started.push([w, (await s.call("POST", `/api/automation/run/${w.key}`, { payload }))._id]);
  for (const [w, id] of started) {
    const r = await s.finished(id, 420000);
    const all = r.steps.filter((x) => x.ok).length === w.steps.length, stopped = r.steps.find((x) => x.output?.stop);
    if (r.status !== "succeeded" || r.engine !== "bullmq" || !(all || stopped)) bad.push(`${w.key} ${r.engine} ${r.status} ${r.error} ${r.steps.map((x) => x.step)}`);
    else if (stopped) console.log(`    ${w.key} had nothing to do after ${stopped.step}`);
  }
  console.log(`    ${started.length} workflows, ${started.length - bad.length} finished`);
  assert.equal(started.length, WORKFLOWS.length);
  assert.deepEqual(bad, []);
  const usage = (await s.call("GET", "/api/billing")).usage;
  assert.ok(usage.some((u) => u._id === "self_hosted") && !usage.some((u) => u._id === "paid"));
});

test("a step that can't work fails at once with a dead letter; it can be tried again", { timeout: 300000 }, async () => {
  const { _id } = await s.call("POST", "/api/automation/run/WF-MKT-016", { payload: { experimentId: "none" } });
  const r = await s.finished(_id, 60000);
  assert.deepEqual([r.status, r.steps.length], ["failed", 1]);
  // the run is marked failed a moment before its dead letter is written, so look for a few seconds
  let dead = false;
  for (let i = 0; i < 20 && !dead; i++) { dead = (await s.call("GET", "/api/automation")).dead.some((d) => d.refId === _id); if (!dead) await sleep(250); }
  assert.ok(dead, "dead letter recorded");
  await s.call("POST", `/api/automation/runs/${_id}/retry`);
  await sleep(2000);
  assert.equal((await s.finished(_id, 60000)).steps.length, 2, "tried once more");
});

test("a step that fails for a moment is tried 3 times with pauses", { timeout: 300000 }, async () => {
  const id = s.insertRun("WF-MKT-004", { engine: "bullmq", status: "queued" });
  // the second step of this run breaks twice, then works
  const tries = inWorker(`const {STEPS}=require("./src/services/workflowSteps");let n=0;const job=(k)=>({attemptsMade:k,opts:{attempts:3}});STEPS["approval.route"]=async()=>{if(++n<3)throw new Error("busy");return{}};await runTenant("${s.org}",async()=>{await require("./src/models").WorkflowRun.updateOne({_id:"${id}",organizationId:"${s.org}"},{status:"running"});for(let k=0;k<3;k++){try{await e.advance({org:"${s.org}",id:"${id}"},job(k))}catch(x){}}});console.log("tries",n)`);
  assert.match(tries, /tries 3/);
  const r = await s.finished(id, 30000);
  assert.equal(r.status, "succeeded");
  assert.deepEqual(r.steps.map((x) => [x.step, x.ok]), [["approval.route", false], ["approval.route", false], ["approval.route", true], ["approval.remind", true]]);
});

test("the run goes on where it was; nobody runs a step twice", { timeout: 300000 }, async () => {
  const id = s.insertRun("WF-MKT-005", { engine: "bullmq", status: "sent", payload: { contentId: "none2" }, steps: [{ step: "post.validate", ok: true, output: {}, at: new Date() }] });
  inWorker(`await Promise.all([1,2,3].map(()=>runTenant("${s.org}",()=>e.runHere("${s.org}","${id}","bullmq"))))`);
  const r = await s.finished(id, 30000);
  assert.deepEqual([r.status, r.steps.map((x) => x.step)], ["succeeded", ["post.validate", "post.publish", "post.status"]]);
});

test("a long step keeps its lock and its place, a dead one loses them", { timeout: 300000 }, async () => {
  const out = inWorker(`const q=require("./src/platform/queue");const wait=(ms)=>new Promise(r=>setTimeout(r,ms));let other=0;const long=q.withLock("t:${s.run}",1500,async()=>{await wait(5000);return"done"});await wait(3500);other=await q.withLock("t:${s.run}",1500,async()=>"second");console.log("long",await long,"other",other);await q.redis.set("mf2:lock:d:${s.run}","dead","PX",1000);await wait(1200);console.log("after a crash",await q.withLock("d:${s.run}",1000,async()=>"free"))`);
  assert.match(out, /long done other null/);
  assert.match(out, /after a crash free/);
});

test("lost jobs and forgotten runs are found again", { timeout: 300000 }, async () => {
  const old = "new Date(Date.now()-40*60e3)";
  const ids = [s.insertRun("WF-MKT-004", { status: "running", updatedAt: old }), s.insertRun("WF-MKT-004", { status: "sent", updatedAt: old }), s.insertRun("WF-MKT-004", { status: "queued", updatedAt: old })];
  inWorker("await e.recoverRuns()");
  for (const id of ids) assert.equal((await s.finished(id, 30000)).status, "succeeded");
});

test("the worker is killed in the middle of a step: the workflow still finishes", { timeout: 1200000 }, async (t) => {
  t.after(require("./cleanup").openGate("content\\.")); // a step that takes long enough: the model writes
  const p = await s.call("POST", "/api/products", { name: `Cap ${s.run}`, price: 300, stock: 5 });
  const brief = await s.call("POST", "/api/marketing/briefs", { title: `Kill ${s.run}`, goal: "sales", platforms: ["Facebook", "Instagram"], language: "en", productIds: [p._id] });
  const { _id } = await s.call("POST", "/api/automation/run/WF-MKT-003", { payload: { briefId: brief._id } });
  for (let i = 0; i < 40 && s.runById(_id).status !== "running"; i++) await sleep(500);
  await sleep(2000); // inside content.generate (the model is writing)
  assert.equal(s.runById(_id).steps.length, 0);
  docker("kill", "mf2-worker");
  docker("start", "mf2-worker");
  const r = await s.finished(_id, 420000);
  assert.deepEqual([r.status, r.steps.filter((x) => x.ok).map((x) => x.step)], ["succeeded", ["content.generate", "creative.variants"]]);
  // the dead worker's places are free again: more runs than the fair share still finish
  const more = [];
  for (let i = 0; i < 8; i++) more.push((await s.call("POST", "/api/automation/run/WF-MKT-004", { payload: {} }))._id);
  for (const id of more) assert.equal((await s.finished(id, 90000)).status, "succeeded");
});

test("timers start the scheduled workflows without n8n", { timeout: 300000 }, async () => {
  const before_ = Number(mongo(`print(db.workflowruns.countDocuments({organizationId:"${s.org}",idemKey:/:tick:/}))`));
  inWorker(`await runSystem(()=>require("./src/routes/internal").tick("15m"))`);
  const after_ = Number(mongo(`print(db.workflowruns.countDocuments({organizationId:"${s.org}",idemKey:/WF-SYS-001:tick:/}))`));
  assert.ok(after_ >= 1 && after_ >= Math.min(1, before_));
  const schedulers = inWorker(`const q=require("bullmq");const {redis}=require("./src/platform/queue");const x=new q.Queue("automation",{connection:redis,prefix:"mf2"});console.log((await x.getJobSchedulers()).map(j=>j.key).filter(k=>/tick/.test(k)).length)`);
  assert.match(schedulers, /5$/);
});
