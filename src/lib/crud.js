// Simple lists (brands, suppliers, quick answers…): GET / POST / PUT / DELETE with a fixed list of fields.
//   crud(router, "/suppliers", Supplier, { fields: ["name", "phone"], required: ["name"], search: ["name"], before(doc, req) })
const { handle, fail } = require("./errors");
const { escapeRegex, pick } = require("./utils");

function crud(router, path, Model, { fields, required = [], search = [], sort = { createdAt: -1 }, limit = 300, before, after, filter, noDelete = false, canDelete, scope } = {}) {
  // scope(req) = extra conditions for every address (for example the person's branches)
  const own = (req) => ({ organizationId: req.org });
  const mine = async (req) => ({ ...own(req), ...(scope ? await scope(req) : {}) });
  router.get(path, handle(async (req, res) => {
    const q = { ...(await mine(req)), ...(filter ? filter(req) : {}) };
    if (req.query.q && search.length) { const re = new RegExp(escapeRegex(String(req.query.q)), "i"); q.$or = search.map((f) => ({ [f]: re })); }
    res.json(await Model.find(q).sort(sort).limit(limit).lean());
  }));
  const clean = (req) => {
    const data = pick(req.body, fields);
    for (const [k, v] of Object.entries(data)) {
      const type = Model.schema.path(k);
      if (type?.instance === "Array" && !Array.isArray(v) && type.caster?.instance === "String") data[k] = String(v || "").split(/\r?\n|,/).map((x) => x.trim()).filter(Boolean);
      else if (type?.instance === "Array" && v != null && !Array.isArray(v)) throw fail(400, `${k}: a list is needed`);
      if (v === "" && ["Date", "Number"].includes(type?.instance)) data[k] = type.instance === "Date" ? null : 0;
    }
    return data;
  };
  router.post(path, handle(async (req, res) => {
    const data = clean(req);
    for (const f of required) if (data[f] === undefined || data[f] === null || String(data[f]).trim() === "") throw fail(400, `Fill in: ${f}`);
    if (before) await before(data, req, null);
    const doc = await Model.create({ ...data, organizationId: req.org, createdBy: req.user.id });
    if (after) await after(doc, req);
    res.json(doc);
  }));
  const one = `${path === "/" ? "" : path}/:id`;
  router.put(one, handle(async (req, res) => {
    const doc = await Model.findOne({ _id: req.params.id, ...(await mine(req)) });
    if (!doc) throw fail(404, "Not found");
    const data = clean(req);
    for (const f of required) if (f in data && String(data[f] ?? "").trim() === "") throw fail(400, `Fill in: ${f}`);
    if (before) await before(data, req, doc);
    Object.assign(doc, data);
    for (const k of Object.keys(data)) if (Model.schema.path(k)?.instance === "Mixed") doc.markModified(k);
    await doc.save();
    if (after) await after(doc, req);
    res.json(doc);
  }));
  if (!noDelete) router.delete(one, handle(async (req, res) => {
    if (canDelete) await canDelete(req);
    const r = await Model.deleteOne({ _id: req.params.id, ...(await mine(req)) });
    if (!r.deletedCount) throw fail(404, "Not found");
    res.json({ ok: true });
  }));
}

module.exports = { crud };
