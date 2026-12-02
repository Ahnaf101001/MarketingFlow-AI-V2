// Phone · More: your account and everything that isn't in the bottom bar (posts, comments, setup).
import { post } from "../api.js";
import { esc, onAction, confirmBox } from "../ui.js";
import { session } from "../app.js";
import { row, leadIcon, title } from "./kit.js";
import { drawAlertsBox } from "../alerts.js";
import { t } from "../i18n.js";

export async function render(root) {
  onAction(root, {
    logout: async () => { if (!(await confirmBox("Log out of MarketingFlow?", "Log out", false))) return; await post("/api/auth/logout"); location.reload(); },
  });
  const me = session.me || { user: { name: "" } };
  const link = (href, ic, tone, label, sub = "") => row({ href, lead: leadIcon(ic, tone), title: label, sub });

  root.innerHTML = `<div class="m-screen">
    <div class="m-profile">
      <span class="m-avatar">${esc((me.user.name || "?")[0].toUpperCase())}</span>
      <span class="m-main"><b>${esc(me.user.name)}</b><small>${esc(me.business || "")}${me.user.email ? ` · ${esc(me.user.email)}` : ""}</small></span>
    </div>

    <div class="alerts-box mt" id="alertsBox"></div>

    ${title("Shop")}
    <div class="m-list">
      ${link("#content", "content", "accent", "Posts", "Write with AI, publish to Facebook & Instagram")}
      ${link("#customers", "user", "green", "Customers", "Everyone who ordered, with their orders")}
      ${link("#comments", "comments", "blue", "Comments", "Replies to your post comments")}
    </div>

    ${title(t("Marketing"))}
    <div class="m-list">
      ${[["studio", "sparkle", "Studio"], ["library", "camera", "Library"], ["brand", "tag", "Brand"], ["ads", "overview", "Ads"], ["analytics", "overview", "Analytics"]].map(([p, i, l]) => link(`#${p}`, i, "accent", t(l))).join("")}
    </div>
    ${title(t("Operations"))}
    <div class="m-list">
      ${[["approvals", "check", "Approvals"], ["crm", "user", "CRM"], ["support", "chats", "Support"], ["stock", "box", "Inventory"], ["catalogue", "tag", "Catalogue"], ["fulfilment", "box", "Fulfilment"], ["returns", "back", "Returns"], ["payments", "orders", "Payments"], ["risk", "fraud", "Risk"]].map(([p, i, l]) => link(`#${p}`, i, "green", t(l))).join("")}
    </div>
    ${title(t("Workspace"))}
    <div class="m-list">
      ${[["security", "settings", "Security"], ["team", "user", "Team"], ["automation", "sparkle", "Automation"], ["billing", "orders", "Billing"], ["agency", "admin-customers", "Agency"], ["audit", "orders", "Audit"]].map(([p, i, l]) => link(`#${p}`, i, "grey", t(l))).join("")}
    </div>

    ${title("Setup")}
    <div class="m-list">
      ${link("#onboarding", "check", "accent", t("Start"))}
      ${link("#knowledge", "train", "purple", t("Knowledge"))}
      ${link("#health", "accounts", "blue", t("Connections"), "Health and permissions")}
      ${link("#policies", "settings", "grey", t("Policies"))}
      ${link("#accounts", "accounts", "blue", "Connections", "Facebook Page, Instagram and your website")}
      ${link("#train", "train", "purple", "AI Training", "Teach the AI what it didn't know")}
      ${link("#settings", "settings", "grey", "Settings", "AI, delivery fees, business, password")}
    </div>

    ${me.user.isAdmin ? `${title(t("Super admin"))}<div class="m-list">${link("#admin", "fraud", "green", t("Super admin"), "Customers, payments, plans, AI and settings")}</div>` : ""}

    <div class="m-list mt">${row({ action: "logout", lead: leadIcon("logout", "red"), title: "Log out", chevron: false, cls: "danger" })}</div>
    <p class="m-foot">MarketingFlow AI</p>
  </div>`;
  drawAlertsBox(root.querySelector("#alertsBox"));
}
