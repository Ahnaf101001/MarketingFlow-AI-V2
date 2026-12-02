// Pictures of the demo data, drawn here as SVG and rendered to PNG by our own Chromium (src/services/creative.js).
// No image AI and no stock photos (FR-MKT-CRE-01, SRS 11.9). People are drawn, not real.
const creative = require("../src/services/creative");

const NAMED = { White: "#f5f3ee", Black: "#26282e", Blue: "#2f6db5", Red: "#b3202e", Green: "#1f7a4d", Beige: "#d8c3a0", Pink: "#e5709a", Teal: "#5fb3a8" };
const mix = (hex, by) => "#" + [1, 3, 5].map((i) => Math.max(0, Math.min(255, parseInt(hex.slice(i, i + 2), 16) + by)).toString(16).padStart(2, "0")).join("");
const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);
const FONT = 'font-family="Noto Sans Bengali, Noto Sans, sans-serif"';

// Shared paint of one colour: cloth shading, soft shadow, patterns
const defs = (c, id) => `<defs>
  <linearGradient id="cl${id}" x1="0" x2="1"><stop offset="0" stop-color="${mix(c, -38)}"/><stop offset=".3" stop-color="${mix(c, 10)}"/><stop offset=".55" stop-color="${mix(c, 26)}"/><stop offset=".8" stop-color="${c}"/><stop offset="1" stop-color="${mix(c, -46)}"/></linearGradient>
  <linearGradient id="dn${id}" x1="0" x2="0" y1="0" y2="1"><stop offset="0" stop-color="#ffffff" stop-opacity=".16"/><stop offset="1" stop-color="#000000" stop-opacity=".2"/></linearGradient>
  <filter id="sh${id}" x="-20%" y="-20%" width="140%" height="140%"><feDropShadow dx="0" dy="16" stdDeviation="16" flood-color="#2b2118" flood-opacity=".28"/></filter>
  <pattern id="bt${id}" width="46" height="46" patternUnits="userSpaceOnUse"><path d="M23 6 l6 10 l11 1 l-8 8 l3 11 l-12 -6 l-12 6 l3 -11 l-8 -8 l11 -1z" fill="#ffe9a8" opacity=".85"/></pattern>
  <pattern id="fl${id}" width="84" height="84" patternUnits="userSpaceOnUse"><g fill="#ffffff" opacity=".75"><circle cx="20" cy="14" r="7"/><circle cx="32" cy="24" r="7"/><circle cx="20" cy="34" r="7"/><circle cx="8" cy="24" r="7"/><circle cx="62" cy="56" r="7"/><circle cx="74" cy="66" r="7"/><circle cx="62" cy="76" r="7"/><circle cx="50" cy="66" r="7"/></g><circle cx="20" cy="24" r="6" fill="#ffd166"/><circle cx="62" cy="66" r="6" fill="#ffd166"/></pattern>
  <pattern id="ch${id}" width="26" height="26" patternUnits="userSpaceOnUse"><path d="M0 13H26M13 0V26" stroke="#ffffff" stroke-opacity=".22" stroke-width="2"/></pattern>
</defs>`;
const both = (d, id) => `<path d="${d}" fill="url(#cl${id})"/><path d="${d}" fill="url(#dn${id})"/>`;
const fold = (d) => `<path d="${d}" stroke="#000" stroke-opacity=".13" stroke-width="5" fill="none" stroke-linecap="round"/>`;
const hanger = (x = 500) => `<path d="M${x} 92 q0 -42 30 -36 q24 8 2 34 q-24 18 -32 34" fill="none" stroke="#8d8d8d" stroke-width="8" stroke-linecap="round"/><path d="M${x - 170} 176 L${x} 120 L${x + 170} 176" fill="none" stroke="#b88a5a" stroke-width="16" stroke-linecap="round"/>`;

