// PNG Squeeze: lossless PNG compressor.
// Optimal-parsing deflate (zopfli-style) + per-row filter search + colour-type reduction.
// Node 22, no dependencies. Deterministic: fixed work budgets, no clock / randomness.
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { inflateSync, deflateSync, constants } from 'node:zlib';

// ---------------------------------------------------------------- CRC / Adler
const CRC_TABLE = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; t[n] = c; }
  return t;
})();
function crc32(bytes, start, end) {
  let c = -1;
  for (let i = start; i < end; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}
function adler32(bytes) {
  let a = 1, b = 0;
  for (let i = 0; i < bytes.length;) {
    const end = Math.min(bytes.length, i + 5552);
    for (; i < end; i++) { a += bytes[i]; b += a; }
    a %= 65521; b %= 65521;
  }
  return ((b << 16) | a) >>> 0;
}

// ---------------------------------------------------------------- PNG decode (to RGBA)
function paeth(a, b, c) {
  const p = a + b - c;
  const pa = p > a ? p - a : a - p;
  const pb = p > b ? p - b : b - p;
  const pc = p > c ? p - c : c - p;
  if (pa <= pb && pa <= pc) return a;
  return pb <= pc ? b : c;
}
function decodePng(bytes) {
  let at = 8;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let width = 0, height = 0, colourType = 0;
  let palette = null, trns = null;
  const idat = [];
  while (at < bytes.length) {
    const len = view.getUint32(at);
    const type = String.fromCharCode(bytes[at + 4], bytes[at + 5], bytes[at + 6], bytes[at + 7]);
    const data = bytes.subarray(at + 8, at + 8 + len);
    at += 12 + len;
    if (type === 'IHDR') { width = (data[0] << 24) | (data[1] << 16) | (data[2] << 8) | data[3]; height = (data[4] << 24) | (data[5] << 16) | (data[6] << 8) | data[7]; colourType = data[9]; }
    else if (type === 'PLTE') palette = data;
    else if (type === 'tRNS') trns = data;
    else if (type === 'IDAT') idat.push(data);
    else if (type === 'IEND') break;
  }
  const raw = inflateSync(idat.length === 1 ? idat[0] : Buffer.concat(idat));
  const ch = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 }[colourType];
  const stride = width * ch;
  const samples = new Uint8Array(width * height * ch);
  for (let y = 0; y < height; y++) {
    const ft = raw[y * (stride + 1)];
    const src = y * (stride + 1) + 1;
    const cur = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
    for (let i = 0; i < stride; i++) {
      const v = raw[src + i];
      let s;
      if (ft === 0) s = v;
      else if (ft === 1) s = v + (i >= ch ? cur[i - ch] : 0);
      else if (ft === 2) s = v + (prev === null ? 0 : prev[i]);
      else if (ft === 3) s = v + (((i >= ch ? cur[i - ch] : 0) + (prev === null ? 0 : prev[i])) >> 1);
      else {
        const a = i >= ch ? cur[i - ch] : 0;
        const b = prev === null ? 0 : prev[i];
        const c = prev !== null && i >= ch ? prev[i - ch] : 0;
        s = v + paeth(a, b, c);
      }
      cur[i] = s & 0xff;
    }
  }
  // expand samples to RGBA
  const rgba = new Uint8Array(width * height * 4);
  if (colourType === 6) rgba.set(samples);
  else if (colourType === 2) {
    const key = trns === null ? -1 : (trns[1] << 16) | (trns[3] << 8) | trns[5];
    for (let i = 0, d = 0; i < width * height; i++, d += 4) {
      rgba[d] = samples[i * 3]; rgba[d + 1] = samples[i * 3 + 1]; rgba[d + 2] = samples[i * 3 + 2];
      rgba[d + 3] = ((samples[i * 3] << 16) | (samples[i * 3 + 1] << 8) | samples[i * 3 + 2]) === key ? 0 : 255;
    }
  } else if (colourType === 0) {
    const key = trns === null ? -1 : trns[1];
    for (let i = 0, d = 0; i < width * height; i++, d += 4) {
      const g = samples[i];
      rgba[d] = g; rgba[d + 1] = g; rgba[d + 2] = g; rgba[d + 3] = g === key ? 0 : 255;
    }
  } else if (colourType === 4) {
    for (let i = 0, d = 0; i < width * height; i++, d += 4) {
      const g = samples[i * 2];
      rgba[d] = g; rgba[d + 1] = g; rgba[d + 2] = g; rgba[d + 3] = samples[i * 2 + 1];
    }
  } else {
    for (let i = 0, d = 0; i < width * height; i++, d += 4) {
      const e = samples[i] * 3;
      rgba[d] = palette[e]; rgba[d + 1] = palette[e + 1]; rgba[d + 2] = palette[e + 2];
      rgba[d + 3] = trns !== null && samples[i] < trns.length ? trns[samples[i]] : 255;
    }
  }
  return { rgba, width, height };
}

