// Every setting from .env is read here, once. Other files import from this file.
// MF_ENV_FILE picks another file: the native (no Docker) runtime sets it to .env.native (scripts/native/).
const path = require("path");
require("dotenv").config({ path: path.join(__dirname, "..", process.env.MF_ENV_FILE || ".env") });

const env = process.env;
const PORT = Number(env.PORT) || 3000;
const PUBLIC_BASE = (env.PUBLIC_BASE_URL || env.APP_BASE_URL || "").replace(/\/+$/, "");

const ENGINE = (env.ORCHESTRATION_ENGINE || "bullmq").toLowerCase();
if (!["n8n", "bullmq"].includes(ENGINE)) throw new Error(`ORCHESTRATION_ENGINE must be "n8n" or "bullmq", not "${ENGINE}"`);

module.exports = {
  PORT,
  DATABASE_URL: env.DATABASE_URL,
  REDIS_URL: env.REDIS_URL || "",
  // Your network's DNS sometimes can't resolve MongoDB Atlas "mongodb+srv" addresses.
  // Default: Google DNS. Set DNS_SERVERS=system to use your computer's DNS instead (Docker needs "system").
  DNS_SERVERS: env.DNS_SERVERS || "8.8.8.8,8.8.4.4",

  // Super Admin: these emails see the Admin menu (comma separated). Example: SUPER_ADMIN_EMAILS=you@gmail.com
  SUPER_ADMIN_EMAILS: String(env.SUPER_ADMIN_EMAILS || "").toLowerCase().split(",").map((e) => e.trim()).filter(Boolean),
  SEED_ADMIN_PASSWORD: env.SEED_ADMIN_PASSWORD || "",
  // Anyone can create an account only when this is "on". Otherwise the Super Admin creates accounts.
  // (The very first account can always be created, so you can make your own.)
  ALLOW_SIGNUP: env.ALLOW_SIGNUP === "on",
  // Shown on the login page under "Forgot password?" (your WhatsApp / phone / email)
  SUPPORT_CONTACT: env.SUPPORT_CONTACT || "",

  // The first account that signs up takes over this workspace (keeps your old data)
  DEFAULT_TENANT: env.DEFAULT_TENANT || "org_123",

  // Which addresses in front of us may say who the visitor is (Express "trust proxy")
  TRUST_PROXY: env.TRUST_PROXY || "loopback, linklocal, uniquelocal",

  // Public https address of this server (Cloudflare tunnel / your domain). Needed for webhooks and photo/video posts.
  // APP_BASE_URL is the same setting under the name of docker-compose.prod.yml (.env.prod); empty = local development.
  PUBLIC_BASE_URL: PUBLIC_BASE,

  // Encrypts Facebook tokens in the database. To change it: scripts/rotate-keys.js.
  TOKEN_ENC_KEY: env.TOKEN_ENC_KEY || "",
  TOKEN_ENC_KEYS_OLD: String(env.TOKEN_ENC_KEYS_OLD || "").split(",").map((k) => k.trim()).filter(Boolean), // only during a key rotation

  // Calls per shop and minute to services outside (NFR-SCALE-03). 0 = no limit.
  OUTBOUND: { meta: Number(env.OUTBOUND_META ?? 300), whatsapp: Number(env.OUTBOUND_WHATSAPP ?? 120), courier: Number(env.OUTBOUND_COURIER ?? 120), payment: Number(env.OUTBOUND_PAYMENT ?? 120), store: Number(env.OUTBOUND_STORE ?? 240), default: 120 },

  META: {
    APP_ID: env.FB_APP_ID,
    APP_SECRET: env.FB_APP_SECRET,
    // /auth/facebook/callback and /api/meta/callback are the same page (server.js); it must match the Meta app exactly
    REDIRECT_URI: env.FB_REDIRECT_URI || `${PUBLIC_BASE || `http://localhost:${env.WEB_PORT || PORT}`}/auth/facebook/callback`,
    CONFIG_ID: env.FB_CONFIG_ID || "",
    GRAPH_VERSION: env.FB_GRAPH_VERSION || "v23.0",
    VERIFY_TOKEN: env.META_WEBHOOK_VERIFY_TOKEN || "",
  },

  // Self-hosted AI only. Models, order and limits live in the model registry (src/ai/registry.js, Super Admin → AI).
  // There is deliberately no paid API key here: see src/ai/paidProvider.js (SRS 11.7).
  AI: {
    OLLAMA_URL: (env.OLLAMA_URL || "http://localhost:11434").replace(/\/$/, ""),
    VLLM_URL: (env.VLLM_URL || "").replace(/\/$/, ""),
    LLAMACPP_URL: (env.LLAMACPP_URL || "").replace(/\/$/, ""),
    SERVER_MONTHLY_COST: Number(env.AI_SERVER_MONTHLY_COST) || 0,
    // SRS AI-BENCH-04 / AC 26: with the gate on, a task uses a model only after its family passed the benchmark;
    // until then it stays on rules, templates or people. Turn it off only to try things out.
    BENCHMARK_GATE: env.AI_BENCHMARK_GATE !== "off",
    // How long a request waits for its turn at a busy model: somebody in a chat, and everything else
    CHAT_WAIT_MS: (Number(env.AI_CHAT_WAIT_SECONDS) || 40) * 1000,
    WAIT_MS: (Number(env.AI_WAIT_SECONDS) || 150) * 1000,
    // The longest one AI request may take in all: waits and both rounds, over every model it tries. Then the caller's
    // template answers (or "busy"). Without it, a request tried 3 models one after the other and stayed open for minutes.
    REQUEST_MS: (Number(env.AI_REQUEST_SECONDS) || 240) * 1000,
    VOICE_LANGUAGE: env.AI_VOICE_LANGUAGE ?? "bn",
    // a paid (cloud) model gets at most this much per call (Unified rules D-05: Groq at ৳0, about 2,000 in / 300 out)
    PAID_MAX_INPUT_TOKENS: Number(env.AI_PAID_MAX_INPUT_TOKENS || 2000),
    PAID_MAX_OUTPUT_TOKENS: Number(env.AI_PAID_MAX_OUTPUT_TOKENS || 300),
    // Ollama models that run with all their layers on the GPU (num_gpu 99). Ollama's own estimate is careful and put
    // 17% of qwen3:4b on the CPU of a 4 GB card although 1.7 GB were free: all on the GPU answered 2.5x faster
    // (31-34 instead of 12-14 words per second). Only for models that fit; a model too big for the card fails to load.
    FULL_GPU_MODELS: new Set(String(env.AI_FULL_GPU_MODELS || "").split(",").map((s) => s.trim()).filter(Boolean)),
  },

  S3: { ENDPOINT: env.S3_ENDPOINT || "", ACCESS_KEY: env.S3_ACCESS_KEY || "", SECRET_KEY: env.S3_SECRET_KEY || "", BUCKET: env.S3_BUCKET || "marketingflow-v2" },

  // Who orders the steps of the workflows (SRS 12): "bullmq" = only this backend and its queue, without n8n (the default,
  // the documented alternative of WF-LIC-01), or "n8n" (docs/N8N_LICENSING_AND_COMPLIANCE.md: licence first)
  ORCHESTRATION_ENGINE: ENGINE,

  N8N: {
    WEBHOOK_URL: ENGINE === "n8n" ? env.N8N_WEBHOOK_URL || "" : "",
    HEALTH_URL: ENGINE === "n8n" ? env.N8N_HEALTH_URL || "" : "",
    TRIGGER_SECRET: env.N8N_TRIGGER_SECRET || "", // signs what we send to n8n
    CALLBACK_SECRET: env.N8N_CALLBACK_SECRET || "", // signs what n8n sends back
  },
  // The test gateway and test courier, where no money and no parcel moves. Never on in production.
  SANDBOX: env.SANDBOX_MODE === "on",
  PAYMENT_WEBHOOK_SECRET: env.PAYMENT_WEBHOOK_SECRET || "",

  SMTP: { HOST: env.SMTP_HOST || "", PORT: Number(env.SMTP_PORT) || 587, USER: env.SMTP_USER || "", PASS: env.SMTP_PASS || "", FROM: env.SMTP_FROM || "" },

  LEGAL: {
    BUSINESS_NAME: env.BUSINESS_NAME || "MarketingFlow AI",
    SUPPORT_EMAIL: env.SUPPORT_EMAIL || "support@example.com",
    BUSINESS_ADDRESS: env.BUSINESS_ADDRESS || "Dhaka, Bangladesh",
  },

  JOBS_ON: env.JOBS !== "off",

  // Where uploaded files live. Docker: /app/uploads (a volume). Native runtime: a folder outside the repository.
  UPLOADS_DIR: env.UPLOADS_DIR ? path.resolve(env.UPLOADS_DIR) : path.join(__dirname, "..", "uploads"),
  // Native runtime only (no Caddy in front): /internal answers only on this computer, never through the tunnel,
  // and https visitors get HSTS. In Docker, Caddy does both (docker/Caddyfile).
  // Empty = every address (Docker needs that). The native runtime listens on 127.0.0.1 only: ngrok connects locally.
  LISTEN_HOST: env.LISTEN_HOST || undefined,
  INTERNAL_LOCAL_ONLY: env.INTERNAL_LOCAL_ONLY === "on",
  HSTS: env.HSTS === "on",
};
