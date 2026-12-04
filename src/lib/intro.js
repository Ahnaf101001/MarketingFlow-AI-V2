// The message the AI sends once at the start of a new chat: that an AI is answering, how to ask it
// (so it can answer and take the order), and how to reach a person ("মানুষ" hands the chat to the shop).
// {shop} = the shop's name, {product} = one of the shop's real products (so the examples fit the shop).
// It is sent only as the answer to a first message that is only a greeting, in the customer's language
// (Bangla, Banglish or English). A first message with a real question gets its answer, without this text.
const DEFAULT_INTRO = `আসসালামু আলাইকুম! আমি {shop}-এর AI সহকারী 🤖 যেকোনো সময় উত্তর দিই।

আমাকে এভাবে জিজ্ঞেস করতে পারেন:
💰 "{product}-এর দাম কত?"
📏 "কী কী সাইজ / কালার আছে?"
📷 "{product}-এর ছবি দেখান"
🛒 অর্ডার করতে: "{product} অর্ডার করব" লিখুন, তারপর আমি নাম, ফোন আর ঠিকানা জেনে নেব।

মানুষের সাথে কথা বলতে চাইলে শুধু "মানুষ" লিখুন 🙏`;

const DEFAULT_INTROS = {
  bn: DEFAULT_INTRO,
  banglish: `{hello} Ami {shop}-er AI assistant 🤖 je kono somoy uttor dei.

Ebhabe jiggesh korte paren:
💰 "{product} er dam koto?"
📏 "Ki ki size / color ache?"
📷 "{product} er chobi dekhan"
🛒 Order korte: "{product} order korbo" likhun, tarpor ami nam, phone ar thikana jene nibo.

Manusher sathe kotha bolte chaile shudhu "manush" likhun 🙏`,
  en: `{hello} I'm {shop}'s AI assistant 🤖 I answer any time.

You can ask me like this:
💰 "How much is {product}?"
📏 "Which sizes / colours do you have?"
📷 "Show me a photo of {product}"
🛒 To order: write "I want {product}", then I'll ask for your name, phone and address.

To talk to a person, just write "human" 🙏`,
};
const HELLO = { banglish: ["Hello!", "Walaikum assalam!"], en: ["Hello!", "Wa alaikum assalam!"] };

// A message of the AI that is this introduction (it is not part of the conversation the model reads)
const INTRO_MARK = /AI সহকারী|AI assistant/;
const isIntro = (m) => !!m && m.from === "ai" && INTRO_MARK.test(m.text || "");

// The shop's own text when it wrote one, else the built-in text in the customer's language
const introText = (ai = {}, lang = "bn", salam = false) => {
  const own = String(ai.introText || "").trim();
  if (own) return own;
  const t = DEFAULT_INTROS[lang] || DEFAULT_INTRO;
  return t.replace("{hello}", (HELLO[lang] || [])[salam ? 1 : 0] || "");
};
const fillIntro = (text, shopName, productName) => {
  const bn = /[ঀ-৿]/.test(text);
  return text
    .replace(/\{shop\}/g, shopName || (bn ? "আমাদের দোকান" : "our shop"))
    .replace(/\{product\}/g, productName || (bn ? "প্রোডাক্টটি" : "a product"));
};

module.exports = { DEFAULT_INTRO, DEFAULT_INTROS, introText, fillIntro, isIntro, INTRO_MARK };