// ---------------------------------------------------------------- PNG encode
function pngOf(chunks) {
  let size = 8;
  for (const [, data] of chunks) size += 12 + data.length;
  const out = new Uint8Array(size);
  const view = new DataView(out.buffer);
  out.set([137, 80, 78, 71, 13, 10, 26, 10], 0);
  let at = 8;
  for (const [type, data] of chunks) {
    view.setUint32(at, data.length);
    out[at + 4] = type.charCodeAt(0); out[at + 5] = type.charCodeAt(1); out[at + 6] = type.charCodeAt(2); out[at + 7] = type.charCodeAt(3);
    out.set(data, at + 8);
    view.setUint32(at + 8 + data.length, crc32(out, at + 4, at + 8 + data.length));
    at += 12 + data.length;
  }
  return out;
}
function ihdrOf(width, height, colourType) {
  const d = new Uint8Array(13);
  const v = new DataView(d.buffer);
  v.setUint32(0, width); v.setUint32(4, height);
  d[8] = 8; d[9] = colourType;
  return d;
}

// ---------------------------------------------------------------- image analysis
function analyse(rgba) {
  const n = rgba.length >>> 2;
  const u32 = rgba.byteOffset % 4 === 0 ? new Uint32Array(rgba.buffer, rgba.byteOffset, n) : new Uint32Array(rgba.slice().buffer);
  let opaque = true, grey = true;
  const counts = new Map();
  let many = false;
  for (let i = 0, d = 0; i < n; i++, d += 4) {
    if (rgba[d + 3] !== 255) opaque = false;
    if (rgba[d] !== rgba[d + 1] || rgba[d] !== rgba[d + 2]) grey = false;
    if (!many) {
      const c = u32[i];
      const k = counts.get(c);
      if (k === undefined) { if (counts.size === 256) many = true; else counts.set(c, 1); }
      else counts.set(c, k + 1);
    }
  }
  let colours = null;
  if (!many) {
    colours = [...counts.keys()].map((c) => {
      const b = new Uint8Array(Uint32Array.of(c).buffer);
      return { rgba: [b[0], b[1], b[2], b[3]], word: c, count: counts.get(c) };
    });
  }
  return { opaque, grey, colours };
}
function transparentKey(rgba, grey) {
  let key = -1;
  for (let d = 0; d < rgba.length; d += 4) {
    const a = rgba[d + 3];
    if (a === 255) continue;
    if (a !== 0) return null;
    const v = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
    if (key === -1) key = v; else if (key !== v) return null;
  }
  if (key === -1) return null;
  for (let d = 0; d < rgba.length; d += 4) {
    if (rgba[d + 3] !== 255) continue;
    const v = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
    if (v === key) return null;
  }
  return key;
}
function samplesOf(rgba, ct) {
  const n = rgba.length >>> 2;
  if (ct === 6) return rgba;
  const ch = ct === 0 ? 1 : ct === 4 ? 2 : 3;
  const out = new Uint8Array(n * ch);
  for (let i = 0, d = 0, s = 0; i < n; i++, d += 4, s += ch) {
    if (ct === 0) out[s] = rgba[d];
    else if (ct === 4) { out[s] = rgba[d]; out[s + 1] = rgba[d + 3]; }
    else { out[s] = rgba[d]; out[s + 1] = rgba[d + 1]; out[s + 2] = rgba[d + 2]; }
  }
  return out;
}
function paletteForm(rgba, colours, order) {
  const lum = (c) => 299 * c.rgba[0] + 587 * c.rgba[1] + 114 * c.rgba[2];
  const entries = [...colours].sort((x, y) => {
    const ta = x.rgba[3] === 255 ? 1 : 0;
    const tb = y.rgba[3] === 255 ? 1 : 0;
    if (ta !== tb) return ta - tb;
    if (ta === 0 && x.rgba[3] !== y.rgba[3]) return x.rgba[3] - y.rgba[3];
    if (order === 'luminance') return lum(x) - lum(y) || x.word - y.word;
    return y.count - x.count || x.word - y.word;
  });
  const index = new Map(entries.map((c, i) => [c.word, i]));
  const plte = new Uint8Array(entries.length * 3);
  let transparent = 0;
  entries.forEach((c, i) => {
    plte[i * 3] = c.rgba[0]; plte[i * 3 + 1] = c.rgba[1]; plte[i * 3 + 2] = c.rgba[2];
    if (c.rgba[3] !== 255) transparent = i + 1;
  });
  const trns = transparent === 0 ? null : Uint8Array.from(entries.slice(0, transparent), (c) => c.rgba[3]);
  const n = rgba.length >>> 2;
  const u32 = rgba.byteOffset % 4 === 0 ? new Uint32Array(rgba.buffer, rgba.byteOffset, n) : new Uint32Array(rgba.slice().buffer);
  const indices = new Uint8Array(n);
  for (let i = 0; i < n; i++) indices[i] = index.get(u32[i]);
  return { colourType: 3, bpp: 1, samples: indices, plte, trns };
}
function formsOf(rgba) {
  const { opaque, grey, colours } = analyse(rgba);
  const forms = [];
  if (colours !== null) {
    forms.push(paletteForm(rgba, colours, 'count'));
    forms.push(paletteForm(rgba, colours, 'luminance'));
    if (!grey) return forms;
  }
  const key = opaque ? null : transparentKey(rgba, grey);
  let ct, trns = null;
  if (grey) {
    ct = opaque || key !== null ? 0 : 4;
    if (key !== null) trns = Uint8Array.of(0, key);
  } else {
    ct = opaque || key !== null ? 2 : 6;
    if (key !== null) trns = Uint8Array.of(0, key >>> 16, 0, (key >>> 8) & 0xff, 0, key & 0xff);
  }
  const bpp = { 0: 1, 2: 3, 4: 2, 6: 4 }[ct];
  forms.push({ colourType: ct, bpp, samples: samplesOf(rgba, ct), plte: null, trns });
  return forms;
}

