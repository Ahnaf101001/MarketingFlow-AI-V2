// What Facebook and Instagram accept as photos and videos (SRS FR-MKT-PUB-03). Checked before a post is scheduled, so the
// person hears about it now and not at the time of the post.
const MB = 1024 * 1024;
const RULES = {
  Instagram: {
    image: { types: ["image/jpeg"], maxBytes: 8 * MB, minWidth: 320, ratio: [0.8, 1.91], hint: "Use a JPG between 4:5 and 1.91:1 (press \"Fit for Instagram\")" },
    video: { types: ["video/mp4", "video/quicktime"], maxBytes: 300 * MB, seconds: [3, 900], ratio: [0.01, 10], maxWidth: 1920, hint: "Use an MP4 of 3 seconds to 15 minutes, best 9:16" },
    carousel: 10,
  },
  Facebook: {
    image: { types: ["image/jpeg", "image/png", "image/gif", "image/webp"], maxBytes: 10 * MB, minWidth: 0, ratio: null, hint: "Use a JPG or PNG up to 10 MB" },
    video: { types: ["video/mp4", "video/quicktime", "video/webm", "video/x-matroska", "video/3gpp"], maxBytes: 1024 * MB, seconds: [1, 14400], ratio: null, hint: "Use an MP4" },
    carousel: 10,
  },
};
const show = (n) => `${Math.round(n * 100) / 100}:1`;

// Everything wrong with these files for one platform
function problems(platform, media) {
  const r = RULES[platform];
  if (!r) return [];
  const out = [];
  if (media.length > r.carousel) out.push(`${platform} allows up to ${r.carousel} photos`);
  let first = null;
  for (const m of media) {
    const k = r[m.kind];
    if (!k) { out.push(`"${m.name}": this kind of file can't be posted`); continue; }
    const bad = [];
    if (!k.types.includes(m.mimeType)) bad.push(`${String(m.mimeType).split("/").pop().toUpperCase()} is not accepted`);
    if (m.size > k.maxBytes) bad.push(`is bigger than ${k.maxBytes / MB} MB`);
    const ratio = m.width && m.height ? m.width / m.height : null;
    if (ratio && k.ratio && (ratio < k.ratio[0] - 0.005 || ratio > k.ratio[1] + 0.005)) bad.push(`has the shape ${show(ratio)}, allowed is ${show(k.ratio[0])} to ${show(k.ratio[1])}`);
    if (m.kind === "image" && m.width && m.width < k.minWidth) bad.push(`is only ${m.width} pixels wide (at least ${k.minWidth})`);
    if (m.kind === "video" && k.maxWidth && m.width > k.maxWidth) bad.push(`is ${m.width} pixels wide (at most ${k.maxWidth})`);
    if (m.kind === "video" && m.durationSec != null && (m.durationSec < k.seconds[0] || m.durationSec > k.seconds[1])) bad.push(`is ${m.durationSec} seconds long (${k.seconds[0]} to ${k.seconds[1]})`);
    if (bad.length) out.push(`"${m.name}" ${bad.join(", ")}. ${k.hint}`);
    // Instagram cuts every picture of a carousel to the shape of the first one: worth knowing, not a problem
    if (platform === "Instagram" && media.length > 1 && ratio) { first ??= ratio; }
  }
  return out;
}

module.exports = { RULES, problems };
