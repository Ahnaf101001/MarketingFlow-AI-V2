// Native runtime: puts the four credentials and "MarketingFlow AI V2" (MfAiV2Workflow01) into the native n8n and
// publishes it. The same as docker/n8n-init.js, but the workflow calls the backend at http://127.0.0.1:3100
// instead of http://web:3000. Run it while n8n is stopped (the supervisor does, once, before n8n's first start):
//   node scripts/native/n8n-setup.js
const { execFileSync } = require("child_process");
const crypto = require("crypto");
const fs = require("fs");
const os = require("os");
const path = require("path");
const dotenv = require("dotenv");

const ROOT = path.resolve(__dirname, "..", "..");
const RUNTIME = path.resolve(process.env.MF_RUNTIME || path.join(ROOT, "..", "Runtime"));
const env = dotenv.parse(fs.readFileSync(path.join(ROOT, ".env.native")));
const ID = "MfAiV2Workflow01", BACKEND = `http://127.0.0.1:${env.PORT || 3100}`;
const { N8N_TRIGGER_SECRET: trigger, N8N_CALLBACK_SECRET: callback } = env;
if (!trigger || !callback) { console.error("N8N_TRIGGER_SECRET and N8N_CALLBACK_SECRET are missing in .env.native"); process.exit(1); }

const BIN = path.join(RUNTIME, "bin", "n8n", "node_modules", "n8n", "bin", "n8n");
const n8nEnv = { ...process.env, N8N_USER_FOLDER: path.join(RUNTIME, "n8n-data"), N8N_ENCRYPTION_KEY: env.N8N_ENCRYPTION_KEY, N8N_DIAGNOSTICS_ENABLED: "false" };
const n8n = (...args) => execFileSync(process.execPath, [BIN, ...args], { env: n8nEnv, stdio: ["ignore", "pipe", "pipe"], maxBuffer: 64e6, windowsHide: true }).toString();
const key = (name) => crypto.createHmac("sha256", callback).update(name).digest("hex"); // the same as src/routes/internal.js

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "mf-n8n-"));
try {
  const secrets = [
    { id: "MfV2TriggerHmac1", name: "MarketingFlow V2 – Trigger HMAC", type: "crypto", data: { hmacSecret: trigger } },
    { id: "MfV2CallbackHmac", name: "MarketingFlow V2 – Callback HMAC", type: "crypto", data: { hmacSecret: callback } },
    { id: "MfV2StepKeyHdr01", name: "MarketingFlow V2 – Backend key", type: "httpHeaderAuth", data: { name: "x-mf-key", value: key("n8n-step-key") } },
    { id: "MfV2AiGateway001", name: "MarketingFlow V2 – AI Gateway (self-hosted)", type: "openAiApi", data: { apiKey: key("n8n-ai-key"), url: `${BACKEND}/internal/ai/v1`, header: false } },
  ].map((c) => ({ ...c, isManaged: false, isGlobal: false }));
  const creds = path.join(tmpDir, "credentials.json");
  fs.writeFileSync(creds, JSON.stringify(secrets), { mode: 0o600 });
  n8n("import:credentials", `--input=${creds}`);
  console.log("4 credentials are in n8n");

  const text = fs.readFileSync(path.join(ROOT, "n8n", "MarketingFlow-AI-V2.json"), "utf8").split("http://web:3000").join(BACKEND);
  const want = JSON.parse(text);
  let have = null;
  try { const t = n8n("export:workflow", `--id=${ID}`); have = JSON.parse(t.slice(t.indexOf("[{")))[0]; } catch { /* not there yet */ }
  const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
  if (have?.active && same(have.nodes, want.nodes) && same(have.connections, want.connections)) console.log("The workflow is up to date and active");
  else {
    if (have?.active) n8n("unpublish:workflow", `--id=${ID}`);
    const wf = path.join(tmpDir, "workflow.json");
    fs.writeFileSync(wf, text);
    n8n("import:workflow", `--input=${wf}`);
    n8n("publish:workflow", `--id=${ID}`);
    console.log(`The workflow was ${have ? "updated" : "imported"} and published (backend ${BACKEND})`);
  }
  fs.writeFileSync(path.join(RUNTIME, "n8n-data", ".mf-setup-done"), new Date().toISOString());
} finally { fs.rmSync(tmpDir, { recursive: true, force: true }); }
