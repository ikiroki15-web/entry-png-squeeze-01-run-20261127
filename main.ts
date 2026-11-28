// PNG squeeze: fresh implementation (from the kit spec only).
// Pipeline: decode stored RGBA PNG -> choose form (palette / grey / RGB / RGBA,
// tRNS key) -> per-row filter search (fixed / minsum / pairs / brute-force with
// real zlib cost) -> deflate: bounded optimal-parse DP (2 passes, hash chains,
// length-limited Huffman) hybrid with zlib level 9, smallest wins -> write PNG.
import { readFileSync, writeFileSync, mkdirSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { inflateSync, deflateSync, deflateRawSync } from 'node:zlib';

const W = 1280, H = 720;
const DEBUG = process.env.MAKEFUN_DEBUG === '1';
const t0 = Date.now();
const log = (...a) => { if (DEBUG) console.error(`[${((Date.now() - t0) / 1000).toFixed(2)}s]`, ...a); };

// ---------------------------------------------------------------- CRC / adler
const CRC_TABLE = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; t[n] = c; }
  return t;
})();
function crc32(bytes, start = 0, end = bytes.length) {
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

// ---------------------------------------------------------------- PNG io
const SIG = Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10);
const CHANNELS = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };
function paeth(a, b, c) {
  const p = a + b - c, pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  return pb <= pc ? b : c;
}
function decodePng(bytes) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let at = 8, header = null, palette = null, trns = null;
  const idat = [];
  while (at < bytes.length) {
    const len = view.getUint32(at);
    const type = String.fromCharCode(bytes[at + 4], bytes[at + 5], bytes[at + 6], bytes[at + 7]);
    const data = bytes.subarray(at + 8, at + 8 + len);
    at += 12 + len;
    if (type === 'IHDR') {
      header = { width: view.getUint32(at - len - 4 + 0) , height: 0, colourType: data[9] };
      const dv = new DataView(data.buffer, data.byteOffset, 13);
      header.width = dv.getUint32(0); header.height = dv.getUint32(4);
    } else if (type === 'PLTE') palette = data;
    else if (type === 'tRNS') trns = data;
    else if (type === 'IDAT') idat.push(data);
    else if (type === 'IEND') break;
  }
  const { width, height, colourType } = header;
  const bpp = CHANNELS[colourType];
  const stride = width * bpp;
  const raw = inflateSync(idat.length === 1 ? idat[0] : Buffer.concat(idat));
  const samples = new Uint8Array(height * stride);
  for (let y = 0; y < height; y++) {
    const ft = raw[y * (stride + 1)];
    const src = y * (stride + 1) + 1, o = y * stride, p = o - stride;
    if (ft === 0) samples.set(raw.subarray(src, src + stride), o);
    else if (ft === 1) for (let i = 0; i < stride; i++) samples[o + i] = raw[src + i] + (i >= bpp ? samples[o + i - bpp] : 0);
    else if (ft === 2) for (let i = 0; i < stride; i++) samples[o + i] = raw[src + i] + (y > 0 ? samples[p + i] : 0);
    else if (ft === 3) for (let i = 0; i < stride; i++) samples[o + i] = raw[src + i] + (((i >= bpp ? samples[o + i - bpp] : 0) + (y > 0 ? samples[p + i] : 0)) >> 1);
    else for (let i = 0; i < stride; i++) {
      const a = i >= bpp ? samples[o + i - bpp] : 0, b = y > 0 ? samples[p + i] : 0, c = y > 0 && i >= bpp ? samples[p + i - bpp] : 0;
      samples[o + i] = raw[src + i] + paeth(a, b, c);
    }
  }
  const n = width * height, rgba = new Uint8Array(n * 4);
  if (colourType === 6) rgba.set(samples);
  else if (colourType === 2) {
    const key = trns === null ? -1 : (trns[1] << 16) | (trns[3] << 8) | trns[5];
    for (let i = 0, s = 0, d = 0; i < n; i++, s += 3, d += 4) {
      rgba[d] = samples[s]; rgba[d + 1] = samples[s + 1]; rgba[d + 2] = samples[s + 2];
      rgba[d + 3] = ((samples[s] << 16) | (samples[s + 1] << 8) | samples[s + 2]) === key ? 0 : 255;
    }
  } else if (colourType === 0) {
    const key = trns === null ? -1 : trns[1];
    for (let i = 0, d = 0; i < n; i++, d += 4) { const g = samples[i]; rgba[d] = rgba[d + 1] = rgba[d + 2] = g; rgba[d + 3] = g === key ? 0 : 255; }
  } else if (colourType === 4) {
    for (let i = 0, s = 0, d = 0; i < n; i++, s += 2, d += 4) { rgba[d] = rgba[d + 1] = rgba[d + 2] = samples[s]; rgba[d + 3] = samples[s + 1]; }
  } else {
    const entries = palette.length / 3, lut = new Uint8Array(entries * 4);
    for (let e = 0; e < entries; e++) {
      lut[e * 4] = palette[e * 3]; lut[e * 4 + 1] = palette[e * 3 + 1]; lut[e * 4 + 2] = palette[e * 3 + 2];
      lut[e * 4 + 3] = trns !== null && e < trns.length ? trns[e] : 255;
    }
    for (let i = 0, d = 0; i < n; i++, d += 4) { const e = samples[i]; rgba[d] = lut[e * 4]; rgba[d + 1] = lut[e * 4 + 1]; rgba[d + 2] = lut[e * 4 + 2]; rgba[d + 3] = lut[e * 4 + 3]; }
  }
  return { width, height, rgba };
}
function pngOf(chunks) {
  let size = 8;
  for (const [, d] of chunks) size += 12 + d.length;
  const out = new Uint8Array(size), view = new DataView(out.buffer);
  out.set(SIG, 0);
  let at = 8;
  for (const [type, data] of chunks) {
    view.setUint32(at, data.length);
    for (let i = 0; i < 4; i++) out[at + 4 + i] = type.charCodeAt(i);
    out.set(data, at + 8);
    view.setUint32(at + 8 + data.length, crc32(out, at + 4, at + 8 + data.length));
    at += 12 + data.length;
  }
  return out;
}
function ihdrOf(width, height, ct) {
  const d = new Uint8Array(13), v = new DataView(d.buffer);
  v.setUint32(0, width); v.setUint32(4, height); d[8] = 8; d[9] = ct;
  return d;
}
function zlibWrap(rawDeflate, rawData) {
  const out = new Uint8Array(rawDeflate.length + 6);
  out[0] = 0x78; out[1] = 0x9c;
  out.set(rawDeflate, 2);
  new DataView(out.buffer).setUint32(2 + rawDeflate.length, adler32(rawData));
  return out;
}

