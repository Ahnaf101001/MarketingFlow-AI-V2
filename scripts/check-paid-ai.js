// CI guard (SRS AI-LOCK-05): the build fails when code outside src/ai/paidProvider.js uses a paid AI service,
// when a paid key is in an environment template, or when an n8n workflow uses a paid AI node.
const fs = require("fs");
const path = require("path");
const root = path.join(__dirname, "..");
const ALLOWED = new Set(["src/ai/paidProvider.js", "scripts/check-paid-ai.js"]);
const BAD = [/api\.openai\.com/i, /api\.anthropic\.com/i, /generativelanguage\.googleapis\.com/i, /api\.groq\.com/i, /openrouter\.ai\/api/i, /api\.mistral\.ai/i, /api\.cohere\./i, /api\.deepseek\.com/i, /api\.together\./i, /api\.replicate\.com/i, /api\.stability\.ai/i, /require\(["'](openai|@anthropic-ai\/sdk|@google\/generative-ai|@google\/genai|groq-sdk|cohere-ai|@mistralai\/mistralai|replicate)["']\)/];
const BAD_ENV = /^(OPENAI|ANTHROPIC|GEMINI|GOOGLE_AI|GROQ|COHERE|MISTRAL|OPENROUTER|AI)_API_KEY\s*=\s*\S+/m;
const BAD_NODES = /"type":\s*"(@n8n\/n8n-nodes-langchain\.(googleGemini|lmChatAnthropic|lmChatGoogleGemini|lmChatGroq|lmChatMistralCloud|lmChatOpenRouter|lmChatDeepSeek|anthropic)|n8n-nodes-base\.openAi)"/;

const problems = [];
function walk(dir) {
  for (const f of fs.readdirSync(dir, { withFileTypes: true })) {
    if (["node_modules", ".git", "uploads"].includes(f.name)) continue;
    const p = path.join(dir, f.name), rel = path.relative(root, p).replace(/\\/g, "/");
    if (f.isDirectory()) { walk(p); continue; }
    if (/\.(js|ts|mjs|cjs)$/.test(f.name) && !ALLOWED.has(rel) && !rel.startsWith("tests/")) { const t = fs.readFileSync(p, "utf8"); for (const re of BAD) if (re.test(t)) problems.push(`${rel}: ${re}`); }
    if (/^\.env(\.prod)?(\.example|\.template)?$/.test(f.name)) { const m = fs.readFileSync(p, "utf8").match(BAD_ENV); if (m) problems.push(`${rel}: ${m[0].split("=")[0]} has a value`); }
    if (rel.startsWith("n8n/") && f.name.endsWith(".json")) { const m = fs.readFileSync(p, "utf8").match(BAD_NODES); if (m) problems.push(`${rel}: ${m[0]}`); }
  }
}
walk(root);
if (problems.length) { console.error("❌ Paid AI used outside src/ai/paidProvider.js:\n" + problems.join("\n")); process.exit(1); }
console.log("✅ No paid AI outside the gateway's paid provider");
