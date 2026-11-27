// png-squeeze: squeeze a 1280x720 RGBA screenshot into the smallest lossless PNG.
//
// Strategy, written from scratch:
//   1. Decode the input PNG (inflate via node:zlib, undo the five PNG filters).
//   2. Analyse the pixels: unique colours, all-grey?, alpha always 255?
//   3. Pick the smallest valid colour type: grey (grey + opaque), palette
//      (<=256 colours, value-ordered so similar colours get nearby indices,
//      tRNS when any alpha < 255), grey+alpha, RGB, RGBA.
//   4. Filter search, all decided by real deflate sizes (cheap proxies such
//      as the sum of absolute filtered bytes rank the filters wrong: flat
//      screenshots compress best unfiltered, through long runs):
//        a. six whole-image strategies (five fixed + one adaptive per row),
//           ranked by zlib level 6, the best three re-deflated at level 9
//           with the default and the filtered strategy;
//        b. per 45-row band the best of four fixed filters plus the adaptive
//           filter, ranked by level 9 on that band alone, then the assembled
//           image deflated at level 9;
//        c. the winner re-deflated with a fresh Huffman tree every 90 rows
//           (Z_SYNC_FLUSH splits inside one zlib stream).
//   5. Emit a minimal PNG: IHDR, PLTE (palette only), tRNS (when needed),
//      one IDAT holding a single zlib stream, IEND. Bit depth 8, no interlace.
//
// Deterministic: fixed candidate counts and split points, no clock or
// environment reads.

import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createDeflate, deflateSync, inflateSync, constants as zlibConstants } from 'node:zlib';
import { join } from 'node:path';

const INPUT_DIR = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const OUTPUT_DIR = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
const { Z_FILTERED, Z_SYNC_FLUSH } = zlibConstants;

// ---------------------------------------------------------------- CRC32 ----
const CRC_TABLE = new Uint32Array(256);
for (let n = 0; n < 256; n++) {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  CRC_TABLE[n] = c >>> 0;
}

function crc32(buf, start, end) {
  let c = 0xffffffff;
  for (let i = start; i < end; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

// ------------------------------------------------------------ PNG decode ---
const CHANNELS = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };

function paeth(a, b, c) {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}

// Decode any bit-depth-8 non-interlaced PNG into RGBA bytes.
function decodePng(buf) {
  if (buf.length < 8 || buf[0] !== 0x89 || buf[1] !== 0x50) throw new Error('not a PNG');
  let pos = 8;
  let width = 0;
  let height = 0;
  let bitDepth = 0;
  let colorType = 0;
  let palette = null;
  let trns = null;
  const idat = [];
  while (pos + 8 <= buf.length) {
    const len = buf.readUInt32BE(pos);
    const type = buf.toString('ascii', pos + 4, pos + 8);
    const data = buf.subarray(pos + 8, pos + 8 + len);
    if (type === 'IHDR') {
      width = data.readUInt32BE(0);
      height = data.readUInt32BE(4);
      bitDepth = data[8];
      colorType = data[9];
      if (bitDepth !== 8 || data[12] !== 0) throw new Error('unsupported PNG');
    } else if (type === 'PLTE') {
      palette = data;
    } else if (type === 'tRNS') {
      trns = data;
    } else if (type === 'IDAT') {
      idat.push(data);
    } else if (type === 'IEND') {
      break;
    }
    pos += 12 + len;
  }
  const ch = CHANNELS[colorType];
  if (!ch) throw new Error('unsupported colour type ' + colorType);
  const raw = inflateSync(Buffer.concat(idat));
  const stride = width * ch;
  const rgba = new Uint8Array(width * height * 4);
  let prev = new Uint8Array(stride);
  for (let y = 0; y < height; y++) {
    const f = raw[y * (stride + 1)];
    const row = raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1));
    const cur = new Uint8Array(stride);
    for (let x = 0; x < stride; x++) {
      const a = x >= ch ? cur[x - ch] : 0;
      const b = prev[x];
      const c = x >= ch ? prev[x - ch] : 0;
      let v = row[x];
      if (f === 1) v = (v + a) & 0xff;
      else if (f === 2) v = (v + b) & 0xff;
      else if (f === 3) v = (v + ((a + b) >> 1)) & 0xff;
      else if (f === 4) v = (v + paeth(a, b, c)) & 0xff;
      cur[x] = v;
    }
    // Expand the row into RGBA.
    const o = y * width * 4;
    if (colorType === 6) {
      rgba.set(cur, o);
    } else if (colorType === 2) {
      for (let x = 0; x < width; x++) {
        rgba[o + x * 4] = cur[x * 3];
        rgba[o + x * 4 + 1] = cur[x * 3 + 1];
        rgba[o + x * 4 + 2] = cur[x * 3 + 2];
        rgba[o + x * 4 + 3] = 255;
      }
    } else if (colorType === 0) {
      for (let x = 0; x < width; x++) {
        const g = cur[x];
        rgba[o + x * 4] = g;
        rgba[o + x * 4 + 1] = g;
        rgba[o + x * 4 + 2] = g;
        rgba[o + x * 4 + 3] = 255;
      }
    } else if (colorType === 4) {
      for (let x = 0; x < width; x++) {
        const g = cur[x * 2];
        rgba[o + x * 4] = g;
        rgba[o + x * 4 + 1] = g;
        rgba[o + x * 4 + 2] = g;
        rgba[o + x * 4 + 3] = cur[x * 2 + 1];
      }
    } else if (colorType === 3) {
      for (let x = 0; x < width; x++) {
        const idx = cur[x] * 3;
        rgba[o + x * 4] = palette[idx];
        rgba[o + x * 4 + 1] = palette[idx + 1];
        rgba[o + x * 4 + 2] = palette[idx + 2];
        rgba[o + x * 4 + 3] = trns && idx / 3 < trns.length ? trns[idx / 3] : 255;
      }
    }
    prev = cur;
  }
  return { width, height, rgba };
}

