// Movement when a page or tab opens: its parts appear one after another and the big numbers count up.
// Only once per opening: pages redraw themselves while people work, and nothing may jump then.
// The look is in css/motion.css. Nothing here changes the layout (opacity and transform only).
const less = matchMedia("(prefers-reduced-motion: reduce)");
const DURATION = 700;

export function enter(root) {
  if (less.matches || !root?.isConnected) return;
  root.querySelectorAll(".card, .kpi, .box, .m-row, tbody > tr, .cal-day, .kit-lane").forEach((el, i) => el.style.setProperty("--i", Math.min(i, 14)));
  root.classList.add("entering");
  root.querySelectorAll(".kpi .value").forEach(countUp);
  setTimeout(() => root.classList.remove("entering"), DURATION + 600);
}

// "৳1,20,630" runs from 0 to its number and ends with exactly the text it had
function countUp(el) {
  if (el.children.length || el.dataset.counting) return;
  const text = el.textContent, m = /^(\D*)(\d[\d,]*)(\.\d+)?(%?)$/.exec(text.trim());
  const target = m && Number(m[2].replace(/,/g, "") + (m[3] || ""));
  if (!target || target < 3) return;
  const start = performance.now(), digits = m[3] ? m[3].length - 1 : 0;
  el.dataset.counting = "1";
  el.setAttribute("aria-label", text);
  const step = (now) => {
    const p = Math.min(1, (now - start) / DURATION), eased = 1 - (1 - p) ** 3;
    if (!el.isConnected) return;
    if (p === 1) { el.textContent = text; el.removeAttribute("aria-label"); return; }
    el.textContent = m[1] + (target * eased).toLocaleString("en-IN", { minimumFractionDigits: digits, maximumFractionDigits: digits }) + m[4];
    requestAnimationFrame(step);
  };
  requestAnimationFrame(step);
  setTimeout(() => { if (el.isConnected) el.textContent = text; }, DURATION + 400); // a tab in the background gets no frames
}
