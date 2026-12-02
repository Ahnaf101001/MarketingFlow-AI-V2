// Slow answers (the self-hosted AI may write for minutes, a tunnel or proxy cuts a request after about 100 seconds).
// The dashboard sends "X-Later: 1" with a POST. If there is no answer after 25 seconds it gets 202 { later: id }, the work
// goes on, and the dashboard asks GET /api/later/<id> until the real answer (or error) is there. Other callers just wait.
const crypto = require("crypto");

const WAIT = 25e3, BEAT = 20e3, KEEP = 600; // a finished answer waits 10 minutes
const memory = new Map(); // without Redis
const redis = () => require("../platform/queue").redis;
async function put(key, value, seconds) {
  if (redis()) return redis().set(key, JSON.stringify(value), "EX", seconds);
  memory.set(key, { value, until: Date.now() + seconds * 1000 });
  for (const [k, v] of memory) if (v.until < Date.now()) memory.delete(k);
}
async function read(key) {
  if (redis()) return JSON.parse((await redis().get(key)) || "null");
  const v = memory.get(key);
  return v && v.until > Date.now() ? v.value : null;
}
// only the same person in the same workspace can read it
const keyOf = (req, id) => `mf2:later:${req.org}:${req.user.id}:${id}`;
const quiet = (p) => p.catch((e) => console.error("later:", e.message));

function start(req, res, wait = WAIT) {
  if (req.method !== "POST" || !req.user || !req.org || !req.headers?.["x-later"]) return () => {};
  let beat;
  const timer = setTimeout(async () => {
    const id = crypto.randomBytes(12).toString("hex"), key = keyOf(req, id);
    try { await put(key, { working: true }, 60); } catch { return; } // can't keep it: answer the normal way
    if (res.headersSent) return;
    let code = res.statusCode || 200; // res.status(201).json(await …): 201 was set before the wait
    res.status(202).json({ later: id });
    res.later = true;
    beat = setInterval(() => quiet(put(key, { working: true }, 60)), BEAT); // stops with the server: then the answer is lost
    // res.json(await …) picked Express's own json before the wait: it hands its text to send
    const text = (body) => { try { return done(typeof body === "string" ? JSON.parse(body) : body); } catch { return done(body); } };
    const done = (body) => { clearInterval(beat); quiet(put(key, { code, body: body ?? {} }, KEEP)); return res; };
    Object.assign(res, { status: (c) => { code = c; return res; }, json: done, send: text, end: text, setHeader: () => res, set: () => res });
  }, wait);
  return () => { clearTimeout(timer); clearInterval(beat); };
}

async function answer(req, res) {
  const id = String(req.params.id);
  const v = /^[0-9a-f]{24}$/.test(id) ? await read(keyOf(req, id)) : null;
  if (!v) return res.status(410).json({ error: "The answer got lost (the server restarted). Please try again." });
  if (v.working) return res.status(202).json({ later: id });
  res.status(v.code).json(v.body);
}

module.exports = { start, answer };
