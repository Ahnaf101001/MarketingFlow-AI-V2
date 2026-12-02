// The llama.cpp adapter against a real llama.cpp server (CPU, a 0.5B model, about 400 MB the first time):   npm run test:llamacpp
// It starts its own container on 127.0.0.1:18099 and removes it at the end. vLLM needs a bigger GPU: see tests/unit.test.js.
const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { execFileSync } = require("child_process");
const { adapterFor } = require("../src/ai/providers");
const NAME = "mf2-llama-test", URL_ = "http://127.0.0.1:18099";
const docker = (...a) => execFileSync("docker", a, { stdio: "pipe", env: { ...process.env, MSYS_NO_PATHCONV: "1" } }).toString();
const a = adapterFor({ kind: "llamacpp", baseUrl: URL_ });
const ask = (text, more = {}) => a.chat({ model: "x", messages: [{ role: "user", content: text }], temperature: 0, maxTokens: 80, timeoutMs: 120000, ...more });

before(async () => {
  try { docker("rm", "-f", NAME); } catch { /* it is not there */ }
  docker("run", "-d", "--name", NAME, "-p", "127.0.0.1:18099:8080", "-v", "mf2_llama_test:/root/.cache", "ghcr.io/ggml-org/llama.cpp:server", "-hf", "Qwen/Qwen2.5-0.5B-Instruct-GGUF:Q4_K_M", "-c", "4096", "--host", "0.0.0.0", "--jinja");
  for (let i = 0; i < 240; i++) { if (await fetch(`${URL_}/health`).then((r) => r.ok, () => false)) return; await new Promise((r) => setTimeout(r, 2000)); }
  throw new Error("the llama.cpp server did not start");
});
after(() => { try { docker("rm", "-f", NAME); } catch { /* gone */ } });

test("health lists the model", async () => { const h = await a.health(); assert.equal(h.ok, true); assert.match(h.models[0], /Qwen/); });
test("a schema is enforced, also against the instruction", async () => {
  const schema = { type: "object", properties: { colour: { type: "string", enum: ["red", "green"] }, n: { type: "number" } }, required: ["colour", "n"] };
  const r = await ask("Write a poem about the sea.", { schema });
  const d = JSON.parse(r.text);
  assert.ok(["red", "green"].includes(d.colour) && typeof d.n === "number");
  assert.ok(r.inputTokens > 0 && r.outputTokens > 0 && r.tokensPerSec > 0);
});
test("JSON mode and plain text", async () => { assert.ok(JSON.parse((await ask("Answer as JSON with the field a = 1", { json: true })).text)); assert.ok((await ask("Say hello")).text.length > 1); });
test("tools", async () => { const r = await ask("What is the weather in Dhaka? Use the tool.", { tools: [{ type: "function", function: { name: "weather", description: "Weather of a city", parameters: { type: "object", properties: { city: { type: "string" } }, required: ["city"] } } }] }); assert.equal(r.toolCalls[0].function.name, "weather"); assert.match(JSON.parse(r.toolCalls[0].function.arguments).city, /Dhaka/i); });
test("a server that is gone is reported as down", async () => { docker("stop", "-t", "1", NAME); assert.equal((await a.health()).ok, false); await assert.rejects(ask("x"), (e) => e.aiDown === true); });