// ----------------------------------------------------------- PNG filtering --
function filterRow(row, prev, bpp, type, out) {
  const n = row.length;
  out[0] = type;
  if (type === 0) {
    out.set(row, 1);
    return;
  }
  for (let x = 0; x < n; x++) {
    const a = x >= bpp ? row[x - bpp] : 0;
    const b = prev ? prev[x] : 0;
    const c = prev && x >= bpp ? prev[x - bpp] : 0;
    let p;
    if (type === 1) p = a;
    else if (type === 2) p = b;
    else if (type === 3) p = (a + b) >> 1;
    else p = paeth(a, b, c);
    out[1 + x] = (row[x] - p) & 0xff;
  }
}

// Sum of absolute values of the filtered bytes, treating bytes as signed.
function sumAbsFiltered(filtered) {
  let s = 0;
  for (let i = 0; i < filtered.length; i++) {
    const v = filtered[i];
    s += v < 128 ? v : 256 - v;
  }
  return s;
}

// Filter rows [y0, y1) of `rows` (rowStride bytes per row) with one strategy:
// 0..4 fixed, 5 = adaptive per row by minimum sum of absolute filtered bytes.
// The first row of the range filters against the true previous row, so a
// band's rows filter exactly as they would in the whole image.
function filterRange(rows, rowStride, bpp, y0, y1, strategy) {
  const out = new Uint8Array((y1 - y0) * (rowStride + 1));
  const tmp = new Uint8Array(rowStride + 1);
  const tmp2 = new Uint8Array(rowStride + 1);
  let prev = y0 > 0 ? rows.subarray((y0 - 1) * rowStride, y0 * rowStride) : null;
  for (let y = y0; y < y1; y++) {
    const row = rows.subarray(y * rowStride, (y + 1) * rowStride);
    const dst = out.subarray((y - y0) * (rowStride + 1), (y - y0 + 1) * (rowStride + 1));
    if (strategy < 5) {
      filterRow(row, prev, bpp, strategy, dst);
    } else {
      let best = Infinity;
      for (let t = 0; t < 5; t++) {
        filterRow(row, prev, bpp, t, tmp);
        const c = sumAbsFiltered(tmp);
        if (c < best) {
          best = c;
          tmp2.set(tmp);
        }
      }
      dst.set(tmp2);
    }
    prev = row;
  }
  return out;
}

