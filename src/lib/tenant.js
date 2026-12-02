// Tenant isolation (SRS FR-TEN-02, FR-TEN-03).
//   Layer 1: requireLogin opens a tenant context for the request:            runTenant(org, next)
//   Layer 2: a plugin on EVERY model (models/_base.js) adds organizationId to each query, and refuses
//            - a query for another shop while in a shop's context
//            - a query without a shop while in no context at all ("unscoped")
//   Layer 3: tests/e2e.test.js checks it for every address that reads data.
// Platform code that really works across shops (webhook lookup, login, Super Admin, schedules) says so: runSystem(fn).
const { AsyncLocalStorage } = require("async_hooks");
const { fail } = require("./errors");

const als = new AsyncLocalStorage();
// Mongoose queries are lazy: if fn returns a query (a thenable), it has to be started inside the context
const settle = (fn) => () => { const r = fn(); return r && typeof r.exec === "function" && typeof r.then === "function" ? r.exec() : r; };
const kept = () => { const s = als.getStore(); return s?.requestId ? { requestId: s.requestId } : {}; }; // the request's id stays in every log line
const runTenant = (org, fn, extra = {}) => als.run({ org: String(org), ...kept(), ...extra }, settle(fn));
const runSystem = (fn) => als.run({ system: true, actor: als.getStore()?.actor, ...kept() }, settle(fn));
const runRequest = (requestId, fn) => als.run({ requestId }, fn);
const context = () => als.getStore() || null;
const currentOrg = () => als.getStore()?.org || null;

// Express: the public routes that find the shop themselves (webhooks, login, website chat…)
const systemRoute = (req, res, next) => als.run({ system: true, ...kept() }, next);
// After multer (its callbacks can lose the context)
const tenantRoute = (req, res, next) => als.run({ org: req.org, actor: req.user, requestId: req.requestId }, next);

const QUERY_OPS = ["find", "findOne", "findOneAndUpdate", "findOneAndDelete", "findOneAndReplace", "updateOne", "updateMany", "deleteOne", "deleteMany", "countDocuments", "distinct", "replaceOne"];

function tenantPlugin(schema) {
  if (!schema.path("organizationId")) return;
  schema.pre(QUERY_OPS, { query: true, document: false }, function scopeQuery() {
    const ctx = als.getStore();
    if (ctx?.system) return;
    const asked = this.getFilter().organizationId;
    if (ctx?.org) {
      if (asked === undefined) this.where({ organizationId: ctx.org });
      else if (typeof asked === "object" && asked !== null) this.and([{ organizationId: ctx.org }]);
      else if (String(asked) !== ctx.org) throw fail(403, "Not allowed: this belongs to another workspace");
      return;
    }
    if (typeof asked !== "string") throw new Error(`Unscoped query on ${this.model.modelName}: add organizationId or use runTenant()/runSystem()`);
  });
  schema.pre("aggregate", function scopeAggregate() {
    const ctx = als.getStore();
    if (ctx?.system) return;
    const first = this.pipeline()[0]?.$match?.organizationId;
    if (ctx?.org) {
      if (typeof first === "string" && first !== ctx.org) throw fail(403, "Not allowed: this belongs to another workspace");
      if (first !== ctx.org) this.pipeline().unshift({ $match: { organizationId: ctx.org } });
      return;
    }
    if (typeof first !== "string") throw new Error(`Unscoped aggregate on ${this._model.modelName}`);
  });
  schema.pre("validate", function scopeSave() {
    const ctx = als.getStore();
    if (!ctx?.org) return;
    if (!this.organizationId) this.organizationId = ctx.org;
    else if (String(this.organizationId) !== ctx.org) throw fail(403, "Not allowed: this belongs to another workspace");
  });
  // a bulk write names the shop in every row, or it is refused
  schema.pre("bulkWrite", function scopeBulk(next, ops) {
    const ctx = als.getStore();
    for (const op of ops || []) {
      const x = op.updateOne || op.updateMany || op.deleteOne || op.deleteMany || op.replaceOne, asked = x ? x.filter?.organizationId : op.insertOne?.document?.organizationId;
      if (ctx?.system && !ctx.org) continue;
      if (typeof asked !== "string") return next(new Error("Unscoped bulk write: add organizationId to every row"));
      if (ctx?.org && asked !== ctx.org) return next(fail(403, "Not allowed: this belongs to another workspace"));
    }
    next();
  });
  schema.pre("insertMany", function scopeInsert(next, docs) {
    const ctx = als.getStore();
    if (ctx?.org) for (const d of [].concat(docs)) {
      if (!d.organizationId) d.organizationId = ctx.org;
      else if (String(d.organizationId) !== ctx.org) return next(fail(403, "Not allowed: this belongs to another workspace"));
    }
    next();
  });
}

module.exports = { runTenant, runSystem, runRequest, context, currentOrg, systemRoute, tenantRoute, tenantPlugin };