// ---------------------------------------------------------------- deflate tables
const LEN_BASE = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];
const LEN_EXTRA = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0];
const DIST_BASE = [1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577];
const DIST_EXTRA = [0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13];
const LEN_SYM = new Uint16Array(259), LEN_EBITS = new Uint8Array(259);
for (let l = 3; l <= 258; l++) {
  let s = 0; while (s < 28 && LEN_BASE[s + 1] <= l) s++;
  LEN_SYM[l] = 257 + s; LEN_EBITS[l] = LEN_EXTRA[s];
}
const DIST_SYM = new Uint8Array(32769), DIST_EBITS = new Uint8Array(32769);
for (let d = 1; d <= 32768; d++) {
  let s = 0; while (s < 29 && DIST_BASE[s + 1] <= d) s++;
  DIST_SYM[d] = s; DIST_EBITS[d] = DIST_EXTRA[s];
}
const LEN_BOUNDS = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];

// ---------------------------------------------------------------- image analysis & forms
function analyse(rgba) {
  const n = rgba.length >>> 2;
  const u32 = new Uint32Array(rgba.buffer, rgba.byteOffset, n);
  let opaque = true, grey = true;
  const counts = new Map();
  let many = false;
  for (let i = 0, d = 0; i < n; i++, d += 4) {
    if (rgba[d + 3] !== 255) opaque = false;
    if (rgba[d] !== rgba[d + 1] || rgba[d] !== rgba[d + 2]) grey = false;
    if (!many) {
      const c = u32[i], k = counts.get(c);
      if (k === undefined) { if (counts.size === 256) many = true; else counts.set(c, 1); }
      else counts.set(c, k + 1);
    }
  }
  const colours = many ? null : [...counts.keys()].map((c) => {
    const b = new Uint8Array(Uint32Array.of(c).buffer);
    return { rgba: [b[0], b[1], b[2], b[3]], word: c, count: counts.get(c) };
  });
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
    const ta = x.rgba[3] === 255 ? 1 : 0, tb = y.rgba[3] === 255 ? 1 : 0;
    if (ta !== tb) return ta - tb;
    if (ta === 0 && x.rgba[3] !== y.rgba[3]) return x.rgba[3] - y.rgba[3];
    if (order === 'luminance') return lum(x) - lum(y) || x.word - y.word;
    if (order === 'first') return x.first - y.first;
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
  const u32 = new Uint32Array(rgba.buffer, rgba.byteOffset, n);
  const indices = new Uint8Array(n);
  for (let i = 0; i < n; i++) indices[i] = index.get(u32[i]);
  return { plte, trns, indices };
}
function formsOf(rgba) {
  const NOBRUTE = false;
  const { opaque, grey, colours } = analyse(rgba);
  const forms = [];
  if (colours !== null) {
    // first-occurrence rank for the 'first' ordering
    const seen = new Set(); let rank = 0;
    const u32 = new Uint32Array(rgba.buffer, rgba.byteOffset, rgba.length >>> 2);
    const first = new Map();
    for (let i = 0; i < u32.length; i++) if (!first.has(u32[i])) first.set(u32[i], rank++);
    for (const c of colours) c.first = first.get(c.word);
    for (const order of ['count', 'luminance', 'first']) {
      const p = paletteForm(rgba, colours, order);
      forms.push({ colourType: 3, bpp: 1, samples: p.indices, plte: p.plte, trns: p.trns, filters: order === 'count' ? [0] : (NOBRUTE || !PAL_BRUTE ? [0, 'minsum', 'pairs'] : [0, 'minsum', 'brute']) });
    }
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
  forms.push({ colourType: ct, bpp, samples: samplesOf(rgba, ct), plte: null, trns, filters: NOBRUTE ? [0, 1, 2, 3, 4, 'minsum', 'pairs'] : [0, 1, 2, 3, 4, 'minsum', 'pairs', 'brute'] });
  return forms;
}

// ---------------------------------------------------------------- filters
function paethF(a, b, c) {
  const p = a + b - c, pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  return pb <= pc ? b : c;
}
function filterRow(type, cur, prev, bpp, out) {
  const n = cur.length;
  if (type === 0) out.set(cur);
  else if (type === 1) for (let i = 0; i < n; i++) out[i] = cur[i] - (i >= bpp ? cur[i - bpp] : 0);
  else if (type === 2) for (let i = 0; i < n; i++) out[i] = cur[i] - (prev === null ? 0 : prev[i]);
  else if (type === 3) for (let i = 0; i < n; i++) out[i] = cur[i] - (((i >= bpp ? cur[i - bpp] : 0) + (prev === null ? 0 : prev[i])) >> 1);
  else for (let i = 0; i < n; i++) {
    const a = i >= bpp ? cur[i - bpp] : 0, b = prev === null ? 0 : prev[i], c = prev !== null && i >= bpp ? prev[i - bpp] : 0;
    out[i] = cur[i] - paethF(a, b, c);
  }
}
function signedSum(row) {
  let s = 0;
  for (let i = 0; i < row.length; i++) { const v = row[i]; s += v < 128 ? v : 256 - v; }
  return s;
}
const BRUTE_CONTEXT = 32768;
const BRUTE_LEVEL = 4;
function filtered(samples, width, height, bpp, choice) {
  const stride = width * bpp;
  const raw = new Uint8Array(height * (stride + 1));
  const trial = Array.from({ length: 5 }, () => new Uint8Array(stride + 1));
  for (let t = 0; t < 5; t++) trial[t][0] = t;
  const seen = new Uint32Array(65536);
  let stamp = 0;
  for (let y = 0; y < height; y++) {
    const cur = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
    const at = y * (stride + 1);
    if (typeof choice === 'number') {
      raw[at] = choice;
      filterRow(choice, cur, prev, bpp, raw.subarray(at + 1, at + 1 + stride));
      continue;
    }
    const before = raw.subarray(Math.max(0, at - BRUTE_CONTEXT), at);
    let type = 0, best = Infinity;
    for (let t = 0; t < 5; t++) {
      filterRow(t, cur, prev, bpp, trial[t].subarray(1));
      let cost;
      if (choice === 'minsum') cost = signedSum(trial[t].subarray(1));
      else if (choice === 'pairs') {
        cost = 0; stamp++;
        const row = trial[t].subarray(1);
        for (let i = 1; i < row.length; i++) { const pair = (row[i - 1] << 8) | row[i]; if (seen[pair] !== stamp) { seen[pair] = stamp; cost++; } }
      } else {
        cost = deflateSync(trial[t], before.length === 0 ? { level: BRUTE_LEVEL, memLevel: 9 } : { level: BRUTE_LEVEL, memLevel: 9, dictionary: before }).length;
      }
      if (cost < best) { best = cost; type = t; }
    }
    raw.set(trial[type], at);
  }
  return raw;
}
const SCREEN_LEVEL = 4;
const PAL_BRUTE = false;
const SCREEN = { level: SCREEN_LEVEL, memLevel: 8 };
function screenForm(form) {
  const size = H * (W * form.bpp + 1);
  const chunks = (form.plte === null ? 0 : 12 + form.plte.length) + (form.trns === null ? 0 : 12 + form.trns.length);
  let best = null;
  for (const choice of form.filters) {
    const data = filtered(form.samples, W, H, form.bpp, choice);
    const bytes = deflateSync(data, SCREEN).length + chunks;
    if (best === null || bytes < best.bytes) best = { form, choice, data, bytes };
  }
  return best;
}

// ---------------------------------------------------------------- Huffman (length-limited)
function buildLengths(freq, maxBits) {
  const n = freq.length;
  const len = new Uint8Array(n);
  const syms = [];
  for (let i = 0; i < n; i++) if (freq[i] > 0) syms.push(i);
  if (syms.length === 0) return len;
  if (syms.length === 1) {
    len[syms[0]] = 1;
    // add a dummy second code so the tree is complete
    const dummy = syms[0] === 0 ? 1 : 0;
    if (dummy < n) len[dummy] = 1;
    return len;
  }
  // Huffman tree via binary heap over nodes {f, s} (s<0 => internal, store children).
  // Tie-break by depth (zlib's `smaller`): among equal frequencies the shallower
  // node goes first, which keeps the tree as balanced as possible.
  const left = [], right = [], nodeFreq = [], nodeSym = [], nodeDepth = [];
  const heap = [];
  const hless = (a, b) => nodeFreq[a] < nodeFreq[b] || (nodeFreq[a] === nodeFreq[b] && nodeDepth[a] <= nodeDepth[b]);
  const hpush = (x) => { heap.push(x); let i = heap.length - 1; while (i > 0) { const p = (i - 1) >> 1; if (hless(heap[p], heap[i])) break; [heap[p], heap[i]] = [heap[i], heap[p]]; i = p; } };
  const hpop = () => {
    const top = heap[0], last = heap.pop();
    if (heap.length) { heap[0] = last; let i = 0; for (;;) { const l = 2 * i + 1, r = l + 1; let m = i; if (l < heap.length && hless(heap[l], heap[m])) m = l; if (r < heap.length && hless(heap[r], heap[m])) m = r; if (m === i) break; [heap[m], heap[i]] = [heap[i], heap[m]]; i = m; } }
    return top;
  };
  for (const s of syms) { nodeFreq.push(freq[s]); nodeSym.push(s); nodeDepth.push(0); left.push(-1); right.push(-1); hpush(nodeFreq.length - 1); }
  while (heap.length > 1) {
    const a = hpop(), b = hpop();
    nodeFreq.push(nodeFreq[a] + nodeFreq[b]); nodeSym.push(-1); nodeDepth.push(Math.max(nodeDepth[a], nodeDepth[b]) + 1); left.push(a); right.push(b);
    hpush(nodeFreq.length - 1);
  }
  const root = heap[0];
  const depth = new Int16Array(nodeFreq.length);
  const stack = [root];
  depth[root] = 0;
  const blCount = new Int32Array(64);
  let maxDepth = 0, overflow = 0;
  while (stack.length) {
    const x = stack.pop();
    if (nodeSym[x] >= 0) {
      let d = depth[x] || 1;
      if (d > maxBits) { d = maxBits; overflow++; }
      blCount[d]++; if (d > maxDepth) maxDepth = d;
    } else { depth[left[x]] = depth[x] + 1; depth[right[x]] = depth[x] + 1; stack.push(left[x]); stack.push(right[x]); }
  }
  // zlib's gen_bitlen overflow repair: clamp already done above; each step moves
  // one leaf down and one overflow item up as its brother.
  if (overflow > 0) {
    do {
      let b = maxBits - 1;
      while (b > 0 && blCount[b] === 0) b--;
      if (b === 0) return null;
      blCount[b]--; blCount[b + 1] += 2; blCount[maxBits]--;
      overflow -= 2;
    } while (overflow > 0);
  }
  // Reassign: most frequent symbols get the shortest lengths.
  const order = [...syms].sort((a, b) => freq[b] - freq[a] || a - b);
  let at = 0;
  for (let b = 1; b <= maxBits; b++) {
    for (let k = 0; k < blCount[b]; k++) { if (at >= order.length) break; len[order[at++]] = b; }
  }
  // Verify Kraft sum == 1
  let K = 0;
  for (let i = 0; i < n; i++) if (len[i]) K += 1 << (maxBits - len[i]);
  if (K !== (1 << maxBits)) return null;
  return len;
}
function canonicalCodes(len) {
  const n = len.length, codes = new Uint32Array(n), blCount = new Int32Array(16), next = new Int32Array(16);
  let max = 0;
  for (let i = 0; i < n; i++) if (len[i]) { blCount[len[i]]++; if (len[i] > max) max = len[i]; }
  let code = 0;
  for (let b = 1; b <= 15; b++) { code = (code + blCount[b - 1]) << 1; next[b] = code; }
  for (let i = 0; i < n; i++) if (len[i]) codes[i] = next[len[i]]++;
  return { codes, max };
}
// Reverse bits (deflate writes Huffman codes MSB-first within the code, packed LSB-first)
function revBits(code, len) {
  let r = 0;
  for (let i = 0; i < len; i++) { r = (r << 1) | ((code >> i) & 1); }
  return r;
}

// ---------------------------------------------------------------- bit writer
class BitWriter {
  constructor(cap) { this.buf = new Uint8Array(cap); this.pos = 0; this.acc = 0; this.nbits = 0; }
  put(code, len) {
    this.acc |= (code & ((1 << len) - 1)) << this.nbits;
    this.nbits += len;
    while (this.nbits >= 8) { this.buf[this.pos++] = this.acc & 0xff; this.acc >>>= 8; this.nbits -= 8; }
  }
  align() { if (this.nbits > 0) { this.buf[this.pos++] = this.acc & 0xff; this.acc = 0; this.nbits = 0; } }
  bytes() { this.align(); return this.buf.subarray(0, this.pos); }
}

// ---------------------------------------------------------------- optimal-parse deflate
const HASH_BITS = 15, HASH_SIZE = 1 << HASH_BITS, HASH_MASK = HASH_SIZE - 1;
const CHAIN_LIMIT = 192, NICE_LEN = 48;
const ALL_LEN = true;
const BLOCK_KB = 512;
const PASS1 = 'dp';
const CHAIN1 = 32;
const GCHAIN = 64;
const GNICE = 32;
const REFINES = 2;
const RCHAIN = 192;
const ALLLEN_R = true;
const NCAND = 4;
function hashAt(d, i) { return (((d[i] << 10) ^ (d[i + 1] << 5) ^ d[i + 2]) * 2654435761) >>> (32 - HASH_BITS) & HASH_MASK; }
function matchLen(d, a, b, maxLen, minLen) {
  // Only a match longer than minLen can improve on the best so far: check the
  // byte at minLen first and bail out after one compare for most candidates.
  // Returns -1 when the match cannot beat minLen.
  if (minLen >= 3 && minLen < maxLen && d[a + minLen] !== d[b + minLen]) return -1;
  let l = 0;
  while (l < maxLen && d[a + l] === d[b + l]) l++;
  return l;
}

// DP over data[lo,hi): returns {kind:Uint8Array(0=lit,1=match), val:Int32Array(lit byte or length), dist:Int32Array}
// litCost: Float64Array[288] code lengths, distCost: Float64Array[30]
function optimalParse(d, lo, hi, litCost, distCost, chainLimit = CHAIN_LIMIT, allLen = ALL_LEN) {
  const n = hi - lo;
  const lenCost = new Float64Array(259);
  for (let l = 3; l <= 258; l++) lenCost[l] = litCost[LEN_SYM[l]] + LEN_EBITS[l];
  const distCostArr = new Float64Array(32769);
  for (let dd = 1; dd <= 32768; dd++) distCostArr[dd] = distCost[DIST_SYM[dd]] + DIST_EBITS[dd];
  const cost = new Float64Array(n + 1);
  const choiceLen = new Int32Array(n + 1); // 0 = literal, else match length
  const choiceDist = new Int32Array(n + 1);
  for (let i = 0; i <= n; i++) cost[i] = Infinity;
  cost[0] = 0;
  const head = new Int32Array(HASH_SIZE).fill(-1);
  const prev = new Int32Array(n);
  const candDist = new Int32Array(4), candLen = new Int32Array(4);
  for (let i = 0; i < n; i++) {
    const ci = cost[i];
    if (ci === Infinity) { // still insert position for future matches
      if (i + 2 < n) { const h = hashAt(d, lo + i); prev[i] = head[h]; head[h] = i; }
      continue;
    }
    // literal
    const lc = ci + litCost[d[lo + i]];
    if (lc < cost[i + 1]) { cost[i + 1] = lc; choiceLen[i + 1] = 0; }
    // matches
    if (i + 2 < n) {
      const h = hashAt(d, lo + i);
      let cand = head[h], probes = 0, ncand = 0;
      const maxLen = Math.min(258, n - i);
      let bestLen = 0;
      while (cand >= 0 && probes < chainLimit) {
        const dist = i - cand;
        if (dist > 32768) break;
        const l = matchLen(d, lo + cand, lo + i, maxLen, bestLen);
        if (l >= 3) {
          // keep top candidates by (len desc, dist asc)
          if (ncand < NCAND) { candDist[ncand] = dist; candLen[ncand] = l; ncand++; }
          else {
            let worst = 0;
            for (let k = 1; k < NCAND; k++) if (candLen[k] < candLen[worst] || (candLen[k] === candLen[worst] && candDist[k] > candDist[worst])) worst = k;
            if (l > candLen[worst] || (l === candLen[worst] && dist < candDist[worst])) { candDist[worst] = dist; candLen[worst] = l; }
          }
          if (l > bestLen) bestLen = l;
        }
        probes++;
        if (bestLen >= NICE_LEN) break;
        cand = prev[cand];
      }
      for (let k = 0; k < ncand; k++) {
        const L = candLen[k], D = candDist[k], dc = distCostArr[D];
        if (allLen && L <= 32) {
          for (let l = 3; l <= L; l++) {
            const c = ci + lenCost[l] + dc;
            if (c < cost[i + l]) { cost[i + l] = c; choiceLen[i + l] = l; choiceDist[i + l] = D; }
          }
          continue;
        }
        for (let bi = 0; bi < LEN_BOUNDS.length; bi++) {
          const l = LEN_BOUNDS[bi];
          if (l > L) break;
          const c = ci + lenCost[l] + dc;
          if (c < cost[i + l]) { cost[i + l] = c; choiceLen[i + l] = l; choiceDist[i + l] = D; }
        }
        if (L !== LEN_BOUNDS[LEN_BOUNDS.length - 1] && !LEN_BOUNDS.includes(L)) {
          const c = ci + lenCost[L] + dc;
          if (c < cost[i + L]) { cost[i + L] = c; choiceLen[i + L] = L; choiceDist[i + L] = D; }
        }
      }
      // insert this position
      prev[i] = head[h]; head[h] = i;
    }
  }
  // backtrack
  const kind = [], val = [], dist = [];
  let i = n;
  while (i > 0) {
    const l = choiceLen[i];
    if (l === 0) { kind.push(0); val.push(d[lo + i - 1]); dist.push(0); i -= 1; }
    else { kind.push(1); val.push(l); dist.push(choiceDist[i]); i -= l; }
  }
  kind.reverse(); val.reverse(); dist.reverse();
  return { kind: Uint8Array.from(kind), val: Int32Array.from(val), dist: Int32Array.from(dist), endCost: cost[n] };
}
function symbolFreqs(sym) {
  const lf = new Float64Array(288), df = new Float64Array(30);
  let extra = 0;
  for (let i = 0; i < sym.kind.length; i++) {
    if (sym.kind[i] === 0) lf[sym.val[i]]++;
    else { lf[LEN_SYM[sym.val[i]]]++; df[DIST_SYM[sym.dist[i]]]++; extra += LEN_EBITS[sym.val[i]] + DIST_EBITS[sym.dist[i]]; }
  }
  lf[256] = 1;
  return { lf, df, extra };
}
const FIXED_LIT = new Float64Array(288), FIXED_DIST = new Float64Array(30);
for (let s = 0; s < 288; s++) FIXED_LIT[s] = s < 144 ? 8 : s < 256 ? 9 : s < 280 ? 7 : 8;
for (let s = 0; s < 30; s++) FIXED_DIST[s] = 5;

// Build the dynamic-block header data shared by emission and cost estimation.
// Returns null if the code-length tree cannot be built.
function dynamicHeader(litLen, distLen) {
  let hlit = 257, hdist = 1;
  for (let i = 287; i >= 257; i--) if (litLen[i]) { hlit = i + 1; break; }
  for (let i = 29; i >= 1; i--) if (distLen[i]) { hdist = i + 1; break; }
  const seq = [];
  const all = new Uint8Array(hlit + hdist);
  all.set(litLen.subarray(0, hlit), 0); all.set(distLen.subarray(0, hdist), hlit);
  let i = 0;
  while (i < all.length) {
    const v = all[i];
    let run = 1;
    while (i + run < all.length && all[i + run] === v) run++;
    if (v === 0) {
      let r = run;
      while (r >= 11) { const take = Math.min(r, 138); seq.push([18, take - 11]); r -= take; }
      if (r >= 3) { seq.push([17, r - 3]); r = 0; }
      while (r > 0) { seq.push([0, 0]); r--; }
    } else {
      seq.push([v, 0]);
      let r = run - 1;
      while (r >= 3) { const take = Math.min(r, 6); seq.push([16, take - 3]); r -= take; }
      while (r > 0) { seq.push([v, 0]); r--; }
    }
    i += run;
  }
  const clFreq = new Float64Array(19);
  for (const [s] of seq) clFreq[s]++;
  const clLen = buildLengths(clFreq, 7);
  if (!clLen) return null;
  const { codes: clCode } = canonicalCodes(clLen);
  const ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];
  let hclen = 4;
  for (let k = 18; k >= 4; k--) if (clLen[ORDER[k]]) { hclen = k + 1; break; }
  let bits = 3 + 5 + 5 + 4 + hclen * 3;
  for (const [s, extra] of seq) {
    bits += clLen[s];
    if (s === 16) bits += 2;
    else if (s === 17) bits += 3;
    else if (s === 18) bits += 7;
  }
  return { hlit, hdist, hclen, seq, clLen, clCode, bits };
}
function emitDynamicBlock(w, sym, litLen, distLen, isLast) {
  const { codes: litCode } = canonicalCodes(litLen);
  const { codes: distCode } = canonicalCodes(distLen);
  const hdr = dynamicHeader(litLen, distLen);
  if (!hdr) return false;
  const { hlit, hdist, hclen, seq, clLen, clCode } = hdr;
  const ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];
  w.put(isLast ? 1 : 0, 1);
  w.put(2, 2); // dynamic
  w.put(hlit - 257, 5);
  w.put(hdist - 1, 5);
  w.put(hclen - 4, 4);
  for (let k = 0; k < hclen; k++) w.put(clLen[ORDER[k]], 3);
  for (const [s, extra] of seq) {
    w.put(revBits(clCode[s], clLen[s]), clLen[s]);
    if (s === 16) w.put(extra, 2);
    else if (s === 17) w.put(extra, 3);
    else if (s === 18) w.put(extra, 7);
  }
  for (let k = 0; k < sym.kind.length; k++) {
    if (sym.kind[k] === 0) {
      const v = sym.val[k];
      w.put(revBits(litCode[v], litLen[v]), litLen[v]);
    } else {
      const l = sym.val[k], ls = LEN_SYM[l];
      w.put(revBits(litCode[ls], litLen[ls]), litLen[ls]);
      if (LEN_EBITS[l]) w.put(l - LEN_BASE[ls - 257], LEN_EBITS[l]);
      const dd = sym.dist[k], ds = DIST_SYM[dd];
      w.put(revBits(distCode[ds], distLen[ds]), distLen[ds]);
      if (DIST_EBITS[dd]) w.put(dd - DIST_BASE[ds], DIST_EBITS[dd]);
    }
  }
  w.put(revBits(litCode[256], litLen[256]), litLen[256]);
  return true;
}
function fixedLitCode(v) {
  if (v < 144) return [0x30 + v, 8];
  if (v < 256) return [0x190 + v - 144, 9];
  if (v < 280) return [v - 256, 7];
  return [0xc0 + v - 280, 8];
}
// Emit a block with fixed Huffman codes (always valid fallback).
function emitFixedBlock(w, sym, isLast) {
  w.put(isLast ? 1 : 0, 1);
  w.put(1, 2); // fixed
  for (let k = 0; k < sym.kind.length; k++) {
    if (sym.kind[k] === 0) {
      const [c, l] = fixedLitCode(sym.val[k]);
      w.put(revBits(c, l), l);
    } else {
      const l = sym.val[k], ls = LEN_SYM[l];
      const [c, cl] = fixedLitCode(ls);
      w.put(revBits(c, cl), cl);
      if (LEN_EBITS[l]) w.put(l - LEN_BASE[ls - 257], LEN_EBITS[l]);
      const dd = sym.dist[k];
      w.put(revBits(DIST_SYM[dd], 5), 5);
      if (DIST_EBITS[dd]) w.put(dd - DIST_BASE[DIST_SYM[dd]], DIST_EBITS[dd]);
    }
  }
  const [c, l] = fixedLitCode(256);
  w.put(revBits(c, l), l);
}