// ---------------------------------------------------------------- filters
function filterRow(type, cur, prev, bpp, out) {
  const n = cur.length;
  if (type === 0) out.set(cur);
  else if (type === 1) { for (let i = 0; i < n; i++) out[i] = cur[i] - (i >= bpp ? cur[i - bpp] : 0); }
  else if (type === 2) { for (let i = 0; i < n; i++) out[i] = cur[i] - (prev === null ? 0 : prev[i]); }
  else if (type === 3) { for (let i = 0; i < n; i++) out[i] = cur[i] - (((i >= bpp ? cur[i - bpp] : 0) + (prev === null ? 0 : prev[i])) >> 1); }
  else {
    for (let i = 0; i < n; i++) {
      const a = i >= bpp ? cur[i - bpp] : 0;
      const b = prev === null ? 0 : prev[i];
      const c = prev !== null && i >= bpp ? prev[i - bpp] : 0;
      out[i] = cur[i] - paeth(a, b, c);
    }
  }
}
function signedSum(row) {
  let s = 0;
  for (let i = 0; i < row.length; i++) { const v = row[i]; s += v < 128 ? v : 256 - v; }
  return s;
}
function pairsOf(row, seen, stamp) {
  let n = 0;
  for (let i = 1; i < row.length; i++) {
    const pair = (row[i - 1] << 8) | row[i];
    if (seen[pair] !== stamp) { seen[pair] = stamp; n++; }
  }
  return n;
}

// Screen one form's filter strategies {0, pairs, brute} by zlib level 6 size.
// Returns {raw, choice, zbytes}.
function screenForm(form, width, height) {
  const { samples, bpp } = form;
  const stride = width * bpp;
  const size = height * (stride + 1);
  const raw0 = new Uint8Array(size);
  const rawPairs = new Uint8Array(size);
  const rawBrute = new Uint8Array(size);
  const trial = Array.from({ length: 5 }, () => new Uint8Array(stride));
  const rowBuf = new Uint8Array(stride + 1);
  const seen = new Uint32Array(65536);
  let stamp = 0;
  for (let y = 0; y < height; y++) {
    const cur = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
    const at = y * (stride + 1);
    // filter 0 stream: samples as-is
    raw0[at] = 0;
    raw0.set(cur, at + 1);
    // all five variants
    for (let t = 0; t < 5; t++) filterRow(t, cur, prev, bpp, trial[t]);
    // pairs: fewest distinct byte pairs
    let pt = 0, pbest = Infinity;
    for (let t = 0; t < 5; t++) {
      const c = pairsOf(trial[t], seen, ++stamp);
      if (c < pbest) { pbest = c; pt = t; }
    }
    rawPairs[at] = pt;
    rawPairs.set(trial[pt], at + 1);
    // brute: smallest zlib level-4 size given previous 32 KiB
    const before = rawBrute.subarray(Math.max(0, at - 32768), at);
    let bt = 0, bbest = Infinity;
    for (let t = 0; t < 5; t++) {
      rowBuf[0] = t; rowBuf.set(trial[t], 1);
      const c = deflateSync(rowBuf, before.length === 0 ? { level: 4, memLevel: 9 } : { level: 4, memLevel: 9, dictionary: before }).length;
      if (c < bbest) { bbest = c; bt = t; }
    }
    rawBrute[at] = bt;
    rawBrute.set(trial[bt], at + 1);
  }
  const z0 = deflateSync(raw0, { level: 6, memLevel: 8 }).length;
  const zp = deflateSync(rawPairs, { level: 6, memLevel: 8 }).length;
  const zb = deflateSync(rawBrute, { level: 6, memLevel: 8 }).length;
  if (z0 <= zp && z0 <= zb) return { raw: raw0, choice: 0, zbytes: z0 };
  if (zp <= zb) return { raw: rawPairs, choice: 'pairs', zbytes: zp };
  return { raw: rawBrute, choice: 'brute', zbytes: zb };
}

