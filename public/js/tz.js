// Dates and times in the shop's timezone (Workspace → Start). Every screen uses it, whatever the computer's clock says,
// so "19:00" means the same for everybody in the team.
let zone = Intl.DateTimeFormat().resolvedOptions().timeZone || "Asia/Dhaka";
const formats = new Map();
export const zoneName = () => zone;
export function setZone(tz) { try { new Intl.DateTimeFormat("en", { timeZone: tz }); if (tz) zone = tz; } catch { /* unknown: the computer's own */ } }
function clock(tz) {
  if (!formats.has(tz)) formats.set(tz, new Intl.DateTimeFormat("en-CA", { timeZone: tz, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit" }));
  return formats.get(tz);
}
export function parts(d, tz = zone) {
  const p = Object.fromEntries(clock(tz).formatToParts(new Date(d)).map((x) => [x.type, x.value]));
  return { y: +p.year, m: +p.month, d: +p.day, h: +p.hour, min: +p.minute, s: +p.second, ymd: `${p.year}-${p.month}-${p.day}`, hm: `${p.hour}:${p.minute}` };
}
export const ymdIn = (d) => parts(d).ymd;
export const hmIn = (d) => parts(d).hm;
const offset = (d) => { const p = parts(d); return Date.UTC(p.y, p.m - 1, p.d, p.h, p.min, p.s) - Math.floor(+new Date(d) / 1000) * 1000; };
// "2026-12-01" + "19:00" in the shop -> the moment
export function at(ymd, hm = "00:00") {
  const wall = Date.parse(`${ymd}T${hm}:00Z`);
  const first = wall - offset(wall);
  return new Date(wall - offset(first));
}
export const addDays = (ymd, n) => new Date(Date.parse(`${ymd}T12:00:00Z`) + n * 86400e3).toISOString().slice(0, 10);
export const weekday = (ymd) => (new Date(`${ymd}T12:00:00Z`).getUTCDay() + 6) % 7; // Monday = 0
export const todayIn = () => ymdIn(Date.now());
export const show = (d, options) => new Date(d).toLocaleString("en-GB", { ...options, timeZone: zone });
export const showDay = (ymd, options) => new Date(`${ymd}T12:00:00Z`).toLocaleDateString("en-GB", { ...options, timeZone: "UTC" });
// <input type="datetime-local"> in the shop's time
export const toInput = (d) => (d ? `${ymdIn(d)}T${hmIn(d)}` : "");
export const fromInput = (v) => (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(v || "") ? at(v.slice(0, 10), v.slice(11, 16)) : null);
// "Asia/Dhaka (UTC+6)"
export function zoneLabel() {
  const min = Math.round(offset(Date.now()) / 60000), sign = min < 0 ? "−" : "+", h = Math.floor(Math.abs(min) / 60), m = Math.abs(min) % 60;
  return `${zone} (UTC${sign}${h}${m ? `:${String(m).padStart(2, "0")}` : ""})`;
}
