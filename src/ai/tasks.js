// Every AI task: which ability it needs, what it costs in credits, if it may be cached, and its prompt (version 1).
// Prompts are copied to the database on first start and are edited there as new versions (Super Admin → AI → Prompts).
const JSON_ONLY = "Answer with JSON only.";
const NO_INVENT = "Use ONLY the facts given. Never invent promotions, discounts, testimonials, endorsements, certifications, statistics, specifications, prices or customer results. If a needed fact is missing, put it in \"missing\" as a short question instead of guessing.";
const WRITER = `You are a marketing copywriter for small businesses in Bangladesh. Write in the requested language: "bn" = Bangla script, "en" = English, "banglish" = Bangla written in Latin letters mixed with English. Follow the brand voice. ${NO_INVENT}`;

const obj = (properties, required = Object.keys(properties)) => ({ type: "object", properties, required });
const S = { type: "string" }, N = { type: "number" }, B = { type: "boolean" };
const arr = (items, maxItems) => ({ type: "array", items, ...(maxItems ? { maxItems } : {}) });

const TASKS = {
  // ----- content (Engine 1) -----
  "content.caption": { cap: "generate", credits: 1, cache: 86400, family: "content", temperature: 0.8, maxTokens: 700, system: `${WRITER}\nWrite a social media post for the given platform. ${JSON_ONLY}`, schema: obj({ headline: S, caption: S, shortCopy: S, cta: S, hashtags: arr(S, 12), firstComment: S, missing: arr(S, 5) }) },
  "content.ad": { cap: "generate", credits: 2, cache: 86400, family: "content", temperature: 0.8, maxTokens: 900, system: `${WRITER}\nWrite 3 different Meta ad variants for an A/B test: different hooks, same facts. primaryText max 250 letters, headline max 40, description max 30. ${JSON_ONLY}`, schema: obj({ variants: arr(obj({ label: S, primaryText: S, headline: S, description: S, cta: S }), 4), landingCopy: S, missing: arr(S, 5) }) },
  "content.script": { cap: "generate", credits: 2, cache: 86400, family: "content", temperature: 0.8, maxTokens: 1100, system: `${WRITER}\nWrite a Reel / short video script: hook, scenes with shot suggestion and on-screen text, voice-over, closing CTA. ${JSON_ONLY}`, schema: obj({ hook: S, scenes: arr(obj({ seconds: N, shot: S, onScreen: S, voiceOver: S }), 8), cta: S, missing: arr(S, 5) }) },
  "content.product": { cap: "generate", credits: 1, cache: 86400, family: "content", temperature: 0.6, maxTokens: 600, system: `${WRITER}\nWrite a product description from the product facts. ${JSON_ONLY}`, schema: obj({ description: S, bullets: arr(S, 6), missing: arr(S, 5) }) },
  "content.rewrite": { cap: "generate", credits: 1, cache: 86400, family: "content", temperature: 0.6, maxTokens: 700, system: `${WRITER}\nRewrite the text as instructed (tone, length). Keep every fact the same. ${JSON_ONLY}`, schema: obj({ text: S }) },
  "content.translate": { cap: "generate", credits: 1, cache: 604800, family: "content", temperature: 0.2, maxTokens: 900, system: `Translate the text to the requested language ("bn" Bangla, "en" English, "banglish" Bangla in Latin letters). Keep names, prices and numbers exactly. ${JSON_ONLY}`, schema: obj({ text: S }) },
  "content.plan": { cap: "generate", credits: 3, cache: 3600, family: "content", temperature: 0.7, maxTokens: 1600, system: `${WRITER}\nMake a content calendar for the given days. Each idea: topic, hook, message, CTA, funnel stage (awareness, consideration, conversion, retention), format from the allowed list, pillar, creative direction. Don't repeat the recent topics. ${JSON_ONLY}`, schema: obj({ ideas: arr(obj({ day: N, topic: S, hook: S, message: S, cta: S, funnel: S, format: S, pillar: S, direction: S }), 12) }) },
  "content.strategy": { cap: "generate", credits: 3, cache: 3600, family: "content", temperature: 0.6, maxTokens: 1500, system: `${WRITER}\nWrite a short marketing strategy for human review: goals, target audience (real needs only, never sensitive or protected characteristics), pillars, channels, posting frequency, seasonal ideas, how to measure. ${JSON_ONLY}`, schema: obj({ summary: S, goals: arr(S, 5), audience: arr(S, 5), pillars: arr(S, 6), channels: arr(S, 5), frequency: S, seasonal: arr(S, 6), measures: arr(S, 5) }) },
  "content.sort": { cap: "generate", credits: 1, cache: 86400, family: "content", temperature: 0, maxTokens: 1200 },

  // ----- understanding -----
  "classify.intent": { cap: "classify", credits: 0, cache: 86400, family: "lead", temperature: 0, maxTokens: 120, system: `Classify a customer's comment or message to a shop in Bangladesh (Bangla, English or Banglish). The intent is what the person wants, the sentiment is separate: praise = compliments or love for the products (beautiful, nice, sundor, অসাধারণ, ❤️) without a question; complaint = something went wrong (late, broken, wrong item, bad quality); delivery = when or how a parcel arrives (kobe pabo, delivery charge, কবে পাবো); price = how much; availability = in stock, size or colour left; order = wants to buy now; lead = wants contact or more information to buy later; spam = links or unrelated selling; abuse = insults; generic = anything else. ${JSON_ONLY}`, schema: obj({ intent: { type: "string", enum: ["product_question", "price", "availability", "complaint", "praise", "spam", "abuse", "lead", "order", "delivery", "refund", "generic"] }, sentiment: { type: "string", enum: ["positive", "neutral", "negative"] }, language: { type: "string", enum: ["bn", "en", "banglish"] }, confidence: N }) },
  "lead.qualify": { cap: "classify", credits: 1, cache: 86400, family: "lead", temperature: 0, maxTokens: 250, system: `Classify a sales lead by what the person wrote. hot = wants to buy now or today, asks how to pay or offers an advance payment (bkash advance, ajke nibo); warm = interested, asks questions; cold = only looking, unclear, or not now; invalid = spam, gibberish, a test or fake entry (xyz, test, 123, fake). Explain in one short sentence. ${JSON_ONLY}`, schema: obj({ intent: { type: "string", enum: ["hot", "warm", "cold", "invalid"] }, summary: S, reason: S, confidence: N }) },

  // ----- customer conversation (Engine 2) -----
  "support.reply": { cap: "chat", credits: 1, cache: 900, family: "support", temperature: 0.3, maxTokens: 800 },
  "support.suggest": { cap: "chat", credits: 1, cache: 0, family: "support", temperature: 0.4, maxTokens: 600 },
  "support.summary": { cap: "chat", credits: 1, cache: 900, family: "support", temperature: 0.2, maxTokens: 250, system: `Summarise a customer conversation for the staff member who takes it over: what the customer wants, what was promised, what is still open. 2-3 sentences in English. ${JSON_ONLY}`, schema: obj({ summary: S, wants: S }) },
  "knowledge.extract": { cap: "generate", credits: 1, cache: 86400, family: "support", temperature: 0.1, maxTokens: 900 },
  // n8n agent nodes, through /internal/ai/v1. lookup = what to search with the agent's tool; the answer is always JSON, so
  // a model that thinks aloud can't send its thoughts to a customer
  "agent.chat": { cap: "chat", credits: 1, cache: 0, family: "support", temperature: 0.3, maxTokens: 400, agentSchema: obj({ lookup: S, reply: S, needsHuman: B }) },

  // ----- explaining numbers that code calculated -----
  "report.narrative": { cap: "generate", credits: 1, cache: 3600, family: "analysis", temperature: 0.3, maxTokens: 500, system: `Explain a marketing or sales report to a small business owner in plain words. Use only the numbers given, exactly as given, with their units. Never calculate, divide or estimate a number, never check the arithmetic, and never mention industry averages, benchmarks or numbers that are not in the data. Mention the caveats. 4-6 sentences. ${JSON_ONLY}`, schema: obj({ summary: S, highlights: arr(S, 4), caveats: arr(S, 4) }) },
  "ads.explain": { cap: "generate", credits: 1, cache: 3600, family: "analysis", temperature: 0.3, maxTokens: 350, system: `Explain one advertising finding to the advertiser: what the numbers show, why it may matter, what to try. Use only the numbers given, exactly as written; never calculate or recalculate anything and never mention industry averages, benchmarks or other numbers. Each number you write must be in NUMBERS. It is a possibility, not proof. 2-3 sentences. ${JSON_ONLY}`, schema: obj({ text: S }) },
  "competitor.summary": { cap: "generate", credits: 2, cache: 86400, family: "analysis", temperature: 0.4, maxTokens: 600, system: `Summarise public information about a competitor for a shop owner: themes, offers, gaps, and how to be different. Never copy their wording, creative or trademarks. ${JSON_ONLY}`, schema: obj({ summary: S, themes: arr(S, 5), opportunities: arr(S, 5) }) },

  embed: { cap: "embed", credits: 0, cache: 0, family: "support" },
  vision: { cap: "vision", credits: 1, cache: 0, family: "support", temperature: 0.1, maxTokens: 500 },
  speech: { cap: "speech", credits: 1, cache: 0, family: "support" },
};

module.exports = { TASKS, obj, arr, S, N, B };