// ---------------------------------------------------------------- deflate tables
const LEN_BASE = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];
const LEN_EXTRA = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0];
const DIST_BASE = [1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577];
const DIST_EXTRA = [0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13];
const LEN_SYM = new Int32Array(259);
const LEN_SYM_MAX = new Int32Array(29);
for (let s = 0; s < 29; s++) {
  const lo = LEN_BASE[s];
  const hi = s === 28 ? 258 : LEN_BASE[s + 1] - 1;
  LEN_SYM_MAX[s] = hi;
  for (let L = lo; L <= hi; L++) LEN_SYM[L] = s;
}
LEN_SYM[258] = 28;
const DIST_SYM = new Int32Array(32769);
for (let s = 0; s < 30; s++) {
  const lo = DIST_BASE[s];
  const hi = s === 29 ? 32768 : DIST_BASE[s + 1] - 1;
  for (let d = lo; d <= hi; d++) DIST_SYM[d] = s;
}
const FIXED_LITLEN = new Uint8Array(288);
for (let i = 0; i < 144; i++) FIXED_LITLEN[i] = 8;
for (let i = 144; i < 256; i++) FIXED_LITLEN[i] = 9;
for (let i = 256; i < 280; i++) FIXED_LITLEN[i] = 7;
for (let i = 280; i < 288; i++) FIXED_LITLEN[i] = 8;

// ---------------------------------------------------------------- Huffman (length-limited, Kraft-exact)
function buildLengths(freq, maxBits) {
  const n = freq.length;
  const len = new Uint8Array(n);
  let nz = 0;
  for (let i = 0; i < n; i++) if (freq[i] > 0) nz++;
  if (nz === 0) return len;
  if (nz === 1) { for (let i = 0; i < n; i++) if (freq[i] > 0) len[i] = 1; return len; }
  const heap = new Int32Array(2 * n + 2);
  const heapFreq = new Float64Array(2 * n + 2);
  let heapLen = 0;
  const push = (sym, f) => {
    heapLen++; let i = heapLen; heap[i] = sym; heapFreq[i] = f;
    while (i > 1) { const p = i >> 1; if (heapFreq[p] <= heapFreq[i]) break; const t = heap[p]; heap[p] = heap[i]; heap[i] = t; const tf = heapFreq[p]; heapFreq[p] = heapFreq[i]; heapFreq[i] = tf; i = p; }
  };
  const pop = () => {
    const top = heap[1], tf = heapFreq[1];
    heap[1] = heap[heapLen]; heapFreq[1] = heapFreq[heapLen]; heapLen--;
    let i = 1;
    for (;;) {
      let c = i * 2; if (c > heapLen) break;
      if (c + 1 <= heapLen && heapFreq[c + 1] < heapFreq[c]) c++;
      if (heapFreq[i] <= heapFreq[c]) break;
      const t = heap[c]; heap[c] = heap[i]; heap[i] = t; const tff = heapFreq[c]; heapFreq[c] = heapFreq[i]; heapFreq[i] = tff; i = c;
    }
    return [top, tf];
  };
  for (let i = 0; i < n; i++) if (freq[i] > 0) push(i, freq[i]);
  const leftChild = new Int32Array(2 * n);
  const rightChild = new Int32Array(2 * n);
  let next = n;
  while (heapLen > 1) {
    const [s1, f1] = pop();
    const [s2, f2] = pop();
    leftChild[next] = s1; rightChild[next] = s2;
    push(next, f1 + f2);
    next++;
  }
  const assign = (node, d) => {
    if (node < n) { len[node] = d; return; }
    assign(leftChild[node], d + 1); assign(rightChild[node], d + 1);
  };
  assign(heap[1], 0);
  const blCount = new Int32Array(maxBits + 1);
  for (let i = 0; i < n; i++) {
    if (len[i] > maxBits) len[i] = maxBits;
    if (len[i] > 0) blCount[len[i]]++;
  }
  // Exact Kraft repair: after clamping, Kraft = 1 + E where E is an integer number of
  // 2^-maxBits units (the clamped leaves group into full subtrees under depth maxBits).
  // Each step (blCount[m]--, blCount[m+1]+=2, blCount[maxBits]--) drops Kraft by exactly
  // one unit while keeping the code count; run it exactly E times.
  let kUnits = 0;
  for (let b = 1; b <= maxBits; b++) kUnits += blCount[b] * 2 ** (maxBits - b);
  let excess = kUnits - 2 ** maxBits;
  while (excess > 0) {
    let m = maxBits - 1;
    while (m > 0 && blCount[m] === 0) m--;
    if (m === 0) break;
    blCount[m]--; blCount[m + 1] += 2; blCount[maxBits]--;
    excess--;
  }
  const order = [];
  for (let i = 0; i < n; i++) if (freq[i] > 0) order.push(i);
  order.sort((a, b) => freq[b] - freq[a]);
  len.fill(0);
  let idx = 0;
  for (let bits = 1; bits <= maxBits; bits++) {
    for (let k = 0; k < blCount[bits]; k++) len[order[idx++]] = bits;
  }
  return len;
}
function canonicalCodes(lengths) {
  const n = lengths.length;
  const blCount = new Int32Array(16);
  for (let i = 0; i < n; i++) blCount[lengths[i]]++;
  const nextCode = new Int32Array(16);
  let code = 0;
  for (let b = 1; b < 16; b++) { code = (code + blCount[b - 1]) << 1; nextCode[b] = code; }
  const codes = new Int32Array(n);
  for (let i = 0; i < n; i++) { const l = lengths[i]; if (l) { codes[i] = nextCode[l]; nextCode[l]++; } }
  return codes;
}
function reverseBits(code, len) {
  let r = 0;
  for (let i = 0; i < len; i++) { r = (r << 1) | (code & 1); code >>= 1; }
  return r;
}

