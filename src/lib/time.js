// Days and hours in the shop's own timezone (SRS FR-DATA-01). Summer time is handled by the timezone database of Node.
const DEFAULT = "Asia/Dhaka";
const formats = new Map();
function valid(tz) {
  try { new Intl.DateTimeFormat("en-US", { timeZone: tz }); return !!tz; } catch { return false; }
}
function formatter(tz) {
  if (!formats.has(tz)) formats.set(tz, new Intl.DateTimeFormat("en-CA", { timeZone: valid(tz) ? tz : DEFAULT, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit" }));
  return formats.get(tz);
}
// The date and time on a wall clock there
function parts(date, tz = DEFAULT) {
  const p = Object.fromEntries(formatter(tz).formatToParts(new Date(date)).map((x) => [x.type, x.value]));
  return { y: +p.year, m: +p.month, d: +p.day, h: +p.hour, min: +p.minute, s: +p.second, ymd: `${p.year}-${p.month}-${p.day}`, hm: `${p.hour}:${p.minute}` };
}
const offset = (date, tz) => { const p = parts(date, tz); return Date.UTC(p.y, p.m - 1, p.d, p.h, p.min, p.s) - Math.floor(+new Date(date) / 1000) * 1000; };
// "2026-12-01" + "18:30" there -> the moment
function at(ymd, hm = "00:00", tz = DEFAULT) {
  const wall = Date.parse(`${ymd}T${hm.length === 5 ? `${hm}:00` : hm}Z`);
  if (Number.isNaN(wall)) return new Date(NaN);
  const first = wall - offset(wall, tz);
  return new Date(wall - offset(first, tz));
}
const ymd = (date, tz) => parts(date, tz).ymd;
const hour = (date, tz) => parts(date, tz).h;
const midnight = (day, tz) => at(day, "00:00", tz);
const today = (tz, now = Date.now()) => ymd(now, tz);
const addDays = (day, n) => new Date(Date.parse(`${day}T12:00:00Z`) + n * 86400e3).toISOString().slice(0, 10);
const show = (date, tz, options = { day: "numeric", month: "short" }) => new Date(date).toLocaleString("en-GB", { ...options, timeZone: valid(tz) ? tz : DEFAULT });

// The shop's timezone, remembered for a minute
const known = new Map();
async function tzOf(org) {
  const hit = known.get(org);
  if (hit && hit.until > Date.now()) return hit.tz;
  const o = await require("../models").Organization.findById(org).select("timezone").lean();
  const tz = valid(o?.timezone) ? o.timezone : DEFAULT;
  if (known.size > 5000) known.clear();
  known.set(org, { tz, until: Date.now() + 60e3 });
  return tz;
}

module.exports = { DEFAULT, valid, parts, offset, at, ymd, hour, midnight, today, addDays, show, tzOf, forget: (org) => known.delete(org) };