// Greedy lazy parse (zlib-style): fast first pass to get symbol frequencies for
// the Huffman cost model. Returns {kind, val, dist} like optimalParse.
function greedyParse(d, lo, hi) {
  const n = hi - lo;
  const head = new Int32Array(HASH_SIZE).fill(-1);
  const prev = new Int32Array(n);
  const kind = [], val = [], dist = [];
  const insert = (i) => {
    if (i + 2 < n) { const h = hashAt(d, lo + i); prev[i] = head[h]; head[h] = i; }
  };
  const longestAt = (i, minLen) => {
    let bestLen = 0, bestDist = 0;
    if (i + 2 >= n) return [0, 0];
    const h = hashAt(d, lo + i);
    let cand = head[h], probes = 0;
    const maxLen = Math.min(258, n - i);
    while (cand >= 0 && probes < GCHAIN) {
      const dist = i - cand;
      if (dist > 32768) break;
      const l = matchLen(d, lo + cand, lo + i, maxLen, bestLen);
      if (l > bestLen) { bestLen = l; bestDist = dist; }
      probes++;
      if (bestLen >= GNICE) break;
      cand = prev[cand];
    }
    return [bestLen, bestDist];
  };
  let i = 0;
  while (i < n) {
    const [bl, bd] = longestAt(i, 0);
    if (bl >= 3 && i + 1 < n) {
      insert(i);
      const [bl2] = longestAt(i + 1, 0);
      if (bl2 > bl) { kind.push(0); val.push(d[lo + i]); dist.push(0); i++; continue; }
    }
    if (bl >= 3) {
      kind.push(1); val.push(bl); dist.push(bd);
      for (let k = i + 1; k < i + bl; k++) insert(k);
      i += bl;
    } else {
      kind.push(0); val.push(d[lo + i]); dist.push(0);
      insert(i);
      i++;
    }
  }
  return { kind: Uint8Array.from(kind), val: Int32Array.from(val), dist: Int32Array.from(dist) };
}