// ---------------------------------------------------------------- optimal-parsing deflate
const HASH_BITS = 16;
const HASH_MASK = (1 << HASH_BITS) - 1;
const MAX_CHAIN = 128;
const LONG_CUT = 64;

// Length of the match between positions a and b (a > b), up to maxL. Word-compared when aligned.
function matchLen(data, u32, a, b, maxL) {
  let k = 0;
  if ((a & 3) === (b & 3)) {
    while (k < maxL && ((a + k) & 3) !== 0) {
      if (data[a + k] !== data[b + k]) return k;
      k++;
    }
    const aw = (a + k) >> 2, bw = (b + k) >> 2;
    const words = (maxL - k) >> 2;
    let w2 = 0;
    while (w2 < words) { if (u32[aw + w2] !== u32[bw + w2]) break; w2++; }
    k += w2 * 4;
  }
  while (k < maxL && data[a + k] === data[b + k]) k++;
  return k;
}

function hash4(data, i) {
  let h = data[i];
  h = (h * 31 + data[i + 1]) | 0;
  h = (h * 31 + data[i + 2]) | 0;
  h = (h * 31 + data[i + 3]) | 0;
  return ((h * 2654435761) >>> 16) & HASH_MASK;
}

function optimalParse(data, litCost, lenCost, distCost, opts = {}) {
  const MAX_CHAIN_O = opts.maxChain ?? MAX_CHAIN;
  const LONG_CUT_O = opts.longCut ?? LONG_CUT;
  const n = data.length;
  const aligned = data.byteOffset % 4 === 0 ? data : data.slice();
  const u32 = new Uint32Array(aligned.buffer, aligned.byteOffset, aligned.length >> 2);
  // nextDiff[i]: first index > i whose byte differs from data[i], or n.
  const nextDiff = new Int32Array(n + 1);
  nextDiff[n] = n;
  for (let i = n - 1; i >= 0; i--) nextDiff[i] = i + 1 < n && data[i] === data[i + 1] ? nextDiff[i + 1] : i + 1;
  const head = new Int32Array(1 << HASH_BITS).fill(-1);
  const prev = new Int32Array(n);
  const cost = new Float64Array(n + 1);
  const choice = new Int32Array(n + 1);
  for (let i = 1; i <= n; i++) cost[i] = Infinity;
  // improvement pairs: (length, dist), increasing length, increasing dist (chain order)
  const impLen = new Int32Array(300);
  const impDist = new Int32Array(300);
  const distFor = (impCount, L) => {
    for (let k = 0; k < impCount; k++) if (impLen[k] >= L) return impDist[k];
    return impDist[impCount - 1];
  };
  for (let i = 0; i < n; i++) {
    const c = cost[i];
    let bestLen = 0, impCount = 0;
    if (i + 4 <= n) {
      // fast path: a run of >= 258 identical bytes -> max match at dist 1, cheapest dist.
      if (data[i] === data[i - 1] && nextDiff[i] - i >= 258) {
        bestLen = 258;
        impLen[0] = 258; impDist[0] = 1; impCount = 1;
        const h = hash4(data, i);
        prev[i] = head[h]; head[h] = i;
      } else {
        const h = hash4(data, i);
        let cand = head[h];
        let chain = 0, limit = MAX_CHAIN_O, bl = 0;
        while (cand !== -1 && chain < limit) {
          const dist = i - cand;
          if (dist > 32768) break;
          const maxL = Math.min(258, n - i);
          let m;
          if (dist === 1) {
            m = Math.min(nextDiff[i] - i, maxL);
          } else {
            // Prune: to beat the current best length bl, the candidate must match
            // at offset bl. A single byte check rejects most candidates cheaply.
            // Safe for sublen: any length this candidate could supply is already
            // covered at a smaller distance by the candidate that set bl.
            if (bl > 0 && (cand + bl >= n || data[cand + bl] !== data[i + bl])) {
              cand = prev[cand];
              chain++;
              continue;
            }
            m = matchLen(data, u32, i, cand, maxL);
          }
          if (m > bl) {
            impLen[impCount] = m; impDist[impCount] = dist; impCount++;
            bl = m;
            if (m >= 258) break;
            if (m >= 32) limit = 8;
            if (m >= 128) break;
          }
          cand = prev[cand];
          chain++;
        }
        bestLen = bl;
        prev[i] = head[h]; head[h] = i;
      }
    }
    if (bestLen >= 3) {
      if (!opts.full && bestLen >= LONG_CUT_O) {
        const L = bestLen;
        const d = distFor(impCount, L);
        const ds = DIST_SYM[d];
        const mc = c + lenCost[LEN_SYM[L]] + LEN_EXTRA[LEN_SYM[L]] + distCost[ds] + DIST_EXTRA[ds];
        if (mc < cost[i + L]) { cost[i + L] = mc; choice[i + L] = (L << 16) | d; }
      } else if (opts.full) {
        for (let L = bestLen; L >= 3; L--) {
          const d = distFor(impCount, L);
          const ds = DIST_SYM[d];
          const ls = LEN_SYM[L];
          const mc = c + lenCost[ls] + LEN_EXTRA[ls] + distCost[ds] + DIST_EXTRA[ds];
          if (mc < cost[i + L]) { cost[i + L] = mc; choice[i + L] = (L << 16) | d; }
        }
      } else {
        for (let s = 28; s >= 0; s--) {
          if (LEN_BASE[s] > bestLen) continue;
          const L = Math.min(bestLen, LEN_SYM_MAX[s]);
          const d = distFor(impCount, L);
          const ds = DIST_SYM[d];
          const mc = c + lenCost[s] + LEN_EXTRA[s] + distCost[ds] + DIST_EXTRA[ds];
          if (mc < cost[i + L]) { cost[i + L] = mc; choice[i + L] = (L << 16) | d; }
        }
      }
    }
    const lc = c + litCost[data[i]];
    if (lc < cost[i + 1]) { cost[i + 1] = lc; choice[i + 1] = (1 << 16) | 0; }
  }
  const syms = [];
  let j = n;
  while (j > 0) {
    const ch = choice[j];
    const len = ch >>> 16, dist = ch & 0xffff;
    if (dist === 0) { syms.push({ sym: data[j - 1], len: 1, dist: 0 }); j -= 1; }
    else { syms.push({ sym: 257 + LEN_SYM[len], len, dist }); j -= len; }
  }
  syms.reverse();
  return syms;
}

