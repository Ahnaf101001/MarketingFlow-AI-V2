// Docker health check: the web server's /api/ready, or the worker's health page.
// Docker restarts a process that ended, not one that hangs. A process that takes the connection but gives no answer 12 times
// in a row (2 to 3 minutes) is ended here, so the restart policy brings it back. "Not ready" (503) and "refused" are not that:
// the database or Redis is away, or the process is just starting.
const fs = require("fs");
const http = require("http");

const FILE = "/tmp/mf-no-answer", LIMIT = 12;
const count = () => { try { return Number(fs.readFileSync(FILE, "utf8")) || 0; } catch { return 0; } };
function appPid() {
  for (const p of fs.readdirSync("/proc").filter((x) => /^\d+$/.test(x) && Number(x) !== process.pid)) {
    try { const cmd = fs.readFileSync(`/proc/${p}/cmdline`, "utf8").split("\0"); if (/(^|\/)node$/.test(cmd[0]) && /^(server|worker)\.js$/.test(cmd[1] || "")) return Number(p); } catch { /* it ended meanwhile */ }
  }
  return null;
}
function done(code, answered) {
  try {
    const n = answered ? 0 : count() + 1, pid = n >= LIMIT ? appPid() : null;
    fs.writeFileSync(FILE, String(pid ? 0 : n));
    if (pid > 1) process.kill(pid, "SIGKILL"); // 1 = no init in front of it: can't be ended from here
  } catch (e) { console.error(e.message); }
  process.exit(code);
}

const req = http.get({ host: "127.0.0.1", port: process.env.PORT || 3000, path: "/api/ready", timeout: 4000 }, (r) => done(r.statusCode === 200 ? 0 : 1, true));
req.on("timeout", () => done(1, false));
req.on("error", () => done(1, true));
