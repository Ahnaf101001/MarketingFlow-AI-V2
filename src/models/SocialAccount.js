// A connected Facebook Page or Instagram account. The token is encrypted (lib/crypto.js).
// An Instagram account works through its Facebook Page: it keeps a copy of the Page token and the Page id.
const { mongoose, Schema, newId, options } = require("./_base");

const socialAccountSchema = new Schema(
  {
    _id: { type: String, default: newId },
    organizationId: { type: String, required: true },
    platform: { type: String, required: true }, // Facebook | Instagram
    accountId: { type: String, required: true }, // Page id, or Instagram account id
    accountName: { type: String, required: true },
    pageId: { type: String, default: null }, // Instagram only: the Facebook Page it is linked to
    pictureUrl: { type: String, default: null },
    accessToken: { type: String, required: true, select: false },
    status: { type: String, default: "active" }, // active | needs_reconnect
    statusNote: { type: String, default: null },
    category: { type: String, default: "" },
    connectedBy: { type: String, default: "" },
    scopes: { type: [String], default: [] },
    capabilities: { type: Schema.Types.Mixed, default: {} }, // { publishing, comments, messaging, insights, ads, leads }: checked one by one
    health: { type: String, default: "Connected" }, // Connected | Action Required | Token Expired | Permission Missing | Restricted | Rate Limited | Provider Error | Disconnected
    lastSyncAt: { type: Date, default: null },
    lastError: { type: String, default: "" },
    webhooksOn: { type: Boolean, default: false }, // Page subscribed to messages + comments
    lastWebhookAt: { type: Date, default: null },
  },
  options
);
socialAccountSchema.index({ organizationId: 1, platform: 1, accountId: 1 }, { unique: true });
socialAccountSchema.index({ platform: 1, accountId: 1 }); // webhook lookup

module.exports = mongoose.model("SocialAccount", socialAccountSchema);