// ---------------------------------------------------------------- bit writer + block encoder
class BitWriter {
  constructor(cap) { this.out = new Uint8Array(cap); this.pos = 0; this.bitbuf = 0; this.bitcnt = 0; }
  write(code, len) {
    this.bitbuf |= code << this.bitcnt;
    this.bitcnt += len;
    while (this.bitcnt >= 8) { this.out[this.pos++] = this.bitbuf & 0xff; this.bitbuf >>>= 8; this.bitcnt -= 8; }
  }
  writeSym(code, len) { this.write(reverseBits(code, len), len); }
  flush() { if (this.bitcnt > 0) { this.out[this.pos++] = this.bitbuf & 0xff; this.bitbuf = 0; this.bitcnt = 0; } }
}
const CL_ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];
function writeDynamicHeader(bw, litLen, distLen) {
  const all = new Uint8Array(316);
  all.set(litLen.subarray(0, 286));
  all.set(distLen.subarray(0, 30), 286);
  let hlit = 286, hdist = 30;
  while (hlit > 257 && all[hlit - 1] === 0) hlit--;
  while (hdist > 1 && all[286 + hdist - 1] === 0) hdist--;
  const seq = [];
  for (let i = 0; i < hlit + hdist; i++) {
    const v = all[i];
    let run = 1;
    while (i + run < hlit + hdist && all[i + run] === v) run++;
    if (v === 0) {
      let r = run;
      while (r >= 11) { const take = Math.min(r, 138); seq.push([18, take]); r -= take; }
      if (r >= 3) { seq.push([17, r]); r = 0; }
      while (r-- > 0) seq.push([0, 0]);
    } else {
      seq.push([v, 0]);
      let r = run - 1;
      while (r >= 3) { const take = Math.min(r, 6); seq.push([16, take]); r -= take; }
      while (r-- > 0) seq.push([v, 0]);
    }
    i += run - 1;
  }
  const clFreq = new Int32Array(19);
  for (const [s] of seq) clFreq[s]++;
  const clLen = buildLengths(clFreq, 7);
  const clCodes = canonicalCodes(clLen);
  let hclen = 19;
  while (hclen > 4 && clLen[CL_ORDER[hclen - 1]] === 0) hclen--;
  bw.write(hlit - 257, 5);
  bw.write(hdist - 1, 5);
  bw.write(hclen - 4, 4);
  for (let k = 0; k < hclen; k++) bw.write(clLen[CL_ORDER[k]], 3);
  for (const [s, extra] of seq) {
    bw.writeSym(clCodes[s], clLen[s]);
    if (s === 16) bw.write(extra - 3, 2);
    else if (s === 17) bw.write(extra - 3, 3);
    else if (s === 18) bw.write(extra - 11, 7);
  }
}
function writeSymbols(bw, syms, a, b, litCodes, litLen, distCodes, distLen) {
  for (let i = a; i < b; i++) {
    const s = syms[i];
    if (s.dist === 0) bw.writeSym(litCodes[s.sym], litLen[s.sym]);
    else {
      const ls = s.sym - 257;
      bw.writeSym(litCodes[s.sym], litLen[s.sym]);
      if (LEN_EXTRA[ls]) bw.write(s.len - LEN_BASE[ls], LEN_EXTRA[ls]);
      const ds = DIST_SYM[s.dist];
      bw.writeSym(distCodes[ds], distLen[ds]);
      if (DIST_EXTRA[ds]) bw.write(s.dist - DIST_BASE[ds], DIST_EXTRA[ds]);
    }
  }
  bw.writeSym(litCodes[256], litLen[256]);
}
// Encode the symbol sequence as deflate with blocks of ~blockBytes of input each.
// Returns the raw deflate bytes (no zlib wrapper).
function encodeBlocks(syms, blockBytes) {
  // input position of each symbol
  const posOf = new Int32Array(syms.length + 1);
  {
    let p = 0;
    for (let i = 0; i < syms.length; i++) { posOf[i] = p; p += syms[i].len; }
    posOf[syms.length] = p;
  }
  const total = posOf[syms.length];
  const bounds = [0];
  for (let p = blockBytes; p < total; p += blockBytes) bounds.push(p);
  bounds.push(total);
  // symbol index for each bound (first symbol starting at or after the bound)
  const symIdx = bounds.map((p) => {
    let lo = 0, hi = syms.length;
    while (lo < hi) { const mid = (lo + hi) >> 1; if (posOf[mid] < p) lo = mid + 1; else hi = mid; }
    return lo;
  });
  // drop duplicate/empty blocks (a bound inside a symbol maps to the same index)
  const cuts = [0];
  for (let k = 1; k < symIdx.length; k++) if (symIdx[k] > cuts[cuts.length - 1]) cuts.push(symIdx[k]);
  if (cuts[cuts.length - 1] !== syms.length) cuts.push(syms.length);
  const bw = new BitWriter(syms.length * 6 + 8192);
  for (let b = 0; b < cuts.length - 1; b++) {
    const a = cuts[b], c = cuts[b + 1];
    const isLast = b === cuts.length - 2;
    const lf = new Int32Array(288), df = new Int32Array(30);
    for (let i = a; i < c; i++) {
      const s = syms[i];
      if (s.dist === 0) lf[s.sym]++; else { lf[s.sym]++; df[DIST_SYM[s.dist]]++; }
    }
    lf[256] = 1;
    const litLen = buildLengths(lf, 15);
    const distLen = buildLengths(df, 15);
    const litCodes = canonicalCodes(litLen);
    const distCodes = canonicalCodes(distLen);
    bw.write(isLast ? 1 : 0, 1);
    bw.write(2, 2);
    writeDynamicHeader(bw, litLen, distLen);
    writeSymbols(bw, syms, a, c, litCodes, litLen, distCodes, distLen);
  }
  bw.flush();
  return bw.out.subarray(0, bw.pos);
}
function zlibWrap(deflate, raw) {
  const out = new Uint8Array(2 + deflate.length + 4);
  out[0] = 0x78; out[1] = 0x9c;
  out.set(deflate, 2);
  const ad = adler32(raw);
  out[2 + deflate.length] = (ad >>> 24) & 0xff;
  out[3 + deflate.length] = (ad >>> 16) & 0xff;
  out[4 + deflate.length] = (ad >>> 8) & 0xff;
  out[5 + deflate.length] = ad & 0xff;
  return out;
}

