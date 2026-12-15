// Keeps the chat model and the embedding model in memory, so no customer waits while a model loads (10-40 s).
// The worker calls start(): right away, then every 2 minutes it asks Ollama what is loaded and loads what is missing
// (after a restart of Ollama, or when another model pushed it out). OLLAMA_KEEP_ALIVE=-1 (docker-compose.prod.yml)
// keeps them loaded once they are in.
const registry = require("./registry");

const EVERY_MS = 120e3;
let running = false;

async function warmOnce() {
  if (running) return [];
  running = true;
  const done = [];
  try {
    const [chat, embed] = await Promise.all([registry.candidates("support.reply", "chat"), registry.candidates("embed", "embed")]);
    // a route that passed the benchmark names its model; before that, the first model by priority (the one a benchmark
    // run tests: loading another one would push it out of the GPU in the middle of the run)
    const top = chat.route?.passed ? chat.models[0] : [...chat.models].sort((a, b) => (a.priority ?? 99) - (b.priority ?? 99))[0];
    for (const [m, isEmbed] of [[top, false], [embed.models[0], true]]) {
      if (!m?.adapter?.warm) continue; // only Ollama needs this; vLLM and llama.cpp keep their model loaded
      const loaded = await m.adapter.loaded().catch(() => null);
      if (!loaded || loaded.includes(m.name.replace(/:latest$/, ""))) continue;
      const started = Date.now();
      await m.adapter.warm({ model: m.name, embed: isEmbed, contextLength: m.contextLength })
        .then(() => { done.push(m.name); console.log(`AI warm-up: ${m.name} loaded in ${((Date.now() - started) / 1000).toFixed(1)} s`); })
        .catch((e) => console.warn(`AI warm-up: ${m.name}: ${e.message}`));
    }
  } catch (e) { console.warn("AI warm-up:", e.message); }
  finally { running = false; }
  return done;
}

// The photo reader (Tesseract OCR) is made ready too, so a customer's first photo is read in a second, not after loading
const warmOcr = () => Promise.resolve(require("../services/pictureText").warm()).catch(() => null);

function start() {
  if (process.env.AI_WARMUP === "off") return;
  setTimeout(() => { warmOnce(); warmOcr(); }, 5000).unref?.(); // after the registry found the models
  setInterval(() => { warmOnce(); warmOcr(); }, EVERY_MS).unref?.();
}

module.exports = { start, warmOnce };
