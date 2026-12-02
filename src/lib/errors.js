// fail(400, "message") creates an error whose message is shown to the user.
// fail(409, "message", "DOUBLE_ORDER") also sends a code, so the page can react (e.g. ask "create anyway?").
const fail = (status, message, code) => Object.assign(new Error(message), { status, ...(code ? { code } : {}) });

const later = require("./later");

// Wraps an async route so thrown errors become JSON responses. Slow answers go through lib/later.js.
const handle = (fn) => async (req, res, next, ...more) => {
  const stopWaiting = later.start(req, res);
  try {
    await fn(req, res, next, ...more);
  } catch (err) {
    if (res.headersSent && !res.later) { console.error(`${req.method} ${req.originalUrl}:`, err); return res.end(); }
    if (err.status) return res.status(err.status).json({ error: err.message, ...(typeof err.code === "string" ? { code: err.code } : {}) });
    if (err.code === 11000) return res.status(409).json({ error: "This already exists" });
    if (err.name === "ValidationError") return res.status(400).json({ error: err.message });
    if (err.name === "CastError") return res.status(400).json({ error: `"${err.path}" has a wrong value` }); // a letter in a number, a broken date…
    console.error(`${req.method} ${req.originalUrl}:`, err);
    res.status(500).json({ error: "Something went wrong on the server" });
  } finally { stopWaiting(); }
};

module.exports = { fail, handle };