// ---------------------------------------------------------------- compress one image's filtered data
function compressRaw(raw) {
  const iters = 2;
  let litCost = new Float64Array(288), lenCost = new Float64Array(29), distCost = new Float64Array(30);
  for (let i = 0; i < 288; i++) litCost[i] = FIXED_LITLEN[i];
  for (let i = 0; i < 29; i++) lenCost[i] = FIXED_LITLEN[257 + i];
  for (let i = 0; i < 30; i++) distCost[i] = 5;
  let syms = null;
  for (let iter = 0; iter < iters; iter++) {
    syms = optimalParse(raw, litCost, lenCost, distCost);
    const lf = new Int32Array(288), df = new Int32Array(30);
    for (const s of syms) { if (s.dist === 0) lf[s.sym]++; else { lf[s.sym]++; df[DIST_SYM[s.dist]]++; } }
    lf[256] = 1;
    let totL = 0;
    for (let i = 0; i < 288; i++) totL += lf[i];
    let totD = 0;
    for (let i = 0; i < 30; i++) totD += df[i];
    litCost = new Float64Array(288);
    for (let i = 0; i < 288; i++) litCost[i] = lf[i] ? Math.log2(totL / lf[i]) : 15;
    lenCost = new Float64Array(29);
    for (let i = 0; i < 29; i++) lenCost[i] = lf[257 + i] ? Math.log2(totL / lf[257 + i]) : 15;
    distCost = new Float64Array(30);
    for (let i = 0; i < 30; i++) distCost[i] = df[i] ? Math.log2(totD / df[i]) : 15;
  }
  // block splitting: try one block and 256 KiB blocks, keep the smaller zlib stream
  let best = null;
  for (const bb of [0x7fffffff, 262144]) {
    const def = encodeBlocks(syms, bb);
    const zw = zlibWrap(def, raw);
    if (best === null || zw.length < best.length) best = zw;
  }
  // hybrid: zlib level-9 on the same filtered data sometimes wins (esp. rich/alpha);
  // keep whichever deflate stream is smaller. Level 9 is fast (~0.1-0.4 s/image).
  const z9 = deflateSync(raw, { level: 9, memLevel: 9 });
  if (z9.length < best.length) best = z9;
  return best;
}

