// Writes .env from .env.example with fresh random secrets. Never overwrites an existing .env.
const fs = require("fs"), crypto = require("crypto"), path = require("path");
const root = path.join(__dirname, "..");
if (fs.existsSync(path.join(root, ".env"))) { console.log(".env already exists: nothing changed"); process.exit(0); }
const hex = ["TOKEN_ENC_KEY", "PAYMENT_WEBHOOK_SECRET", "S3_SECRET_KEY", "N8N_TRIGGER_SECRET", "N8N_CALLBACK_SECRET", "N8N_DB_PASSWORD", "N8N_ENCRYPTION_KEY", "META_WEBHOOK_VERIFY_TOKEN", "METRICS_TOKEN"];
let text = fs.readFileSync(path.join(root, ".env.example"), "utf8");
for (const k of hex) text = text.replace(new RegExp(`^${k}=\\r?$`, "m"), `${k}=${crypto.randomBytes(32).toString("hex")}`);
text = text.replace(/^SEED_ADMIN_PASSWORD=\r?$/m, `SEED_ADMIN_PASSWORD=Mf2-${crypto.randomBytes(8).toString("base64url")}`);
fs.writeFileSync(path.join(root, ".env"), text);
console.log("Wrote .env with fresh secrets");