// ------------------------------------------------------------ PNG encoding --
function chunk(type, data) {
  const out = Buffer.alloc(12 + data.length);
  out.writeUInt32BE(data.length, 0);
  out.write(type, 4, 'ascii');
  Buffer.from(data).copy(out, 8);
  out.writeUInt32BE(crc32(out, 4, 8 + data.length), 8 + data.length);
  return out;
}

function encodePng(width, height, colorType, palette, trns, compressed) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = colorType;
  ihdr[10] = 0; // compression
  ihdr[11] = 0; // filter
  ihdr[12] = 0; // interlace
  const parts = [Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', ihdr)];
  if (palette) parts.push(chunk('PLTE', palette));
  if (trns) parts.push(chunk('tRNS', trns));
  parts.push(chunk('IDAT', compressed));
  parts.push(chunk('IEND', Buffer.alloc(0)));
  return Buffer.concat(parts);
}

// Deflate `data` as one zlib stream, flushing with Z_SYNC_FLUSH every
// `splitRows` rows so zlib starts a fresh Huffman tree per segment while the
// LZ77 dictionary carries over. Returns a Promise of the stream bytes.
function deflateSplit(data, rowLen, splitRows, level, strategy) {
  return new Promise((resolve, reject) => {
    const d = createDeflate({ level, strategy });
    const chunks = [];
    d.on('data', (c) => chunks.push(c));
    d.on('error', reject);
    d.on('end', () => resolve(Buffer.concat(chunks)));
    (async () => {
      const splitBytes = splitRows * rowLen;
      let off = 0;
      while (off < data.length) {
        const end = Math.min(off + splitBytes, data.length);
        if (!d.write(data.subarray(off, end))) {
          await new Promise((r) => d.once('drain', r));
        }
        if (end < data.length) {
          await new Promise((r) => d.flush(Z_SYNC_FLUSH, r));
        }
        off = end;
      }
      d.end();
    })();
  });
}

// ------------------------------------------------------- representation ----
// Analyse the RGBA pixels and build the smallest valid representation.
// Returns { colorType, bpp, rows, rowStride, palette, trns }.
function chooseRepresentation(width, height, rgba) {
  const npix = width * height;
  const counts = new Map();
  let allGrey = true;
  let allOpaque = true;
  for (let i = 0; i < npix; i++) {
    const r = rgba[i * 4];
    const g = rgba[i * 4 + 1];
    const b = rgba[i * 4 + 2];
    const a = rgba[i * 4 + 3];
    if (r !== g || g !== b) allGrey = false;
    if (a !== 255) allOpaque = false;
    if (counts.size <= 256) {
      const key = ((r << 24) | (g << 16) | (b << 8) | a) >>> 0;
      counts.set(key, (counts.get(key) ?? 0) + 1);
    }
  }

  // Grey + opaque: plain grey beats a palette (same 1 byte per pixel, no
  // PLTE overhead, values already smooth).
  if (allGrey && allOpaque) {
    const rows = new Uint8Array(npix);
    for (let i = 0; i < npix; i++) rows[i] = rgba[i * 4];
    return { colorType: 0, bpp: 1, rows, rowStride: width, palette: null, trns: null };
  }

  if (counts.size <= 256) {
    // Palette: order entries by colour value so similar colours get nearby
    // indices (spatial smoothness survives filtering); frequency order would
    // scramble gradients.
    const entries = [...counts.keys()].sort((p, q) => (p < q ? -1 : 1));
    const indexOf = new Map();
    const palette = Buffer.alloc(entries.length * 3);
    const alphas = new Uint8Array(entries.length);
    entries.forEach((key, idx) => {
      indexOf.set(key, idx);
      palette[idx * 3] = (key >>> 24) & 0xff;
      palette[idx * 3 + 1] = (key >>> 16) & 0xff;
      palette[idx * 3 + 2] = (key >>> 8) & 0xff;
      alphas[idx] = key & 0xff;
    });
    const rows = new Uint8Array(npix);
    for (let i = 0; i < npix; i++) {
      const key = ((rgba[i * 4] << 24) | (rgba[i * 4 + 1] << 16) | (rgba[i * 4 + 2] << 8) | rgba[i * 4 + 3]) >>> 0;
      rows[i] = indexOf.get(key);
    }
    // tRNS: only up to the last palette entry with alpha < 255.
    let trns = null;
    let last = -1;
    for (let i = 0; i < alphas.length; i++) if (alphas[i] !== 255) last = i;
    if (last >= 0) trns = Buffer.from(alphas.subarray(0, last + 1));
    return { colorType: 3, bpp: 1, rows, rowStride: width, palette, trns };
  }

  if (allGrey) {
    const rows = new Uint8Array(npix * 2);
    for (let i = 0; i < npix; i++) {
      rows[i * 2] = rgba[i * 4];
      rows[i * 2 + 1] = rgba[i * 4 + 3];
    }
    return { colorType: 4, bpp: 2, rows, rowStride: width * 2, palette: null, trns: null };
  }
  if (allOpaque) {
    const rows = new Uint8Array(npix * 3);
    for (let i = 0; i < npix; i++) {
      rows[i * 3] = rgba[i * 4];
      rows[i * 3 + 1] = rgba[i * 4 + 1];
      rows[i * 3 + 2] = rgba[i * 4 + 2];
    }
    return { colorType: 2, bpp: 3, rows, rowStride: width * 3, palette: null, trns: null };
  }
  return { colorType: 6, bpp: 4, rows: rgba, rowStride: width * 4, palette: null, trns: null };
}