const DRAW = {
  panjabi: (c, id, rich) => {
    const body = "M398 160 Q500 206 602 160 L704 206 L838 520 L752 556 L690 400 L722 880 Q500 902 278 880 L310 400 L248 556 L162 520 L296 206 Z";
    const gold = rich ? "#e2b54b" : mix(c, -60);
    return hanger() + both(body, id) + fold("M352 330 Q360 560 338 850") + fold("M648 330 Q640 560 662 850") + fold("M310 730 L304 872") + fold("M690 730 L696 872") + fold("M440 520 Q438 700 428 850") + fold("M560 520 Q562 700 572 850")
      + `<path d="M410 166 Q500 226 590 166 L584 138 Q500 176 416 138 Z" fill="${mix(c, -22)}" stroke="${gold}" stroke-width="${rich ? 7 : 3}"/><path d="M478 196 H522 V470 H478 Z" fill="${mix(c, -14)}" stroke="${gold}" stroke-width="${rich ? 6 : 3}"/>`
      + [250, 310, 370, 430].map((y) => `<circle cx="500" cy="${y}" r="8" fill="${rich ? "#f7e2a0" : "#ffffff"}" stroke="#00000055"/>`).join("")
      + (rich ? `<g stroke="#e2b54b" stroke-width="5" fill="none">${[0, 1, 2, 3].map((i) => `<path d="M${448 - i * 16} ${224 + i * 34} q-20 22 0 44 q20 -22 0 -44"/><path d="M${552 + i * 16} ${224 + i * 34} q20 22 0 44 q-20 -22 0 -44"/>`).join("")}</g><path d="M168 516 L248 552 M832 516 L752 552" stroke="#e2b54b" stroke-width="10"/>` : "");
  },
  saree: (c, id, rich) => {
    const gold = rich ? "#e9c46a" : "#f3e3c3";
    const skirt = "M390 470 Q500 500 620 462 L742 880 Q520 936 262 880 Z", drape = "M404 178 Q470 240 566 360 Q650 470 640 560 L600 690 Q470 640 320 540 L330 300 Z", tail = "M404 178 Q330 250 312 420 L286 800 Q336 834 388 806 L402 430 Q410 300 452 232 Z";
    const motif = (d) => (rich ? `<path d="${d}" fill="url(#bt${id})" opacity=".6"/>` : `<path d="${d}" fill="url(#ch${id})"/>`);
    return `<path d="M392 190 Q500 150 612 190 L650 470 Q500 520 372 470 Z" fill="${mix(c, -70)}"/><ellipse cx="500" cy="120" rx="46" ry="54" fill="#e8dccb"/><rect x="480" y="160" width="40" height="46" fill="#e8dccb"/>`
      + both(skirt, id) + motif(skirt) + `<path d="M262 880 Q520 936 742 880 L730 838 Q520 890 274 838 Z" fill="${gold}"/>`
      + [430, 470, 510, 550].map((x) => fold(`M${x} 500 Q${x - 8} 700 ${x - 36 + (x - 430) / 2} 860`)).join("")
      + both(drape, id) + motif(drape) + `<path d="M404 178 Q470 240 566 360 Q650 470 640 560" stroke="${gold}" stroke-width="20" fill="none"/>`
      + both(tail, id) + motif(tail) + `<path d="M286 800 Q336 834 388 806 L392 742 Q338 766 292 738 Z" fill="${gold}"/>`;
  },
  three: (c, id) => {
    const kameez = "M392 168 Q470 250 548 168 L634 206 L742 430 L668 466 L628 380 L662 760 Q470 800 278 760 L312 380 L272 466 L198 430 L306 206 Z";
    return hanger(470) + `<path d="M340 752 L330 900 H420 L452 770 L488 770 L520 900 H610 L600 752 Z" fill="${mix(c, -46)}"/>` + both(kameez, id) + `<path d="${kameez}" fill="url(#fl${id})"/><path d="M392 168 Q470 250 548 168 L536 150 Q470 214 404 150 Z" fill="#ffffff" opacity=".85"/><path d="M278 760 Q470 800 662 760 L656 716 Q470 752 284 716 Z" fill="#ffffff" opacity=".8"/>`
      + fold("M380 420 Q372 600 356 740") + fold("M560 420 Q566 600 584 740")
      + `<path d="M700 220 Q830 250 806 470 L780 862 Q736 884 690 862 L716 480 Q726 330 648 250 Z" fill="${mix(c, 70)}" opacity=".92"/><path d="M690 862 Q736 884 780 862 L784 800 Q736 822 694 800 Z" fill="#ffd166"/>`;
  },
  tee: (c, id) => {
    const body = "M372 190 Q500 262 628 190 L760 232 L872 480 L742 536 L706 452 L716 852 Q500 884 284 852 L294 452 L258 536 L128 480 L240 232 Z";
    return both(body, id) + `<path d="M372 190 Q500 262 628 190 L606 176 Q500 234 394 176 Z" fill="${mix(c, -26)}"/>` + fold("M340 520 Q352 700 332 830") + fold("M660 520 Q648 700 668 830") + fold("M300 450 Q330 400 320 320") + fold("M700 450 Q670 400 680 320")
      + `<g transform="translate(500 420)" fill="none" stroke="${parseInt(c.slice(1, 3), 16) > 140 ? "#33363f" : "#f4f1ea"}" stroke-width="7"><circle r="54"/><path d="M-30 14 Q0 -44 30 14 M-20 30 H20"/></g>`;
  },
  shirt: (c, id) => {
    const body = "M388 170 L500 250 L612 170 L716 212 L812 560 L812 700 L734 706 L694 470 L704 862 Q500 884 296 862 L306 470 L266 706 L188 700 L188 560 L284 212 Z";
    return hanger() + both(body, id) + `<path d="${body}" fill="url(#ch${id})"/><path d="M388 170 L420 138 L500 214 L468 300 Z M612 170 L580 138 L500 214 L532 300 Z" fill="${mix(c, 34)}" stroke="#00000033" stroke-width="3"/><path d="M484 250 H516 V874 H484 Z" fill="${mix(c, 14)}" stroke="#00000022" stroke-width="2"/>`
      + [320, 410, 500, 590, 680, 770].map((y) => `<circle cx="500" cy="${y}" r="8" fill="#fff" stroke="#00000066" stroke-width="2"/>`).join("")
      + `<path d="M566 400 H652 V490 L609 516 L566 490 Z" fill="${mix(c, 8)}" stroke="#00000033" stroke-width="3"/><path d="M188 660 H266 M734 660 H812" stroke="#00000033" stroke-width="5"/>`;
  },
  frock: (c, id) => {
    const skirt = "M392 450 Q500 486 608 450 L796 812 Q650 876 500 846 Q350 876 204 812 Z";
    return both("M394 200 Q500 258 606 200 L628 452 Q500 492 372 452 Z", id) + both(skirt, id) + `<path d="${skirt}" fill="url(#fl${id})"/>` + both("M394 200 Q330 216 300 300 Q340 340 392 318 Z", id) + both("M606 200 Q670 216 700 300 Q660 340 608 318 Z", id)
      + `<path d="M372 440 Q500 482 628 440 L626 478 Q500 522 374 478 Z" fill="#ffffff"/><path d="M500 490 l-64 -26 v62 z M500 490 l64 -26 v62 z" fill="${mix(c, -40)}"/><circle cx="500" cy="490" r="13" fill="${mix(c, -60)}"/><path d="M204 812 Q350 876 500 846 Q650 876 796 812" stroke="#fff" stroke-width="16" fill="none" stroke-dasharray="2 22" stroke-linecap="round"/>`
      + fold("M430 520 Q400 680 350 830") + fold("M570 520 Q600 680 650 830");
  },
  gift: (c, id) => both("M230 430 H770 V830 Q500 860 230 830 Z", id) + `<path d="M200 350 H800 V446 Q500 470 200 446 Z" fill="${mix(c, 26)}"/><path d="M456 350 H544 V846 H456 Z" fill="#e9c46a"/><path d="M500 350 Q360 180 300 270 Q280 340 500 350 Q720 340 700 270 Q640 180 500 350" fill="none" stroke="#e9c46a" stroke-width="34" stroke-linejoin="round"/><rect x="590" y="560" width="130" height="170" rx="12" fill="#fff" opacity=".94"/><text x="655" y="640" text-anchor="middle" ${FONT} font-size="40" font-weight="700" fill="${c}">ঈদ</text><text x="655" y="690" text-anchor="middle" ${FONT} font-size="28" fill="#555">COMBO</text>`,
  jar: (c, id) => both("M300 420 H700 V770 Q700 840 630 840 H370 Q300 840 300 770 Z", id) + `<rect x="284" y="280" width="432" height="150" rx="26" fill="#ffffff"/><rect x="284" y="280" width="432" height="150" rx="26" fill="url(#dn${id})"/>${[330, 390, 450, 510, 570, 630].map((x) => `<path d="M${x} 296 V414" stroke="#00000014" stroke-width="8"/>`).join("")}<rect x="344" y="500" width="312" height="240" rx="22" fill="#ffffff" opacity=".95"/><text x="500" y="580" text-anchor="middle" ${FONT} font-size="44" font-weight="700" fill="${mix(c, -70)}">Baby Skin</text><text x="500" y="634" text-anchor="middle" ${FONT} font-size="40" fill="${mix(c, -70)}">Cream</text><text x="500" y="694" text-anchor="middle" ${FONT} font-size="28" fill="#777">Rx only · 50 g</text>`,
};
const KIND = { "PJ-101": ["panjabi"], "PJ-102": ["panjabi", true], "SR-201": ["saree", true], "SR-202": ["saree"], "TP-301": ["three"], "TS-401": ["tee"], "SH-402": ["shirt"], "KD-501": ["frock"], "CB-601": ["gift"], "BC-701": ["jar"], "SW-801": ["shirt"] };
const MAIN = { "PJ-101": "Blue", "PJ-102": "Black", "SR-201": "Red", "SR-202": "Blue", "TP-301": "Green", "TS-401": "Black", "SH-402": "Blue", "KD-501": "Red", "CB-601": "#6a1b9a", "BC-701": "Teal", "SW-801": "Beige" };

