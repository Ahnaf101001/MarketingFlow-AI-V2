// Small shared helpers for the DIT-AISA-SRS-001 layer.
const crypto = require("crypto");
const { fail } = require("../lib/errors");

const sha256 = (x) => crypto.createHash("sha256").update(typeof x === "string" ? x : JSON.stringify(x)).digest("hex");
// a stable key for one business operation: tenant + conversation + operation + revision (Section 8.5)
const opKey = (...parts) => sha256(parts.map((p) => String(p ?? "")).join("|")).slice(0, 40);
const isDup = (e) => e && (e.code === 11000 || /E11000/.test(String(e.message)));
const toolResult = (ok, data = null, code = ok ? "OK" : "ERROR", retryable = false) => ({ ok, data, code, retryable });

// Whole poisha from a taka amount or a poisha integer
function asPoisha(v, { allowNegative = false } = {}) {
  const n = Number(v);
  if (!Number.isSafeInteger(n)) throw fail(400, "Amounts are whole poisha (integers)", "INVALID_AMOUNT");
  if (!allowNegative && n < 0) throw fail(400, "The amount can't be below 0", "INVALID_AMOUNT");
  return n;
}

// Exact decimal maths on strings, so money never goes through floats (Section 11). Returns BigInt micro-units.
const SCALE = 9n;
function dec(s) {
  const t = String(s ?? "0").trim();
  if (!/^-?\d+(\.\d+)?$/.test(t)) throw fail(400, `Not a decimal number: ${t}`, "INVALID_DECIMAL");
  const neg = t.startsWith("-"), [i, f = ""] = t.replace("-", "").split(".");
  const v = BigInt(i) * 10n ** SCALE + BigInt((f + "000000000").slice(0, 9));
  return neg ? -v : v;
}
// customer charge in poisha = round-half-up[(provider USD × FX × (1 + markup) + fixed BDT surcharge) × 100] (+ tax rate on that)
function chargePoisha({ costUsd, fxRate, markup, fixedSurchargePoisha = 0, taxRate = "0" }) {
  const one = 10n ** SCALE;
  const usd = dec(costUsd), fx = dec(fxRate), mk = dec(markup), tax = dec(taxRate);
  // in poisha with 3×9 decimals: usd·fx·(1+mk)·100
  let v = usd * fx * (one + mk) * 100n; // scale 27
  v = v + BigInt(fixedSurchargePoisha) * one * one * one;
  v = (v * (one + tax)) / one; // still scale 27
  const unit = one * one * one;
  const whole = v / unit, rest = v % unit;
  return Number(rest * 2n >= unit ? whole + 1n : whole);
}

// One envelope for every /api/v1/aisa answer (Section 10): { ok, data, error, request_id }
function envelope(handler) {
  return async (req, res) => {
    try {
      const data = await handler(req, res);
      if (res.headersSent) return;
      res.status(res.statusCode && res.statusCode !== 200 ? res.statusCode : 200).json({ ok: true, data: data ?? null, error: null, request_id: req.requestId || null });
    } catch (e) {
      const status = e.status && e.status < 600 ? e.status : isDup(e) ? 409 : e.name === "ValidationError" ? 400 : 500;
      if (status >= 500) console.error(`${req.method} ${req.originalUrl}:`, e);
      res.status(status).json({
        ok: false, data: null, request_id: req.requestId || null,
        error: { code: e.code && typeof e.code === "string" ? e.code : isDup(e) ? "CONFLICT" : status === 400 ? "INVALID" : status >= 500 ? "SERVER_ERROR" : "ERROR", message: status >= 500 ? "Something went wrong on the server" : e.message, retryable: status >= 500 || status === 429, ...(e.fieldErrors ? { fieldErrors: e.fieldErrors } : {}) },
      });
    }
  };
}

// cursor pagination by (createdAt, _id): { items, nextCursor, asOf } (Section 10)
async function page(Model, filter, { limit, cursor, select } = {}) {
  const n = Math.min(Math.max(parseInt(limit, 10) || 25, 1), 100);
  const q = { ...filter };
  if (cursor) {
    let c; try { c = JSON.parse(Buffer.from(String(cursor), "base64url").toString()); } catch { throw fail(400, "The cursor is not valid", "INVALID_CURSOR"); }
    if (!c || typeof c.t !== "string" || typeof c.id !== "string") throw fail(400, "The cursor is not valid", "INVALID_CURSOR");
    q.$or = [{ createdAt: { $lt: new Date(c.t) } }, { createdAt: new Date(c.t), _id: { $lt: c.id } }];
  }
  let query = Model.find(q).sort({ createdAt: -1, _id: -1 }).limit(n + 1);
  if (select) query = query.select(select);
  const rows = await query.lean();
  const items = rows.slice(0, n), last = items[items.length - 1];
  return { items, nextCursor: rows.length > n && last ? Buffer.from(JSON.stringify({ t: new Date(last.createdAt).toISOString(), id: last._id })).toString("base64url") : null, asOf: new Date().toISOString() };
}

// Only the listed fields of a body are taken (DTO whitelist): anything else is refused
function pick(body, allowed, required = []) {
  const b = body && typeof body === "object" ? body : {};
  const extra = Object.keys(b).filter((k) => !allowed.includes(k));
  if (extra.length) throw Object.assign(fail(400, `Unexpected field: ${extra.join(", ")}`, "UNEXPECTED_FIELD"), { fieldErrors: Object.fromEntries(extra.map((k) => [k, "not allowed"])) });
  const missing = required.filter((k) => b[k] === undefined || b[k] === null || b[k] === "");
  if (missing.length) throw Object.assign(fail(400, `Required: ${missing.join(", ")}`, "REQUIRED"), { fieldErrors: Object.fromEntries(missing.map((k) => [k, "required"])) });
  return Object.fromEntries(Object.entries(b).filter(([k]) => allowed.includes(k)));
}

// FR-M01-02: a suspended (or ended) workspace can't start AI work; inbound events are still saved elsewhere
async function tenantActive(org) {
  const { runSystem } = require("../lib/tenant");
  const o = await runSystem(() => require("../models").Organization.findById(String(org)).select("suspended expiresAt graceDays").lean());
  return !!o && !require("../services/account").blockedReason(o);
}

module.exports = { tenantActive, sha256, opKey, isDup, toolResult, asPoisha, dec, chargePoisha, envelope, page, pick };
