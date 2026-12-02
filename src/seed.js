// First filling of the platform data (safe on every start): taxonomy, plans, AI registry, workflows, the Super Admin.
const { User, Organization } = require("./models");
const { SUPER_ADMIN_EMAILS, SEED_ADMIN_PASSWORD, DEFAULT_TENANT } = require("./config");
const { hashPassword } = require("./lib/crypto");
const { runSystem, runTenant } = require("./lib/tenant");

async function seedAll() {
  await require("./migrate").migrate().catch((e) => console.error("migration:", e.message));
  await require("./services/taxonomy").seed();
  await require("./ai/credits").seedPlans();
  await require("./ai/registry").seed();
  await require("./platform/events").seed();
  // The Super Admin from .env, only on a fresh installation
  const email = SUPER_ADMIN_EMAILS[0];
  if (email && SEED_ADMIN_PASSWORD && !(await runSystem(() => User.exists({})))) {
    await runSystem(async () => {
      await Organization.updateOne({ _id: DEFAULT_TENANT }, { $set: { name: "MarketingFlow", plan: "agency" } }, { upsert: true });
      await User.create({ organizationId: DEFAULT_TENANT, name: "Super Admin", email, passwordHash: await hashPassword(SEED_ADMIN_PASSWORD) });
    });
    await runTenant(DEFAULT_TENANT, () => require("./services/taxonomy").startingData(DEFAULT_TENANT, "MarketingFlow", "SaaS"));
    console.log(`🌱 Super Admin created: ${email} (password: SEED_ADMIN_PASSWORD in .env). Turn on two-step login after the first login.`);
  }
}

module.exports = { seedAll };