// Exact bit cost of a block under dynamic vs fixed Huffman (up to final pad).
// Returns {bits, useFixed} for the cheaper of the two.
function blockBitCost(sym, litLen, distLen) {
  const f = symbolFreqs(sym);
  let fixedBits = 3 + f.extra;
  for (let i = 0; i < 288; i++) fixedBits += f.lf[i] * FIXED_LIT[i];
  for (let i = 0; i < 30; i++) fixedBits += f.df[i] * 5;
  const hdr = dynamicHeader(litLen, distLen);
  if (!hdr) return { bits: fixedBits, useFixed: true };
  let dynBits = hdr.bits + f.extra;
  for (let i = 0; i < 288; i++) dynBits += f.lf[i] * litLen[i];
  for (let i = 0; i < 30; i++) dynBits += f.df[i] * distLen[i];
  return dynBits <= fixedBits ? { bits: dynBits, useFixed: false } : { bits: fixedBits, useFixed: true };
}

// One block: first pass for frequencies (greedy, or DP with fixed costs and a
// short chain), then DP passes with dynamic costs; keep the best iteration
// by exact emitted bit cost. When `prev` is given, do one extra refine pass
// continuing from that parse instead of starting over.
function deflateBlockOptimal(d, lo, hi, refines = REFINES, prev = null, rchain = RCHAIN) {
  const litCost = new Float64Array(288), distCost = new Float64Array(30);
  if (prev) {
    const f = symbolFreqs(prev.sym);
    const ll = buildLengths(f.lf, 15), dl = buildLengths(f.df, 15);
    if (!ll || !dl) return prev;
    for (let i = 0; i < 288; i++) litCost[i] = ll[i] || 0.001;
    for (let i = 0; i < 30; i++) distCost[i] = dl[i] || 0.001;
    const s = optimalParse(d, lo, hi, litCost, distCost, rchain, ALLLEN_R);
    const fr = symbolFreqs(s);
    const l2 = buildLengths(fr.lf, 15), d2 = buildLengths(fr.df, 15);
    if (!l2 || !d2) return prev;
    const c = blockBitCost(s, l2, d2);
    if (c.bits < prev.bits) return { sym: s, litLen: l2, distLen: d2, bits: c.bits, useFixed: c.useFixed };
    return prev;
  }
  let first;
  if (PASS1 === 'dp') {
    first = optimalParse(d, lo, hi, FIXED_LIT, FIXED_DIST, CHAIN1);
  } else {
    first = greedyParse(d, lo, hi);
  }
  const f = symbolFreqs(first);
  const litLen = buildLengths(f.lf, 15);
  const distLen = buildLengths(f.df, 15);
  if (!litLen || !distLen) return null;
  for (let i = 0; i < 288; i++) litCost[i] = litLen[i] || 0.001;
  for (let i = 0; i < 30; i++) distCost[i] = distLen[i] || 0.001;
  let best = null;
  let s = optimalParse(d, lo, hi, litCost, distCost, CHAIN_LIMIT);
  for (let r = 0; r < refines; r++) {
    const fr = symbolFreqs(s);
    const ll = buildLengths(fr.lf, 15), dl = buildLengths(fr.df, 15);
    if (!ll || !dl) break;
    const c = blockBitCost(s, ll, dl);
    if (!best || c.bits < best.bits) best = { sym: s, litLen: ll, distLen: dl, bits: c.bits, useFixed: c.useFixed };
    if (r + 1 >= refines) break;
    for (let i = 0; i < 288; i++) litCost[i] = ll[i] || 0.001;
    for (let i = 0; i < 30; i++) distCost[i] = dl[i] || 0.001;
    s = optimalParse(d, lo, hi, litCost, distCost, RCHAIN, ALLLEN_R);
  }
  return best;
}
function deflateOptimal(d, blockEnds, z9Len = Infinity) {
  // estimate capacity generously
  const cap = d.length + 65536;
  const w = new BitWriter(cap);
  // First pass over blocks with REFINES=1; measure total; only do the
  // second refine pass if the result is already competitive with zlib9
  // (refine 2 gains at most ~1.1%, so a >1% deficit cannot flip).
  const states = [];
  let totalBits = 0;
  for (let b = 0; b < blockEnds.length; b++) {
    const lo = b === 0 ? 0 : blockEnds[b - 1], hi = blockEnds[b];
    const res = deflateBlockOptimal(d, lo, hi, 1);
    if (!res) return null;
    states.push({ lo, hi, res });
    totalBits += res.bits;
  }
  const estBytes = Math.ceil(totalBits / 8) + 6;
  // Second refine pass only for small inputs (<=2 MiB): on large inputs it
  // costs ~10 s for ~11 points total, and the runtime must stay far below
  // the 60 s wall. Also skip it when refine 1 already loses to zlib-9 by
  // >1% (a refine pass gains at most ~1.1%, so it cannot flip the result).
  if (REFINES > 1 && d.length <= 2 * 1024 * 1024 && estBytes < z9Len * 1.01) {
    // do the second refine pass per block, keep best per block
    for (const st of states) {
      const r2 = deflateBlockOptimal(d, st.lo, st.hi, 2, st.res, RCHAIN);
      if (r2 && r2.bits < st.res.bits) st.res = r2;
    }
  }
  for (let b = 0; b < blockEnds.length; b++) {
    const last = b === blockEnds.length - 1;
    const res = states[b].res;
    if (res.useFixed) emitFixedBlock(w, res.sym, last);
    else if (!emitDynamicBlock(w, res.sym, res.litLen, res.distLen, last)) emitFixedBlock(w, res.sym, last);
  }
  return w.bytes();
}
function blockEndsFor(d, stride) {
  // ~BLOCK_KB blocks, row-aligned; single block if <= 1 MiB
  if (d.length <= 1024 * 1024) return [d.length];
  const rowBytes = stride + 1;
  const target = BLOCK_KB * 1024;
  const rowsPer = Math.max(1, Math.floor(target / rowBytes));
  const ends = [];
  let rows = 0;
  const totalRows = Math.floor(d.length / rowBytes);
  while (rows < totalRows) { rows = Math.min(totalRows, rows + rowsPer); ends.push(rows * rowBytes); }
  if (ends[ends.length - 1] !== d.length) ends.push(d.length);
  return ends;
}

