// The picture of a connected account. Facebook's picture links (scontent…fbcdn.net) are signed and expire after some days
// (then 403). A Facebook Page has a public picture address that always redirects to its current picture: that one is shown.
// Instagram has none: its saved link is shown, and the page hides the picture when it no longer loads (data-onerr="remove").
const { META } = require("../config");

const pictureOf = (a = {}) => {
  if (a.platform === "Facebook" && /^\d{5,}$/.test(String(a.pageId || a.accountId || ""))) return `https://graph.facebook.com/${META?.GRAPH_VERSION || "v23.0"}/${a.pageId || a.accountId}/picture?type=square`;
  return a.pictureUrl || null;
};

module.exports = { pictureOf };
