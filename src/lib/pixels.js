// Pictures as pixels, in JavaScript only (jpeg-js, pngjs: no native image library). Used by the photo matcher's hash
// (services/imageMatch.js) and the OCR passes that read a banner's small print (services/pictureText.js).
const { PNG } = require("pngjs");

// JPEG and PNG -> { w, h, d: RGBA bytes }; another format (WebP, GIF) -> null
function decode(buffer) {
  try {
    if (buffer[0] === 0xff && buffer[1] === 0xd8) { const j = require("jpeg-js").decode(buffer, { useTArray: true, maxMemoryUsageInMB: 256, maxResolutionInMP: 40 }); return { w: j.width, h: j.height, d: j.data }; }
    if (buffer[0] === 0x89 && buffer[1] === 0x50) { const p = PNG.sync.read(buffer); return { w: p.width, h: p.height, d: p.data }; }
  } catch { /* a broken picture */ }
  return null;
}

// A part of the picture (box in pixels of the original), grey, made `scale` times bigger (bilinear), as PNG bytes.
// Small white print on a coloured strip ("Product Code : IH 21") is read far better this way. sharp: each pixel made a
// block (nearest), not smoothed: Tesseract read a 4x line of white-on-blue print only like this.
function greyCrop(px, { x0 = 0, y0 = 0, x1 = px.w, y1 = px.h } = {}, scale = 2, { sharp = false } = {}) {
  x0 = Math.max(0, Math.floor(x0)); y0 = Math.max(0, Math.floor(y0)); x1 = Math.min(px.w, Math.ceil(x1)); y1 = Math.min(px.h, Math.ceil(y1));
  const sw = x1 - x0, sh = y1 - y0;
  if (sw < 4 || sh < 4) return null;
  const W = Math.round(sw * scale), H = Math.round(sh * scale);
  if (W * H > 16e6) return null;
  const g = (x, y) => { const i = (y * px.w + x) * 4; return 0.299 * px.d[i] + 0.587 * px.d[i + 1] + 0.114 * px.d[i + 2]; };
  const out = new PNG({ width: W, height: H });
  if (sharp) {
    for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
      const v = g(Math.min(x1 - 1, x0 + Math.floor(x / scale)), Math.min(y1 - 1, y0 + Math.floor(y / scale))), o = (y * W + x) * 4;
      out.data[o] = out.data[o + 1] = out.data[o + 2] = v; out.data[o + 3] = 255;
    }
    return PNG.sync.write(out);
  }
  for (let y = 0; y < H; y++) {
    const fy = Math.min(y1 - 1.001, y0 + y / scale), iy = Math.floor(fy), ay = fy - iy, iy2 = Math.min(px.h - 1, iy + 1);
    for (let x = 0; x < W; x++) {
      const fx = Math.min(x1 - 1.001, x0 + x / scale), ix = Math.floor(fx), ax = fx - ix, ix2 = Math.min(px.w - 1, ix + 1);
      const v = g(ix, iy) * (1 - ax) * (1 - ay) + g(ix2, iy) * ax * (1 - ay) + g(ix, iy2) * (1 - ax) * ay + g(ix2, iy2) * ax * ay;
      const o = (y * W + x) * 4;
      out.data[o] = out.data[o + 1] = out.data[o + 2] = v; out.data[o + 3] = 255;
    }
  }
  return PNG.sync.write(out);
}

module.exports = { decode, greyCrop };