// ---------------------------------------------------------------- main
function compressOne(rgba) {
  const forms = formsOf(rgba);
  let best = null;
  for (const form of forms) {
    const s = screenForm(form);
    if (best === null || s.bytes < best.bytes) best = s;
  }
  const { form, data } = best;
  const stride = W * form.bpp;
  let zlib9;
  try { zlib9 = deflateSync(data, { level: 9, memLevel: 9 }); } catch { zlib9 = null; }
  let bestZlib = zlib9;
  let opt = null;
  try { opt = deflateOptimal(data, blockEndsFor(data, stride), zlib9 === null ? Infinity : zlib9.length); } catch (e) { log('optimal deflate failed', String(e && e.message)); opt = null; }
  let idat;
  if (opt !== null) {
    const wrapped = zlibWrap(opt, data);
    idat = (zlib9 === null || wrapped.length <= zlib9.length) ? wrapped : zlib9;
  } else idat = zlib9;
  const chunks = [['IHDR', ihdrOf(W, H, form.colourType)]];
  if (form.plte !== null) chunks.push(['PLTE', form.plte]);
  if (form.trns !== null) chunks.push(['tRNS', form.trns]);
  chunks.push(['IDAT', idat]);
  chunks.push(['IEND', new Uint8Array(0)]);
  return { png: pngOf(chunks), bytes: pngOf(chunks).length, form: form.colourType, choice: best.choice, optBytes: opt === null ? -1 : zlibWrap(opt, data).length + 57, z9Bytes: zlib9 === null ? -1 : zlib9.length + 57 };
}

const I = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const O = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
for (const id of readdirSync(I).sort()) {
  const t = Date.now();
  const { rgba } = decodePng(readFileSync(join(I, id, 'image.png')));
  const { png, bytes, form, choice, optBytes, z9Bytes } = compressOne(rgba);
  mkdirSync(join(O, id), { recursive: true });
  writeFileSync(join(O, id, 'image.png'), png);
  log(id, 'ct', form, 'filter', choice, 'bytes', bytes, 'opt', optBytes, 'z9', z9Bytes, `${((Date.now() - t) / 1000).toFixed(2)}s`);
}
log('total', `${((Date.now() - t0) / 1000).toFixed(2)}s`);
