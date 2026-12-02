// Runs once at every start of the stack, inside the n8n image: puts the four credentials (made from .env) and the workflow
// "MarketingFlow AI V2" into n8n and publishes it. When the workflow there is already the same and active, it is left alone.
const { execFileSync } = require("child_process");
const crypto = require("crypto");
const fs = require("fs");

const ID = "MfAiV2Workflow01", FILE = "/init/MarketingFlow-AI-V2.json";
const BACKEND = process.env.N8N_BACKEND_URL || "http://web:3000";
const { N8N_TRIGGER_SECRET: trigger, N8N_CALLBACK_SECRET: callback } = process.env;
if (!trigger || !callback) { console.error("N8N_TRIGGER_SECRET and N8N_CALLBACK_SECRET are missing in .env"); process.exit(1); }
const n8n = (...args) => execFileSync("n8n", args, { stdio: ["ignore", "pipe", "pipe"], maxBuffer: 64e6 }).toString();
const key = (name) => crypto.createHmac("sha256", callback).update(name).digest("hex"); // the same as src/routes/internal.js

const secrets = [
  { id: "MfV2TriggerHmac1", name: "MarketingFlow V2 – Trigger HMAC", type: "crypto", data: { hmacSecret: trigger } },
  { id: "MfV2CallbackHmac", name: "MarketingFlow V2 – Callback HMAC", type: "crypto", data: { hmacSecret: callback } },
  { id: "MfV2StepKeyHdr01", name: "MarketingFlow V2 – Backend key", type: "httpHeaderAuth", data: { name: "x-mf-key", value: key("n8n-step-key") } },
  { id: "MfV2AiGateway001", name: "MarketingFlow V2 – AI Gateway (self-hosted)", type: "openAiApi", data: { apiKey: key("n8n-ai-key"), url: `${BACKEND}/internal/ai/v1`, header: false } },
].map((c) => ({ ...c, isManaged: false, isGlobal: false }));
const tmp = "/tmp/mf-credentials.json";
try {
  fs.writeFileSync(tmp, JSON.stringify(secrets), { mode: 0o600 });
  n8n("import:credentials", `--input=${tmp}`);
} finally { fs.rmSync(tmp, { force: true }); }
console.log("4 credentials are in n8n");

const want = JSON.parse(fs.readFileSync(FILE, "utf8"));
let have = null;
try { const t = n8n("export:workflow", `--id=${ID}`); have = JSON.parse(t.slice(t.indexOf("[{")))[0]; } catch { /* not there yet */ }
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
if (have?.active && same(have.nodes, want.nodes) && same(have.connections, want.connections)) console.log("The workflow is up to date and active");
else {
  if (have?.active) n8n("unpublish:workflow", `--id=${ID}`); // timers are registered again cleanly
  n8n("import:workflow", `--input=${FILE}`);
  n8n("publish:workflow", `--id=${ID}`);
  console.log(`The workflow was ${have ? "updated" : "imported"} and published`);
}
