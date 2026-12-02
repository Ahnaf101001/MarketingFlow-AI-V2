// Checks a running production stack from inside the web container (scripts/deploy-live.sh runs it):
//   docker compose … exec -T web node scripts/verify-live.js
// 1. the first start seeded the platform: taxonomy, plans, AI registry, workflows, the Super Admin
// 2. SRS AI-00: no paid AI provider is enabled and no paid-API authorisation is active
// 3. n8n (ORCHESTRATION_ENGINE=n8n): a wrong signature is refused, and a real run of WF-MKT-004 goes app -> n8n ->
//    app steps -> signed callback and finishes in n8n
// Prints one line per check and ends with 1 when one failed. It adds one workflow run (WF-MKT-004, "deploy check").
const crypto = require("crypto");
const config = require("../src/config");
const { connectDB } = require("../src/db");
const M = require("../src/models");
const { runSystem, runTenant } = require("../src/lib/tenant");

const results = [];
const check = (name, ok, detail = "") => { results.push(ok); console.log(`${ok ? "✅" : "❌"} ${name}${detail ? `: ${detail}` : ""}`); };
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

async function main() {
  await connectDB();
  const count = (m, q = {}) => runSystem(() => M[m].countDocuments(q));
  const [types, models, plans, providers, workflows] = await Promise.all([count("BusinessType"), count("BusinessModel"), count("Plan"), count("AiProvider"), count("WorkflowDefinition")]);
  check("platform data seeded", types > 0 && models > 0 && plans > 0 && providers > 0 && workflows > 0, `${types} business types, ${models} business models, ${plans} plans, ${providers} AI providers, ${workflows} workflows`);
  const admin = config.SUPER_ADMIN_EMAILS[0];
  check("Super Admin account", !!admin && (await count("User", { email: admin })) === 1, admin ? "1 account from SUPER_ADMIN_EMAILS" : "SUPER_ADMIN_EMAILS is empty");

  const paid = await runSystem(() => M.AiProvider.find({ $or: [{ paid: true }, { kind: { $nin: ["ollama", "vllm", "llamacpp"] } }] }).lean());
  const active = await count("PaidApiAuthorisation", { revokedAt: null, expiresAt: { $gt: new Date() } });
  check("AI-00 no paid AI enabled", !paid.some((p) => p.enabled) && active === 0, `${paid.filter((p) => p.enabled).length} paid providers enabled, ${active} paid-API authorisations active`);
  check("AI-00 no paid key in the environment", !Object.keys(process.env).some((k) => /^(OPENAI|ANTHROPIC|GEMINI|GOOGLE_AI|GROQ|COHERE|MISTRAL|OPENROUTER|DEEPSEEK|AI)_API_KEY$/.test(k) && process.env[k]));
  check("public address", /^https:\/\//.test(config.PUBLIC_BASE_URL) && !config.SANDBOX, `${config.PUBLIC_BASE_URL || "(empty)"}, sandbox ${config.SANDBOX ? "on" : "off"}`);

  if (config.ORCHESTRATION_ENGINE !== "n8n") { console.log("ℹ️  ORCHESTRATION_ENGINE=bullmq: no n8n checks"); return; }
  const ts = String(Date.now()), body = JSON.stringify({ workflow: "WF-MKT-004", executionId: "deploy-check" });
  const wrong = await fetch(config.N8N.WEBHOOK_URL, { method: "POST", headers: { "Content-Type": "application/json", "X-MF-Timestamp": ts, "X-MF-Signature": "sha256=" + crypto.createHmac("sha256", "wrong").update(`${ts}.${body}`).digest("hex") }, body }).catch((e) => ({ status: e.message }));
  check("n8n refuses a wrong signature", wrong.status === 401, `answer ${wrong.status}`);

  // a real run of a workflow that changes nothing when there is nothing to approve
  const org = config.DEFAULT_TENANT;
  const def = (await require("../src/platform/events").definitions()).find((d) => d.key === "WF-MKT-004");
  const run = await require("../src/platform/events").startRun(org, def, "deploy.check", { note: "deploy check" }, `deploy-check:${Date.now()}`);
  let r;
  for (let i = 0; i < 60; i++) {
    await wait(2000);
    r = await runTenant(org, () => M.WorkflowRun.findById(run._id).lean());
    if (["succeeded", "failed", "dead"].includes(r?.status)) break;
  }
  check("MfAiV2Workflow01 round trip", r?.status === "succeeded" && r?.engine === "n8n", `run ${run._id}: ${r?.engine} ${r?.status}${r?.n8nExecutionId ? `, n8n execution ${r.n8nExecutionId}` : ""}, steps ${(r?.steps || []).map((s) => `${s.step}:${s.ok ? "ok" : "failed"}`).join(",")}${r?.error ? `, ${r.error}` : ""}`);
}

main()
  .catch((e) => { check("verification ran", false, e.message); })
  .finally(() => process.exit(results.every(Boolean) ? 0 : 1));