// The drawing alone (1000 x 1000), to be placed anywhere
function item(sku, colour = MAIN[sku] || "Blue") {
  const c = NAMED[colour] || (/^#/.test(colour) ? colour : NAMED.Blue), [kind, rich] = KIND[sku] || ["tee"], id = `${sku}${c}`.replace(/\W/g, "");
  return `${defs(c, id)}<ellipse cx="500" cy="912" rx="280" ry="26" fill="#000" opacity=".13"/><g filter="url(#sh${id})">${DRAW[kind](c, id, rich)}</g>`;
}
const svg = (w, h, body, vb = `0 0 ${w} ${h}`) => `<svg xmlns="http://www.w3.org/2000/svg" viewBox="${vb}" width="${w}" height="${h}">${body}</svg>`;
const product = (sku, colour) => svg(800, 800, `<defs><radialGradient id="back" cx=".5" cy=".4" r=".8"><stop offset="0" stop-color="#ffffff"/><stop offset="1" stop-color="#dedad2"/></radialGradient></defs><rect width="1000" height="1000" fill="url(#back)"/><path d="M0 872 H1000 V1000 H0 Z" fill="#cfcabf" opacity=".5"/>${item(sku, colour)}`, "0 0 1000 1000");

// Logo: a mark of two colours with the first letters
const logo = (name, a, b) => svg(512, 512, `<defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="${a}"/><stop offset="1" stop-color="${b}"/></linearGradient></defs><rect width="512" height="512" fill="url(#g)"/><circle cx="420" cy="92" r="150" fill="#fff" opacity=".12"/><path d="M0 400 Q130 330 256 400 T512 380 V512 H0 Z" fill="#fff" opacity=".14"/><text x="256" y="322" text-anchor="middle" ${FONT} font-size="190" font-weight="700" fill="#fff">${esc(name.split(/(?=[A-Z])|\s+/).map((w) => w.trim()[0]).join("").slice(0, 2).toUpperCase())}</text>`);

// Portrait: drawn, always the same for the same name
function avatar(name, woman) {
  const n = [...name].reduce((h, c) => (h * 31 + c.codePointAt(0)) % 9973, 7);
  const skin = ["#e0ac7e", "#c98f63", "#d69d70", "#b97f55"][n % 4], hair = ["#1f1a17", "#2b211c", "#3a2a20"][n % 3], cloth = ["#4f46e5", "#0f766e", "#be185d", "#b45309", "#1d4ed8", "#6d28d9", "#15803d"][n % 7], bg = ["#e0e7ff", "#ccfbf1", "#fce7f3", "#fef3c7", "#dbeafe", "#ede9fe", "#dcfce7"][(n >> 2) % 7];
  const scarf = woman && n % 2;
  const head = `<rect x="106" y="150" width="44" height="50" rx="18" fill="${mix(skin, -18)}"/><ellipse cx="128" cy="116" rx="46" ry="56" fill="${skin}"/>`;
  const face = `<g fill="#2a1d16"><circle cx="111" cy="114" r="4.6"/><circle cx="145" cy="114" r="4.6"/></g><path d="M102 102 q9 -6 18 0 M136 102 q9 -6 18 0" stroke="${hair}" stroke-width="4" fill="none" stroke-linecap="round"/><path d="M112 142 q16 13 32 0" stroke="#8d4b3a" stroke-width="4.5" fill="none" stroke-linecap="round"/>`;
  const top = scarf ? `<path d="M128 40 Q58 42 62 130 Q62 196 90 220 L166 220 Q194 196 194 130 Q198 42 128 40 Z M128 74 Q166 78 166 120 Q164 166 128 168 Q92 166 90 120 Q90 78 128 74 Z" fill-rule="evenodd" fill="${mix(cloth, 40)}"/>`
    : woman ? `<path d="M82 112 Q80 58 128 54 Q176 58 174 112 Q164 80 138 76 Q104 82 82 112 Z" fill="${hair}"/>`
      : `<path d="M80 108 Q76 48 130 50 Q184 48 176 108 Q170 82 150 78 Q120 86 96 78 Q84 86 80 108 Z" fill="${hair}"/>${n % 3 === 0 ? `<path d="M84 124 Q88 180 128 178 Q168 180 172 124 Q164 150 150 150 Q128 136 106 150 Q92 150 84 124 Z" fill="${hair}" opacity=".92"/>` : ""}`;
  return svg(256, 256, `<rect width="256" height="256" fill="${bg}"/><path d="M28 256 Q34 190 104 182 Q128 200 152 182 Q222 190 228 256 Z" fill="${cloth}"/>${woman && !scarf ? `<path d="M128 46 Q64 48 70 140 Q64 200 88 212 H168 Q192 200 186 140 Q192 48 128 46" fill="${hair}"/>` : ""}${head}${top}${face}`);
}

// Ad banner of one size: photo beside, above or between the text, by the shape
function banner({ w, h, sku, colour, kicker, title, sub, price, cta, a, b, brand }) {
  const wide = w > h * 1.3, tall = h > w * 1.5;
  const art = wide ? { s: h * 1.02, x: w * 0.5, y: -h * 0.01 } : tall ? { s: w * 0.9, x: w * 0.05, y: h * 0.17 } : { s: h * 0.6, x: (w - h * 0.6) / 2, y: h * 0.03 };
  const u = wide ? h / 628 : w / 1080, x = wide ? w * 0.06 : w / 2, anchor = wide ? "start" : "middle", max = wide ? w * 0.46 : w * 0.88;
  const text = (t, y, size, weight, fill, n) => {
    const l = creative.wrap(t, max, size, n);
    return { svg: `<text x="${x}" y="${y}" text-anchor="${anchor}" ${FONT} font-size="${l.size}" font-weight="${weight}" fill="${fill}">${l.lines.map((s, i) => `<tspan x="${x}" dy="${i ? l.size * 1.25 : 0}">${esc(s)}</tspan>`).join("")}</text>`, end: y + (l.lines.length - 1) * l.size * 1.25 };
  };
  const t = text(title, wide ? h * 0.34 : tall ? h * 0.68 : h * 0.73, (wide ? 60 : 72) * u, 700, "#ffffff", wide ? 2 : 1);
  const s = text(sub, t.end + 56 * u, (wide ? 30 : 36) * u, 400, "#ffffffdd", 2);
  const bw = 270 * u, bh = 84 * u, by = s.end + 38 * u, bx = wide ? x : w / 2 - bw - 14 * u;
  const kw = 240 * u, kx = wide ? x : w * 0.06, ky = wide ? h * 0.1 : tall ? h * 0.14 : h * 0.05;
  return svg(w, h, `<defs><linearGradient id="bk" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="${a}"/><stop offset="1" stop-color="${b}"/></linearGradient><radialGradient id="glow"><stop offset="0" stop-color="#fff" stop-opacity=".95"/><stop offset=".62" stop-color="#fff" stop-opacity=".8"/><stop offset="1" stop-color="#fff" stop-opacity="0"/></radialGradient></defs>
  <rect width="${w}" height="${h}" fill="url(#bk)"/><g fill="#fff" opacity=".07"><circle cx="${w * 0.08}" cy="${h * 0.12}" r="${Math.min(w, h) * 0.3}"/><circle cx="${w * 0.95}" cy="${h * 0.95}" r="${Math.min(w, h) * 0.36}"/></g>
  <circle cx="${art.x + art.s / 2}" cy="${art.y + art.s / 2}" r="${art.s * 0.55}" fill="url(#glow)"/><g transform="translate(${art.x} ${art.y}) scale(${art.s / 1000})">${item(sku, colour)}</g>
  <rect x="${kx}" y="${ky}" width="${kw}" height="${66 * u}" rx="${33 * u}" fill="#e11d48"/><text x="${kx + kw / 2}" y="${ky + 45 * u}" text-anchor="middle" ${FONT} font-size="${34 * u}" font-weight="700" fill="#fff">${esc(kicker)}</text>
  ${t.svg}${s.svg}
  <rect x="${bx}" y="${by}" width="${bw}" height="${bh}" rx="${bh / 2}" fill="#fff"/><text x="${bx + bw / 2}" y="${by + bh * 0.66}" text-anchor="middle" ${FONT} font-size="${46 * u}" font-weight="700" fill="${a}">${esc(price)}</text><text x="${bx + bw + 28 * u}" y="${by + bh * 0.64}" ${FONT} font-size="${34 * u}" font-weight="700" fill="#fff">${esc(cta)}</text>
  <text x="${wide ? x : w / 2}" y="${h - (tall ? h * 0.11 : 24 * u)}" text-anchor="${anchor}" ${FONT} font-size="${26 * u}" fill="#ffffffcc">${esc(brand)}</text>`);
}
const SIZES = { square: [1080, 1080], portrait: [1080, 1350], story: [1080, 1920], landscape: [1200, 628] };
const png = (s) => { const [, w, h] = /width="(\d+)" height="(\d+)"/.exec(s); return creative.render(s, Number(w), Number(h)); };

module.exports = { product, logo, avatar, banner, SIZES, NAMED, MAIN, png };
