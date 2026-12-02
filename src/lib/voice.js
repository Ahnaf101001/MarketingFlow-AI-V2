// Voice messages -> text, so the AI can answer them like typed messages. A self-hosted speech model (capability "speech"
// in the model registry, e.g. a faster-whisper server) does it through the AI Gateway. None running = the customer is
// asked to type. The shop's product names help it spell them right.
const gateway = require("../ai/gateway");
const { currentOrg } = require("./tenant");

const MAX_BYTES = 20 * 1024 * 1024;
const voiceReady = () => gateway.ready("speech");
const SHOP_WORDS = "অর্ডার, দাম কত, ডেলিভারি চার্জ, সাইজ, কালার, স্টক আছে, ক্যাশ অন ডেলিভারি, বিকাশ, ঢাকা, ঠিকানা";

async function download(url) {
  const r = await fetch(url, { signal: AbortSignal.timeout(20000) });
  if (!r.ok) throw new Error(`Could not download the voice message (${r.status})`);
  return { bytes: Buffer.from(await r.arrayBuffer()), type: (r.headers.get("content-type") || "audio/mp4").split(";")[0] };
}

// url = the voice file from Facebook / Instagram; productNames = "Cotton Panjabi, Redmi 13…". Returns the words, or null.
async function transcribe(url, productNames = "", org = currentOrg()) {
  if (!voiceReady() || !url || !org) return null;
  const audio = await download(url);
  if (!audio.bytes.length || audio.bytes.length > MAX_BYTES) return null;
  const text = await gateway.transcribe(org, { ...audio, prompt: `${SHOP_WORDS}${productNames ? `, ${productNames}` : ""}`.slice(0, 600) });
  return text && text.length > 1 ? text.slice(0, 1500) : null;
}

module.exports = { transcribe, voiceReady };