// ----------------------------------------------------------------- main ------
async function processInstance(id) {
  const png = decodePng(readFileSync(join(INPUT_DIR, id, 'image.png')));
  const rep = chooseRepresentation(png.width, png.height, png.rgba);
  const { width, height } = png;

  // (a) Whole-image strategies: rank all six by zlib level 6, re-deflate the
  // best three at level 9 with both the default and the filtered strategy.
  const ranked = [];
  for (let s = 0; s < 6; s++) {
    const data = filterRange(rep.rows, rep.rowStride, rep.bpp, 0, height, s);
    ranked.push({ data, size6: deflateSync(data, { level: 6 }).length });
  }
  ranked.sort((a, b) => a.size6 - b.size6);
  let best = null; // { data, strategy, size }
  const consider = (data, strategy) => {
    const compressed = deflateSync(data, { level: 9, strategy });
    if (best === null || compressed.length < best.size) {
      best = { data, strategy, size: compressed.length, compressed };
    }
  };
  for (const cand of ranked.slice(0, 3)) {
    consider(cand.data, zlibConstants.Z_DEFAULT_STRATEGY);
    consider(cand.data, Z_FILTERED);
  }

  // (b) Per-band filters: 45-row bands, best of filters 0/1/2/4 and the
  // adaptive filter, ranked by level 9 on the band alone (filter 3, Average,
  // never wins whole-image), then the assembled image at level 9 with both
  // strategies.
  const BAND_ROWS = 45;
  const parts = [];
  for (let y0 = 0; y0 < height; y0 += BAND_ROWS) {
    const y1 = Math.min(height, y0 + BAND_ROWS);
    let bandBest = null;
    for (const f of [0, 1, 2, 4, 5]) {
      const d = filterRange(rep.rows, rep.rowStride, rep.bpp, y0, y1, f);
      const s9 = deflateSync(d, { level: 9 }).length;
      if (bandBest === null || s9 < bandBest.size9) bandBest = { data: d, size9: s9 };
    }
    parts.push(bandBest.data);
  }
  const bandData = Buffer.concat(parts);
  consider(bandData, zlibConstants.Z_DEFAULT_STRATEGY);
  consider(bandData, Z_FILTERED);

  // (c) Fresh Huffman trees every 90 rows on the winner.
  const split = await deflateSplit(best.data, rep.rowStride + 1, 90, 9, best.strategy);
  if (split.length < best.size) best = { ...best, size: split.length, compressed: split };

  const out = encodePng(width, height, rep.colorType, rep.palette, rep.trns, best.compressed);
  mkdirSync(join(OUTPUT_DIR, id), { recursive: true });
  writeFileSync(join(OUTPUT_DIR, id, 'image.png'), out);
  return { id, colorType: rep.colorType, bytes: out.length };
}

const ids = readdirSync(INPUT_DIR).sort();
for (const id of ids) {
  const r = await processInstance(id);
  console.log(r.id + ' type=' + r.colorType + ' bytes=' + r.bytes);
}
