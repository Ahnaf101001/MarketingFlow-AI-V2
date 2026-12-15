// Roles and permissions (SRS 3, FR-ROLE-01, FR-ROLE-02).
//   PERMISSIONS  the catalogue custom roles are built from
//   ROLES        the built-in roles
//   POLICY       which permission every /api path needs: [path start, to read, to change]. Not in the list = owner only.
const { fail } = require("../lib/errors");

const MODULES = {
  overview: ["view"], catalogue: ["view", "edit", "delete"], inventory: ["view", "edit"], orders: ["view", "edit", "approve"], customers: ["view", "edit"],
  inbox: ["view", "reply", "assign"], tickets: ["view", "edit"], comments: ["view", "reply"], brand: ["view", "edit"], content: ["view", "edit", "publish", "approve"],
  media: ["view", "edit", "approve"], ads: ["view", "edit", "approve"], budget: ["view", "edit"], experiments: ["view", "edit"], leads: ["view", "edit"],
  analytics: ["view", "export"], competitors: ["view", "edit"], knowledge: ["view", "edit", "approve"], payments: ["view", "edit", "refund"],
  fulfilment: ["view", "edit"], returns: ["view", "edit", "inspect"], risk: ["view", "review"], regulated: ["approve"], settings: ["view", "edit"],
  users: ["view", "edit"], accounts: ["view", "edit"], agency: ["view", "edit"], billing: ["view", "edit"], audit: ["view"], automation: ["view", "edit"],
  data: ["export", "delete"], ai: ["use"],
};
const PERMISSIONS = Object.entries(MODULES).flatMap(([m, actions]) => actions.map((a) => `${m}.${a}`));

const ROLES = {
  owner: { name: "Tenant Owner", permissions: ["*"] },
  marketing_admin: { name: "Marketing Admin", permissions: ["overview.*", "accounts.*", "brand.*", "content.*", "media.*", "comments.*", "ads.*", "budget.*", "experiments.*", "leads.*", "analytics.*", "competitors.*", "ai.use", "catalogue.view", "knowledge.view", "automation.view"] },
  marketing_manager: { name: "Marketing Manager", permissions: ["overview.*", "accounts.view", "brand.*", "content.*", "media.view", "media.edit", "comments.view", "ads.view", "ads.edit", "budget.view", "experiments.*", "leads.view", "analytics.*", "competitors.*", "ai.use", "catalogue.view"] },
  content_creator: { name: "Content Creator", permissions: ["overview.view", "brand.view", "content.view", "content.edit", "media.view", "media.edit", "catalogue.view", "ai.use"] },
  designer: { name: "Designer", permissions: ["overview.view", "brand.view", "content.view", "media.*", "catalogue.view"] },
  social_manager: { name: "Social Media Manager", permissions: ["overview.view", "accounts.view", "brand.view", "content.view", "content.edit", "content.publish", "media.view", "comments.*", "inbox.view", "analytics.view", "ai.use"] },
  ads_specialist: { name: "Ads Specialist", permissions: ["overview.view", "accounts.view", "brand.view", "ads.view", "ads.edit", "budget.*", "experiments.*", "leads.view", "analytics.*", "media.view", "content.view", "ai.use"] },
  approver: { name: "Approver / Brand Owner", permissions: ["overview.view", "brand.view", "content.view", "content.approve", "media.view", "media.approve", "ads.view", "ads.approve", "budget.view", "analytics.view"] },
  sales_executive: { name: "Sales Executive", permissions: ["overview.view", "leads.*", "customers.*", "inbox.view", "inbox.reply", "orders.view", "orders.edit", "catalogue.view", "inventory.view", "ai.use"] },
  support_agent: { name: "Support Agent", permissions: ["overview.view", "inbox.view", "inbox.reply", "tickets.*", "comments.*", "customers.view", "orders.view", "returns.view", "returns.edit", "catalogue.view", "knowledge.view", "ai.use"] },
  supervisor: { name: "Supervisor", permissions: ["overview.view", "inbox.*", "tickets.*", "comments.*", "customers.*", "orders.view", "orders.edit", "returns.view", "knowledge.*", "analytics.view", "ai.use"] },
  catalogue_manager: { name: "Catalogue Manager", permissions: ["overview.view", "catalogue.*", "inventory.view", "knowledge.view", "ai.use"] },
  inventory_manager: { name: "Inventory Manager", permissions: ["overview.view", "inventory.*", "catalogue.view", "orders.view", "returns.view", "returns.inspect"] },
  finance_officer: { name: "Finance Officer", permissions: ["overview.view", "payments.*", "orders.view", "returns.view", "analytics.*", "billing.view"] },
  fulfilment_officer: { name: "Fulfilment Officer", permissions: ["overview.view", "fulfilment.*", "orders.view", "orders.edit", "returns.*", "inventory.view"] },
  risk_reviewer: { name: "Risk Reviewer", permissions: ["overview.view", "risk.*", "orders.view", "customers.view"] },
  regulated_approver: { name: "Regulated-product Approver (e.g. Pharmacist)", permissions: ["overview.view", "regulated.approve", "orders.view", "catalogue.view", "inbox.view"] },
  analyst: { name: "Analyst", permissions: ["overview.view", "analytics.*", "ads.view", "budget.view", "orders.view", "leads.view", "experiments.view"] },
  agency_manager: { name: "Agency Account Manager", permissions: ["overview.*", "accounts.view", "brand.*", "content.*", "media.*", "comments.*", "ads.view", "ads.edit", "budget.view", "experiments.*", "leads.view", "analytics.*", "competitors.*", "ai.use", "agency.view", "catalogue.view"] },
  client_reviewer: { name: "Client Reviewer", permissions: ["overview.view", "content.view", "content.approve", "media.view", "ads.view", "ads.approve", "analytics.view"] },
};

