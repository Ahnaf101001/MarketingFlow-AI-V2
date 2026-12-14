// MarketingFlow AI native runtime (no Docker): keeps ONE service running and restarts it when it stops.
//   node scripts/native/launch.js <redis|n8n|web|worker|ngrok>
// The supervisor (scripts/native/supervisor.ps1, every minute) starts one launcher per service, hidden. Secrets come
// from .env.native here, never on a command line. Output: <Runtime>/logs/<service>.log (rotated at 10 MB).
// <Runtime> = MF_RUNTIME or the folder "Runtime" next to the repository.
const fs = require("fs");
const path = require("path");
const { spawn } = require("child_process");
const dotenv = require("dotenv");

const ROOT = path.resolve(__dirname, "..", "..");
const RUNTIME = path.resolve(process.env.MF_RUNTIME || path.join(ROOT, "..", "Runtime"));
const NAME = process.argv[2];
const env = { ...process.env, ...dotenv.parse(fs.readFileSync(path.join(ROOT, ".env.native"))) };
const node = process.execPath;
const cyg = (p) => "/cygdrive/" + p[0].toLowerCase() + p.slice(2).replace(/\\/g, "/"); // the Redis build wants this form

const SERVICES = {
  redis: () => ({ cmd: path.join(RUNTIME, "bin", "redis", "redis-server.exe"), args: [cyg(path.join(RUNTIME, "bin", "redis", "marketingflow.conf"))], cwd: path.join(RUNTIME, "bin", "redis") }),
  web: () => ({ cmd: node, args: ["server.js"], cwd: ROOT, extra: { MF_ENV_FILE: ".env.native", JOBS: "off", LOG_FORMAT: "text" } }),
  // its own health port: PORT in .env.native is the web server's (a variable set here wins over the file)
  worker: () => ({ cmd: node, args: ["worker.js"], cwd: ROOT, extra: { MF_ENV_FILE: ".env.native", LOG_FORMAT: "text", PORT: "3102" } }),
  n8n: () => ({
    cmd: node,
    args: [path.join(RUNTIME, "bin", "n8n", "node_modules", "n8n", "bin", "n8n"), "start"],
    cwd: path.join(RUNTIME, "n8n-data"),
    extra: {
      N8N_USER_FOLDER: path.join(RUNTIME, "n8n-data"),
      N8N_PORT: "5678", N8N_LISTEN_ADDRESS: "127.0.0.1", N8N_HOST: "localhost", N8N_PROTOCOL: "http",
      WEBHOOK_URL: "http://127.0.0.1:5678/", N8N_EDITOR_BASE_URL: "http://localhost:5678/",
      N8N_ENCRYPTION_KEY: env.N8N_ENCRYPTION_KEY, N8N_SECURE_COOKIE: "false",
      GENERIC_TIMEZONE: "Asia/Dhaka", TZ: "Asia/Dhaka",
      EXECUTIONS_DATA_PRUNE: "true", EXECUTIONS_DATA_MAX_AGE: "168",
      N8N_DIAGNOSTICS_ENABLED: "false", N8N_VERSION_NOTIFICATIONS_ENABLED: "false", N8N_PERSONALIZATION_ENABLED: "false",
      DB_SQLITE_POOL_SIZE: "2", N8N_RUNNERS_ENABLED: "true", N8N_BLOCK_ENV_ACCESS_IN_NODE: "true",
    },
  }),
  ngrok: () => ({
    cmd: path.join(RUNTIME, "bin", "ngrok", "ngrok.exe"),
    args: ["http", "127.0.0.1:3100", "--url", `https://${env.NGROK_DOMAIN}`, "--log", "stdout", "--log-format", "logfmt"],
    cwd: path.join(RUNTIME, "bin", "ngrok"),
    extra: { NGROK_AUTHTOKEN: env.NGROK_AUTHTOKEN },
  }),
};
if (!SERVICES[NAME]) { console.error(`usage: node scripts/native/launch.js <${Object.keys(SERVICES).join("|")}>`); process.exit(2); }

const runDir = path.join(RUNTIME, "run"), logDir = path.join(RUNTIME, "logs");
fs.mkdirSync(runDir, { recursive: true }); fs.mkdirSync(logDir, { recursive: true });
const pidFile = path.join(runDir, `${NAME}.pid`), logFile = path.join(logDir, `${NAME}.log`);

// one launcher per service
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
const old = Number((fs.existsSync(pidFile) && fs.readFileSync(pidFile, "utf8")) || 0);
if (old && old !== process.pid && alive(old)) process.exit(0);
fs.writeFileSync(pidFile, String(process.pid));

function log(text) {
  try { if (fs.statSync(logFile).size > 10e6) fs.renameSync(logFile, logFile + ".1"); } catch { /* no log yet */ }
  fs.appendFileSync(logFile, text);
}
const stamp = () => new Date().toISOString();

let child = null, stopping = false, delay = 1000;
function start() {
  const s = SERVICES[NAME](), started = Date.now();
  // .env.native itself is never passed on: web/worker read it themselves, n8n and ngrok get only their own settings
  const childEnv = { ...process.env, ...(s.extra || {}) };
  log(`\n${stamp()} [launcher] starting ${NAME}\n`);
  child = spawn(s.cmd, s.args, { cwd: s.cwd, env: childEnv, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
  fs.writeFileSync(path.join(runDir, `${NAME}.child.pid`), String(child.pid || ""));
  child.stdout.on("data", (d) => log(d.toString()));
  child.stderr.on("data", (d) => log(d.toString()));
  child.on("error", (e) => log(`${stamp()} [launcher] ${NAME} could not start: ${e.message}\n`));
  child.on("exit", (code, sig) => {
    child = null;
    if (stopping) return;
    delay = Date.now() - started > 60e3 ? 1000 : Math.min(delay * 2, 60e3); // ran a minute: back to a fast restart
    log(`${stamp()} [launcher] ${NAME} stopped (${sig || code}); again in ${delay / 1000} s\n`);
    setTimeout(start, delay);
  });
}
function stop() {
  stopping = true;
  if (child) { try { process.kill(child.pid); } catch { /* gone */ } }
  try { if (Number(fs.readFileSync(pidFile, "utf8")) === process.pid) fs.rmSync(pidFile); } catch { /* gone */ }
  setTimeout(() => process.exit(0), 3000).unref();
}
process.on("SIGINT", stop); process.on("SIGTERM", stop);
start();