// ---------------------------------------------------------------- main
const I = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const O = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
for (const id of readdirSync(I).sort()) {
  const { rgba, width, height } = decodePng(new Uint8Array(readFileSync(join(I, id, 'image.png'))));
  const forms = formsOf(rgba);
  let best = null;
  for (const form of forms) {
    const { raw, zbytes } = screenForm(form, width, height);
    const chunkBytes = (form.plte === null ? 0 : 12 + form.plte.length) + (form.trns === null ? 0 : 12 + form.trns.length);
    const total = zbytes + chunkBytes;
    if (best === null || total < best.total) best = { form, raw, total };
  }
  if (process.env.DEBUG) {
    const z9 = deflateSync(best.raw, { level: 9, memLevel: 9 }).length;
    const z6 = deflateSync(best.raw, { level: 6, memLevel: 8 }).length;
    console.log(id, 'ct', best.form.colourType, 'raw', best.raw.length, 'zlib6', z6, 'zlib9', z9);
  }
  const zlib = compressRaw(best.raw);
  if (process.env.DEBUG) console.log(id, 'mine-zlib', zlib.length);
  const chunks = [['IHDR', ihdrOf(width, height, best.form.colourType)]];
  if (best.form.plte !== null) chunks.push(['PLTE', best.form.plte]);
  if (best.form.trns !== null) chunks.push(['tRNS', best.form.trns]);
  chunks.push(['IDAT', zlib]);
  chunks.push(['IEND', new Uint8Array(0)]);
  const png = pngOf(chunks);
  mkdirSync(join(O, id), { recursive: true });
  writeFileSync(join(O, id, 'image.png'), png);
}