// ["orders.*"] -> ["orders.view", "orders.edit", …]
const expand = (list) => (list || []).flatMap((p) => (p === "*" ? PERMISSIONS : p.endsWith(".*") ? (MODULES[p.slice(0, -2)] || []).map((a) => `${p.slice(0, -2)}.${a}`) : [p]));

// "orders.*" and "*" cover everything below them
function allows(granted, wanted) {
  if (!wanted) return true;
  const [module] = wanted.split(".");
  return granted.some((g) => g === "*" || g === wanted || g === `${module}.*`);
}

// [path under /api, permission to read, permission to change]. "any" = every member. First match wins.
const POLICY = [
  ["/notifications", "any", "any"], ["/push", "any", "any"], ["/workspaces", "any", "any"], ["/approvals", "any", "any"], ["/me", "any", "any"],
  ["/overview", "overview.view", "overview.view"],
  ["/products", "catalogue.view", "catalogue.edit"], ["/commerce/products", "catalogue.view", "catalogue.edit"], ["/catalogue", "catalogue.view", "catalogue.edit"], ["/media", "media.view", "media.edit"],
  ["/regulated", "orders.view", "regulated.approve"],
  ["/inventory", "inventory.view", "inventory.edit"],
  ["/orders", "orders.view", "orders.edit"], ["/customers", "customers.view", "customers.edit"], ["/crm", "customers.view", "customers.edit"], ["/leads", "leads.view", "leads.edit"],
  ["/inbox", "inbox.view", "inbox.reply"], ["/support", "inbox.view", "tickets.edit"], ["/comments", "comments.view", "comments.reply"],
  ["/brand", "brand.view", "brand.edit"], ["/marketing", "content.view", "content.edit"], ["/content", "content.view", "content.edit"], ["/creative", "media.view", "media.edit"],
  ["/ads", "ads.view", "ads.edit"], ["/budget", "budget.view", "budget.edit"], ["/experiments", "experiments.view", "experiments.edit"],
  ["/analytics", "analytics.view", "analytics.export"], ["/competitors", "competitors.view", "competitors.edit"],
  ["/knowledge", "knowledge.view", "knowledge.edit"], ["/learn", "knowledge.view", "knowledge.edit"],
  ["/payments", "payments.view", "payments.edit"], ["/fulfilment", "fulfilment.view", "fulfilment.edit"], ["/returns", "returns.view", "returns.edit"], ["/risk", "risk.view", "risk.review"],
  ["/accounts", "accounts.view", "accounts.edit"], ["/store", "settings.view", "settings.edit"], ["/settings", "settings.view", "settings.edit"], ["/onboarding", "settings.view", "settings.edit"],
  ["/team", "users.view", "users.edit"], ["/agency", "agency.view", "agency.edit"], ["/billing", "billing.view", "billing.edit"], ["/audit", "audit.view", "audit.view"],
  ["/automation", "automation.view", "automation.edit"], ["/governance", "data.export", "data.delete"], ["/ai", "ai.use", "ai.use"],
  ["/aisa", "any", "any"], // DIT-AISA-SRS-001: every route checks its own permission (routes/aisa.js need())
  ["/later", "any", "any"], // only the person who asked
  ["/admin", "any", "any"], // requireAdmin decides
];
// One shared path with a stricter need than its group
const SPECIAL = [
  ["POST", /^\/inbox\/[^/]+\/assign$/, "inbox.assign"], ["POST", /^\/knowledge\/items\/[^/]+\/(approve|reject)$/, "knowledge.approve"], ["POST", /^\/knowledge\/conflicts\//, "knowledge.approve"],
  ["POST", /^\/payments\/refunds\/[^/]+\/(approve|reject)$/, "payments.refund"], ["POST", /^\/returns\/[^/]+\/inspect$/, "returns.inspect"],
  ["POST", /^\/creative\/assets\/[^/]+\/approval$/, "media.approve"], ["POST", /^\/content\/[^/]+\/publish$/, "content.publish"],
  ["POST", /^\/content\/posts\/(bulk)/, "content.publish"], ["POST", /^\/ai\/assist$/, "ai.use"], ["GET", /^\/analytics\/.*export/, "analytics.export"],
  ["POST", /^\/products\/[^/]+\/adjust$/, "inventory.edit"], ["DELETE", /^\/products\/archived$/, "catalogue.delete"], ["POST", /^\/orders\/quote$/, "orders.view"], ["POST", /^\/inbox\/simulate$/, "inbox.reply"],
];

// Express finds routes without looking at upper / lower case, so the policy doesn't either
function permissionFor(method, path) {
  path = path.toLowerCase();
  const special = SPECIAL.find(([m, re]) => m === method && re.test(path));
  if (special) return special[2];
  const row = POLICY.find(([start]) => path === start || path.startsWith(start + "/"));
  if (!row) return null; // owner only
  return method === "GET" || method === "HEAD" ? row[1] : row[2];
}

// Express: runs after requireLogin for every /api call
function enforcePolicy(req, res, next) {
  const path = req.path.replace(/\/+$/, "") || "/";
  const need = permissionFor(req.method, path);
  if (need === "any" || (need && allows(req.perms, need)) || (!need && allows(req.perms, "*"))) return next();
  res.status(403).json({ error: "Your role doesn't allow this", code: "NO_PERMISSION", need });
}

const can = (req, permission) => allows(req.perms || [], permission);
function need(req, permission) { if (!can(req, permission)) throw fail(403, "Your role doesn't allow this", "NO_PERMISSION"); }

// Asset- and branch-level rights (FR-ROLE-01). An empty list on the membership means "all".
function needAsset(req, assetId) {
  if (req.assetIds?.length && !req.assetIds.includes(String(assetId))) throw fail(403, "You don't have access to this account", "NO_ASSET");
}
function needBranch(req, branchId) {
  if (branchId && req.branchIds?.length && !req.branchIds.includes(String(branchId))) throw fail(403, "You don't have access to this branch", "NO_BRANCH");
}
const branchFilter = (req) => (req.branchIds?.length ? { branchId: { $in: [...req.branchIds, null] } } : {});

// The locations of the person's branches (a location without a branch belongs to everybody). null = no limit.
async function branchWarehouses(req) {
  if (!req.branchIds?.length) return null;
  return require("../models").Warehouse.distinct("_id", { organizationId: req.org, ...branchFilter(req) });
}
async function needWarehouse(req, warehouseId) {
  const mine = await branchWarehouses(req);
  if (mine && !mine.includes(String(warehouseId))) throw fail(403, warehouseId ? "You don't have access to this location" : "Choose a location of your branch", "NO_BRANCH");
}
// router.param("id", branchOf("Payment")): one record of another branch is refused, whatever is asked about it
const branchOf = (...names) => async (req, res, next, id) => {
  try {
    if (req.branchIds?.length) for (const n of names) { const row = await require("../models")[n].findOne({ _id: id, organizationId: req.org }).select("branchId").lean(); if (row) needBranch(req, row.branchId); }
    next();
  } catch (e) { e.status ? res.status(e.status).json({ error: e.message, code: e.code }) : next(e); }
};
const needOrder = async (req, orderId) => { if (req.branchIds?.length && orderId) needBranch(req, (await require("../models").Order.findOne({ _id: String(orderId), organizationId: req.org }).select("branchId").lean())?.branchId); };

module.exports = { branchWarehouses, needWarehouse, branchOf, needOrder, PERMISSIONS, MODULES, ROLES, expand, allows, permissionFor, enforcePolicy, can, need, needAsset, needBranch, branchFilter };
