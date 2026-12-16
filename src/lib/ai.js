// askAI(): what the older services call. It goes through the AI Gateway (src/ai/gateway.js) like everything else,
// and always returns parsed JSON, so prompts must ask for JSON.
const gateway = require("../ai/gateway");

// Is a self-hosted model answering? (from the last health check, no waiting)
const aiReady = () => gateway.ready("chat"); // whether a task may use it is decided by the benchmark gate in the gateway

async function askAI({ task = "support.reply", org, system, user, temperature, maxTokens, images = [], timeoutMs, ...rest }) {
  const r = await gateway.run({ task, org, system, user, schema: null, json: true, temperature, maxTokens, images, timeoutMs, ...rest });
  return r.data;
}

const aiOff = () => gateway.off(); // every model server switched off on purpose
module.exports = { askAI, aiReady, aiOff };
