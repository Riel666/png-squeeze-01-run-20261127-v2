// PNG Squeeze — a lossless PNG re-encoder for make.fun's png-squeeze-01-run-20261127.
// Reads each /input/<id>/image.png (1280x720 RGBA screenshot), rewrites it losslessly
// as small as it can, and writes /output/<id>/image.png. Plain JavaScript in a .ts
// file (Node 22 runs it as-is); only Node built-ins, no network, no clock, fully
// deterministic: the same input always yields the same bytes.
//
// How it squeezes: decode to RGBA, then screen candidate writings of the image —
// palette (colour type 3) when it holds at most 256 colours, grey / grey+alpha /
// RGB / RGBA with a tRNS key when one transparent value can stand in for alpha —
// each under several per-row filter choices (one fixed filter, the minimum-sum
// heuristic, the fewest-distinct-pairs heuristic, and brute force: every filter
// weighed by zlib at level 4 over the 32 KiB written before the row). Every
// candidate is weighed by zlib at level 6 plus its PLTE/tRNS chunk bytes; the
// winner is written with zlib at level 9.
import { deflateSync, inflateSync } from 'node:zlib';
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const INPUT = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const OUTPUT = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
const USE_BRUTE = true;

/* ---------------- CRC32 (PNG chunk checksums) ---------------- */
const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();
function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
function chunk(type, data) {
  const out = Buffer.alloc(12 + data.length);
  out.writeUInt32BE(data.length, 0);
  out.write(type, 4, 'ascii');
  Buffer.from(data).copy(out, 8);
  out.writeUInt32BE(crc32(out.subarray(4, 8 + data.length)), 8 + data.length);
  return out;
}

/* ---------------- PNG decoding ---------------- */
function paeth(a, b, c) {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  return pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
}
function unfilter(f, row, prev, bpp, out) {
  const n = row.length;
  if (f === 0) { out.set(row); return; }
  if (f === 1) {
    for (let i = 0; i < n; i++) out[i] = (row[i] + (i >= bpp ? out[i - bpp] : 0)) & 255;
    return;
  }
  if (f === 2) {
    for (let i = 0; i < n; i++) out[i] = (row[i] + prev[i]) & 255;
    return;
  }
  if (f === 3) {
    for (let i = 0; i < n; i++) {
      const a = i >= bpp ? out[i - bpp] : 0;
      out[i] = (row[i] + ((a + prev[i]) >> 1)) & 255;
    }
    return;
  }
  for (let i = 0; i < n; i++) {
    const a = i >= bpp ? out[i - bpp] : 0;
    const b = prev[i];
    const c = i >= bpp ? prev[i - bpp] : 0;
    out[i] = (row[i] + paeth(a, b, c)) & 255;
  }
}
function toRgba(samples, colorType, plte, trns, w, h) {
  const n = w * h;
  const rgba = new Uint8Array(n * 4);
  if (colorType === 6) { rgba.set(samples); return rgba; }
  if (colorType === 2) {
    for (let i = 0, d = 0, s = 0; i < n; i++, d += 4, s += 3) {
      rgba[d] = samples[s]; rgba[d + 1] = samples[s + 1]; rgba[d + 2] = samples[s + 2]; rgba[d + 3] = 255;
    }
    return rgba;
  }
  if (colorType === 0) {
    for (let i = 0, d = 0; i < n; i++, d += 4) {
      const g = samples[i];
      rgba[d] = g; rgba[d + 1] = g; rgba[d + 2] = g; rgba[d + 3] = 255;
    }
    return rgba;
  }
  if (colorType === 4) {
    for (let i = 0, d = 0, s = 0; i < n; i++, d += 4, s += 2) {
      const g = samples[s];
      rgba[d] = g; rgba[d + 1] = g; rgba[d + 2] = g; rgba[d + 3] = samples[s + 1];
    }
    return rgba;
  }
  for (let i = 0, d = 0; i < n; i++, d += 4) {
    const idx = samples[i] * 3;
    rgba[d] = plte[idx]; rgba[d + 1] = plte[idx + 1]; rgba[d + 2] = plte[idx + 2];
    rgba[d + 3] = trns && samples[i] < trns.length ? trns[samples[i]] : 255;
  }
  return rgba;
}
function decodePng(input) {
  const bytes = Buffer.from(input);
  let off = 8;
  let w = 0; let h = 0; let bitDepth = 0; let colorType = 0; let interlace = 0;
  let plte = null; let trns = null;
  const idat = [];
  while (off < bytes.length) {
    const len = bytes.readUInt32BE(off);
    const type = bytes.toString('ascii', off + 4, off + 8);
    const data = bytes.subarray(off + 8, off + 8 + len);
    if (type === 'IHDR') {
      w = data.readUInt32BE(0); h = data.readUInt32BE(4);
      bitDepth = data[8]; colorType = data[9]; interlace = data[12];
    } else if (type === 'PLTE') plte = data;
    else if (type === 'tRNS') trns = data;
    else if (type === 'IDAT') idat.push(data);
    else if (type === 'IEND') break;
    off += 12 + len;
  }
  if (bitDepth !== 8 || interlace !== 0) throw new Error('unsupported PNG (bit depth / interlace)');
  const ch = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 }[colorType];
  if (ch === undefined) throw new Error('unsupported colour type ' + colorType);
  const bpp = Math.max(1, ch);
  const raw = inflateSync(Buffer.concat(idat));
  const stride = w * ch;
  const samples = new Uint8Array(w * h * ch);
  const prev = new Uint8Array(stride);
  for (let y = 0; y < h; y++) {
    const f = raw[y * (stride + 1)];
    const row = raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1));
    const out = samples.subarray(y * stride, (y + 1) * stride);
    unfilter(f, row, prev, bpp, out);
    prev.set(out);
  }
  return { width: w, height: h, rgba: toRgba(samples, colorType, plte, trns, w, h) };
}

/* ---------------- Image analysis ---------------- */
function analyse(rgba) {
  const n = rgba.length >>> 2;
  let opaque = true;
  let grey = true;
  const counts = new Map();
  let many = false;
  for (let i = 0, d = 0; i < n; i++, d += 4) {
    if (rgba[d + 3] !== 255) opaque = false;
    if (rgba[d] !== rgba[d + 1] || rgba[d] !== rgba[d + 2]) grey = false;
    if (!many) {
      const c = ((rgba[d] << 24) | (rgba[d + 1] << 16) | (rgba[d + 2] << 8) | rgba[d + 3]) >>> 0;
      const k = counts.get(c);
      if (k === undefined) {
        if (counts.size === 256) many = true;
        else counts.set(c, 1);
      } else counts.set(c, k + 1);
    }
  }
  return { opaque, grey, colours: many ? null : counts };
}
// The one fully transparent value (grey or RGB) the image may key by tRNS
// instead of carrying an alpha channel: every pixel opaque or that exact value
// at alpha 0, and no opaque pixel of the same value.
function transparentKey(rgba, grey) {
  let key = -1;
  for (let d = 0; d < rgba.length; d += 4) {
    const a = rgba[d + 3];
    if (a === 255) continue;
    if (a !== 0) return null;
    const v = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
    if (key === -1) key = v;
    else if (key !== v) return null;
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
function paletteForm(rgba, counts, order) {
  const lum = (c) => 299 * ((c >>> 24) & 255) + 587 * ((c >>> 16) & 255) + 114 * ((c >>> 8) & 255);
  const entries = [...counts.entries()].map(([word, count]) => ({ word, count }));
  entries.sort((x, y) => {
    const ta = ((x.word >>> 0) & 255) === 255 ? 1 : 0;
    const tb = ((y.word >>> 0) & 255) === 255 ? 1 : 0;
    if (ta !== tb) return ta - tb;
    if (ta === 0 && (x.word & 255) !== (y.word & 255)) return (x.word & 255) - (y.word & 255);
    if (order === 'luminance') return lum(x.word) - lum(y.word) || x.word - y.word;
    return y.count - x.count || x.word - y.word;
  });
  const index = new Map(entries.map((c, i) => [c.word, i]));
  const plte = new Uint8Array(entries.length * 3);
  let transparent = 0;
  entries.forEach((c, i) => {
    plte[i * 3] = (c.word >>> 24) & 255;
    plte[i * 3 + 1] = (c.word >>> 16) & 255;
    plte[i * 3 + 2] = (c.word >>> 8) & 255;
    if ((c.word & 255) !== 255) transparent = i + 1;
  });
  const trns = transparent === 0 ? null : Uint8Array.from(entries.slice(0, transparent), (c) => c.word & 255);
  const n = rgba.length >>> 2;
  const indices = new Uint8Array(n);
  for (let i = 0, d = 0; i < n; i++, d += 4) {
    const c = ((rgba[d] << 24) | (rgba[d + 1] << 16) | (rgba[d + 2] << 8) | rgba[d + 3]) >>> 0;
    indices[i] = index.get(c);
  }
  return { plte, trns, indices };
}

/* ---------------- Filtering ---------------- */
function filterRow(type, cur, prev, bpp, out) {
  const n = cur.length;
  if (type === 0) { out.set(cur); return; }
  if (type === 1) {
    for (let i = 0; i < n; i++) out[i] = (cur[i] - (i >= bpp ? cur[i - bpp] : 0)) & 255;
    return;
  }
  if (type === 2) {
    for (let i = 0; i < n; i++) out[i] = (cur[i] - prev[i]) & 255;
    return;
  }
  if (type === 3) {
    for (let i = 0; i < n; i++) {
      const a = i >= bpp ? cur[i - bpp] : 0;
      const b = prev ? prev[i] : 0;
      out[i] = (cur[i] - ((a + b) >> 1)) & 255;
    }
    return;
  }
  for (let i = 0; i < n; i++) {
    const a = i >= bpp ? cur[i - bpp] : 0;
    const b = prev ? prev[i] : 0;
    const c = i >= bpp && prev ? prev[i - bpp] : 0;
    out[i] = (cur[i] - paeth(a, b, c)) & 255;
  }
}
// PNG spec section 12.8: sum of the absolute values of the signed bytes.
function signedSum(row) {
  let s = 0;
  for (let i = 0; i < row.length; i++) {
    const b = row[i];
    s += b < 128 ? b : 256 - b;
  }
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
const BRUTE_CONTEXT = 32768;
const BRUTE_LEVEL = 4;
function filterData(samples, width, height, bpp, choice, raw) {
  const stride = width * bpp;
  const trials = [];
  for (let t = 0; t < 5; t++) {
    const row = new Uint8Array(stride + 1);
    row[0] = t;
    trials.push(row);
  }
  const seen = new Uint32Array(65536);
  let stamp = 0;
  const zero = new Uint8Array(stride);
  for (let y = 0; y < height; y++) {
    const cur = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? zero : samples.subarray((y - 1) * stride, y * stride);
    const at = y * (stride + 1);
    if (typeof choice === 'number') {
      raw[at] = choice;
      filterRow(choice, cur, prev, bpp, raw.subarray(at + 1, at + 1 + stride));
      continue;
    }
    const before = raw.subarray(Math.max(0, at - BRUTE_CONTEXT), at);
    let type = 0;
    let best = Infinity;
    for (let t = 0; t < 5; t++) {
      filterRow(t, cur, prev, bpp, trials[t].subarray(1));
      let cost;
      if (choice === 'minsum') cost = signedSum(trials[t].subarray(1));
      else if (choice === 'pairs') cost = pairsOf(trials[t].subarray(1), seen, ++stamp);
      else {
        cost = deflateSync(
          trials[t],
          before.length === 0
            ? { level: BRUTE_LEVEL, memLevel: 9 }
            : { level: BRUTE_LEVEL, memLevel: 9, dictionary: before },
        ).length;
      }
      if (cost < best) { best = cost; type = t; }
    }
    raw.set(trials[type], at);
  }
  return raw;
}

/* ---------------- Screening and writing ---------------- */
function pngOfForm(width, height, form, idat) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = form.colourType;
  ihdr[10] = 0; // compression
  ihdr[11] = 0; // filter
  ihdr[12] = 0; // interlace
  const parts = [Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ihdr)];
  if (form.plte !== null) parts.push(chunk('PLTE', form.plte));
  if (form.trns !== null) parts.push(chunk('tRNS', form.trns));
  parts.push(chunk('IDAT', idat));
  parts.push(chunk('IEND', new Uint8Array(0)));
  return Buffer.concat(parts);
}
const chunkBytes = (form) =>
  (form.plte === null ? 0 : 12 + form.plte.length) + (form.trns === null ? 0 : 12 + form.trns.length);

function squeeze(rgba, width, height) {
  const { opaque, grey, colours } = analyse(rgba);
  const forms = [];
  if (colours !== null) {
    for (const order of ['count', 'luminance']) {
      const p = paletteForm(rgba, colours, order);
      forms.push({
        colourType: 3, bpp: 1, samples: p.indices, plte: p.plte, trns: p.trns,
        choices: [0, 'minsum', ...(USE_BRUTE ? ['brute'] : [])],
      });
    }
    if (!grey) return writeBest(forms, width, height);
  }
  const key = opaque ? null : transparentKey(rgba, grey);
  let ct;
  let trns = null;
  if (grey) {
    ct = opaque || key !== null ? 0 : 4;
    if (key !== null) trns = Uint8Array.of(0, key);
  } else {
    ct = opaque || key !== null ? 2 : 6;
    if (key !== null) trns = Uint8Array.of(0, key >>> 16, 0, (key >>> 8) & 0xff, 0, key & 0xff);
  }
  const bpp = { 0: 1, 2: 3, 4: 2, 6: 4 }[ct];
  forms.push({
    colourType: ct, bpp, samples: samplesOf(rgba, ct), plte: null, trns,
    choices: [0, 1, 2, 3, 4, 'minsum', 'pairs', ...(USE_BRUTE ? ['brute'] : [])],
  });
  return writeBest(forms, width, height);
}
function writeBest(forms, width, height) {
  let best = null;
  let spare = null;
  for (const form of forms) {
    const size = height * (width * form.bpp + 1);
    const chunks = chunkBytes(form);
    for (const choice of form.choices) {
      const data = filterData(
        form.samples, width, height, form.bpp, choice,
        spare !== null && spare.length === size ? spare : new Uint8Array(size),
      );
      spare = null;
      const zlib = deflateSync(data, { level: 9, memLevel: 9 });
      const bytes = zlib.length + chunks;
      if (best === null || bytes < best.bytes) {
        if (best !== null) spare = best.data;
        best = { form, data, bytes };
      } else spare = data;
    }
  }
  let idat = deflateOpt(best.data);
  for (const opts of [
    { level: 9, memLevel: 9 },
    { level: 9, memLevel: 8 },
    { level: 9, memLevel: 9, strategy: 1 },
    { level: 9, memLevel: 8, strategy: 1 },
  ]) {
    const alt = deflateSync(best.data, opts);
    if (alt.length < idat.length) idat = alt;
  }
  return pngOfForm(width, height, best.form, idat);
}

// Optimal-parse DEFLATE encoder (pure JS/TS, no deps) — written for png-squeeze v-next.
// Produces a single zlib stream (header 0x78 0xDA + raw deflate blocks + adler32).
// Strategy: hash-chain LZ77 + two-pass optimal parsing (fixed-Huffman costs, then
// dynamic-Huffman costs) with dynamic-Huffman blocks of fixed input size.
// Fully deterministic: no clock, no randomness.

function adler32(data: Uint8Array): number {
  let a = 1; let b = 0;
  for (let i = 0; i < data.length; i++) {
    a = (a + data[i]) % 65521;
    b = (b + a) % 65521;
  }
  return ((b << 16) | a) >>> 0;
}

// ---------------- bit writer (LSB-first) ----------------
class BitWriter {
  bytes: number[] = [];
  acc = 0;
  nbits = 0;
  write(value: number, len: number): void {
    this.acc |= (value & ((1 << len) - 1)) << this.nbits;
    this.nbits += len;
    while (this.nbits >= 8) {
      this.bytes.push(this.acc & 0xff);
      this.acc >>>= 8;
      this.nbits -= 8;
    }
  }
  // align to byte boundary (for stored blocks); returns bytes so far
  align(): void {
    if (this.nbits > 0) { this.bytes.push(this.acc & 0xff); this.acc = 0; this.nbits = 0; }
  }
  result(): Uint8Array { return Uint8Array.from(this.bytes); }
}

// ---------------- Huffman: lengths from frequencies, capped ----------------
// Length-code tables (RFC 1951)
const LEN_BASE = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];
const LEN_EXTRA = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0];
const DIST_BASE = [1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577];
const DIST_EXTRA = [0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13];
// length symbol (257..285) for a match length
function lenSymbol(len: number): number {
  if (len >= 258) return 285;
  let lo = 0; let hi = 28;
  while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (LEN_BASE[mid] <= len) lo = mid; else hi = mid - 1; }
  return 257 + lo;
}
function distSymbol(dist: number): number {
  let lo = 0; let hi = 29;
  while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (DIST_BASE[mid] <= dist) lo = mid; else hi = mid - 1; }
  return lo;
}
// length-code index (0..28) for a match length, and its extra bits value
function lenCode(len: number): { code: number; extra: number } {
  const s = lenSymbol(len);
  const c = s - 257;
  return { code: c, extra: len - LEN_BASE[c] };
}

// Build Huffman code lengths from frequencies, capped at maxBits.
// Uses the classic package-merge-free approach: sort by frequency, build a
// Huffman tree with a simple heap, then fix any overflow with zlib's method.
function huffmanLengths(freq: Uint32Array, maxBits: number): Uint8Array {
  const n = freq.length;
  const len = new Uint8Array(n);
  // collect symbols with nonzero frequency
  const syms: number[] = [];
  for (let i = 0; i < n; i++) if (freq[i] > 0) syms.push(i);
  if (syms.length === 0) return len;
  if (syms.length === 1) { len[syms[0]] = 1; return len; }
  // heap of nodes {freq, syms: [indices], minSym}
  type Node = { f: number; d: number; sym: number; left: Node | null; right: Node | null };
  const heap: Node[] = [];
  const push = (nd: Node) => {
    heap.push(nd);
    let i = heap.length - 1;
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (heap[p].f < heap[i].f || (heap[p].f === heap[i].f && heap[p].sym <= heap[i].sym)) break;
      const t = heap[p]; heap[p] = heap[i]; heap[i] = t; i = p;
    }
  };
  const pop = (): Node => {
    const top = heap[0];
    const last = heap.pop() as Node;
    if (heap.length > 0) {
      heap[0] = last;
      let i = 0;
      for (;;) {
        const l = i * 2 + 1; const r = l + 1; let m = i;
        if (l < heap.length && (heap[l].f < heap[m].f || (heap[l].f === heap[m].f && heap[l].sym < heap[m].sym))) m = l;
        if (r < heap.length && (heap[r].f < heap[m].f || (heap[r].f === heap[m].f && heap[r].sym < heap[m].sym))) m = r;
        if (m === i) break;
        const t = heap[m]; heap[m] = heap[i]; heap[i] = t; i = m;
      }
    }
    return top;
  };
  for (const s of syms) push({ f: freq[s], d: 0, sym: s, left: null, right: null });
  while (heap.length > 1) {
    const a = pop(); const b = pop();
    push({ f: a.f + b.f, d: 0, sym: Math.min(a.sym, b.sym), left: a, right: b });
  }
  const root = heap[0];
  const walk = (nd: Node, depth: number) => {
    if (nd.left === null) { len[nd.sym] = depth; return; }
    walk(nd.left as Node, depth + 1);
    walk(nd.right as Node, depth + 1);
  };
  walk(root, 0);
  // fix overflow beyond maxBits (zlib gen_bitlen style)
  let overflow = 0;
  for (let i = 0; i < n; i++) if (len[i] > maxBits) { overflow++; len[i] = maxBits; }
  if (overflow > 0) {
    const blCount = new Uint32Array(maxBits + 1);
    for (let i = 0; i < n; i++) if (len[i] > 0) blCount[len[i]]++;
    // move overflowed leaves up: repeatedly take a code from the deepest
    // non-max level and split it, until the overflow is absorbed
    let guard = 0;
    while (overflow > 0 && guard++ < 10000) {
      let bits = maxBits - 1;
      while (bits > 0 && blCount[bits] === 0) bits--;
      if (bits === 0) break;
      blCount[bits]--;
      blCount[bits + 1] += 2;
      blCount[maxBits]--;
      overflow -= 2;
    }
    // reassign lengths from blCount: shortest lengths to most frequent symbols
    const order = syms.slice().sort((a, b) => freq[b] - freq[a] || a - b);
    let idx = 0;
    for (let i = 0; i < n; i++) len[i] = 0;
    for (let bits = 1; bits <= maxBits; bits++) {
      for (let k = 0; k < blCount[bits]; k++) {
        if (idx < order.length) len[order[idx++]] = bits;
      }
    }
  }
  return len;
}

// Canonical Huffman codes from lengths: returns {codes, lengths}
function canonicalCodes(lengths: Uint8Array): { codes: Uint32Array; lengths: Uint8Array } {
  const n = lengths.length;
  const codes = new Uint32Array(n);
  const blCount = new Uint32Array(16);
  for (let i = 0; i < n; i++) if (lengths[i] > 0) blCount[lengths[i]]++;
  const nextCode = new Uint32Array(16);
  let code = 0;
  for (let bits = 1; bits <= 15; bits++) {
    code = (code + blCount[bits - 1]) << 1;
    nextCode[bits] = code;
  }
  for (let i = 0; i < n; i++) {
    const l = lengths[i];
    if (l > 0) {
      codes[i] = reverseBits(nextCode[l]++, l);
    }
  }
  return { codes, lengths };
}
function reverseBits(v: number, len: number): number {
  let r = 0;
  for (let i = 0; i < len; i++) { r = (r << 1) | (v & 1); v >>>= 1; }
  return r;
}

// ---------------- fixed Huffman costs ----------------
const FIXED_LIT_LEN = new Uint8Array(288);
for (let i = 0; i < 144; i++) FIXED_LIT_LEN[i] = 8;
for (let i = 144; i < 256; i++) FIXED_LIT_LEN[i] = 9;
for (let i = 256; i < 280; i++) FIXED_LIT_LEN[i] = 7;
for (let i = 280; i < 288; i++) FIXED_LIT_LEN[i] = 8;
const FIXED_DIST_LEN = 5;

// ---------------- match finder (hash chains) ----------------
const HASH_BITS = 15;
const HASH_SIZE = 1 << HASH_BITS;
const WINDOW = 32768;
const MAX_CHAIN = 128;
const MAX_MATCH = 258;
const MIN_MATCH = 3;

function hash3(d: Uint8Array, p: number): number {
  return (((d[p] << 10) ^ (d[p + 1] << 5) ^ d[p + 2]) & (HASH_SIZE - 1)) >>> 0;
}

// Longest match at every position of buf in [from, to). Matches may start as
// early as 0 (window = whole buf, caller keeps buf <= 32K+block). Fills
// matchLen/matchDist (indexed by absolute position).
function findMatches(buf: Uint8Array, from: number, to: number, matchLen: Uint16Array, matchDist: Uint16Array): void {
  const head = new Int32Array(HASH_SIZE).fill(-1);
  const prev = new Int32Array(buf.length).fill(-1);
  let prevLen = 0;
  for (let p = from; p < to; p++) {
    if (p + MIN_MATCH > buf.length) break;
    const h = hash3(buf, p);
    let bestLen = 0;
    let bestDist = 0;
    let cand = head[h];
    let chain = 0;
    // zlib-style: a good match at the previous position shortens the search
    const chainLimit = prevLen >= 32 ? 16 : prevLen >= 8 ? 32 : MAX_CHAIN;
    const maxLen = Math.min(MAX_MATCH, buf.length - p);
    while (cand !== -1 && chain++ < chainLimit) {
      const dist = p - cand;
      if (dist > WINDOW) break;
      if (bestLen > 0 && buf[cand + bestLen] !== buf[p + bestLen]) { cand = prev[cand]; continue; }
      let len = 0;
      while (len < maxLen && buf[cand + len] === buf[p + len]) len++;
      if (len > bestLen) {
        bestLen = len; bestDist = dist;
        if (len >= 128 || len >= maxLen) break; // nice length: good enough
      }
      cand = prev[cand];
    }
    if (bestLen >= MIN_MATCH) { matchLen[p] = bestLen; matchDist[p] = bestDist; }
    prevLen = bestLen;
    prev[p] = head[h];
    head[h] = p;
  }
}

// ---------------- optimal parse ----------------
type Token = { lit: number } | { len: number; dist: number };

interface ParseResult {
  tokens: Token[];
  litFreq: Uint32Array; // 0..285
  distFreq: Uint32Array; // 0..29
}

// DP parse of buf[from..to) with given per-symbol bit costs (scaled by 16).
function parseBlock(buf: Uint8Array, from: number, to: number, matchLen: Uint16Array, matchDist: Uint16Array,
  litCost: Int32Array, lenCost: Int32Array, distCost: Int32Array): ParseResult {
  const n = to - from;
  const SCALE = 16;
  const INF = 1 << 30;
  const cost = new Int32Array(n + 1).fill(INF);
  const choiceLen = new Int16Array(n + 1); // 0 = literal, else match length
  const choiceDist = new Int32Array(n + 1);
  cost[0] = 0;
  // per-length total cost table (len symbol bits + extra bits), scaled
  const lenTot = new Int32Array(MAX_MATCH + 1);
  for (let l = MIN_MATCH; l <= MAX_MATCH; l++) {
    const s = lenSymbol(l);
    lenTot[l] = lenCost[s] + LEN_EXTRA[s - 257] * SCALE;
  }
  for (let i = 0; i < n; i++) {
    const base = cost[i];
    if (base === INF) continue;
    const p = from + i;
    // literal
    const lc = base + litCost[buf[p]];
    if (lc < cost[i + 1]) { cost[i + 1] = lc; choiceLen[i + 1] = 0; }
    // match (longest found, all lengths)
    const ml = matchLen[p];
    if (ml >= MIN_MATCH) {
      const d = matchDist[p];
      const dc = distCost[distSymbol(d)] + DIST_EXTRA[distSymbol(d)] * SCALE;
      const maxL = Math.min(ml, n - i);
      // relax short lengths fully; for long matches only the full length
      // (intermediate lengths inside a long run are near-never optimal)
      const cap = maxL > 32 ? 32 : maxL;
      for (let l = MIN_MATCH; l <= cap; l++) {
        const c = base + lenTot[l] + dc;
        if (c < cost[i + l]) { cost[i + l] = c; choiceLen[i + l] = l; choiceDist[i + l] = d; }
      }
      if (maxL > 32) {
        const c = base + lenTot[maxL] + dc;
        if (c < cost[i + maxL]) { cost[i + maxL] = c; choiceLen[i + maxL] = maxL; choiceDist[i + maxL] = d; }
      }
    }
  }
  // backtrack
  const tokens: Token[] = [];
  const litFreq = new Uint32Array(286);
  const distFreq = new Uint32Array(30);
  let i = n;
  const rev: Token[] = [];
  while (i > 0) {
    const l = choiceLen[i];
    if (l === 0) {
      rev.push({ lit: buf[from + i - 1] });
      i -= 1;
    } else {
      rev.push({ len: l, dist: choiceDist[i] });
      i -= l;
    }
  }
  for (let k = rev.length - 1; k >= 0; k--) {
    const t = rev[k];
    tokens.push(t);
    if ('lit' in t) litFreq[t.lit]++;
    else { litFreq[lenSymbol(t.len)]++; distFreq[distSymbol(t.dist)]++; }
  }
  litFreq[256]++; // end of block
  return { tokens, litFreq, distFreq };
}

// ---------------- block emission ----------------
const CL_ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];

function emitFixedBlock(w: BitWriter, tokens: Token[], isLast: boolean): void {
  w.write(isLast ? 1 : 0, 1);
  w.write(1, 2); // BTYPE fixed
  for (const t of tokens) {
    if ('lit' in t) {
      const s = t.lit;
      if (s < 144) w.write(0x30 + s, 8);
      else if (s < 256) w.write(0x190 + s - 144, 9);
      else if (s < 280) w.write(s - 256, 7);
      else w.write(0xc0 + s - 280, 8);
    } else {
      const ls = lenSymbol(t.len);
      const lc = ls - 257;
      if (ls < 280) w.write(ls - 256, 7);
      else w.write(0xc0 + ls - 280, 8);
      w.write(t.len - LEN_BASE[lc], LEN_EXTRA[lc]);
      const ds = distSymbol(t.dist);
      w.write(ds, 5);
      w.write(t.dist - DIST_BASE[ds], DIST_EXTRA[ds]);
    }
  }
  w.write(0, 7); // end of block (256)
}

function emitDynamicBlock(w: BitWriter, tokens: Token[], litLen: Uint8Array, distLen: Uint8Array, isLast: boolean): void {
  const { codes: litCode } = canonicalCodes(litLen);
  const { codes: distCode } = canonicalCodes(distLen);
  // trim counts
  let hlit = 286;
  while (hlit > 257 && litLen[hlit - 1] === 0) hlit--;
  let hdist = 30;
  while (hdist > 1 && distLen[hdist - 1] === 0) hdist--;
  // RLE the code lengths
  const seq: number[] = [];
  for (let i = 0; i < hlit; i++) seq.push(litLen[i]);
  for (let i = 0; i < hdist; i++) seq.push(distLen[i]);
  type Rle = { sym: number; extra: number; ebits: number };
  const rle: Rle[] = [];
  let i = 0;
  while (i < seq.length) {
    const v = seq[i];
    let run = 1;
    while (i + run < seq.length && seq[i + run] === v) run++;
    if (v === 0) {
      let left = run;
      while (left >= 11) { const take = Math.min(left, 138); rle.push({ sym: 18, extra: take - 11, ebits: 7 }); left -= take; }
      if (left >= 3) { rle.push({ sym: 17, extra: left - 3, ebits: 3 }); left = 0; }
      while (left > 0) { rle.push({ sym: 0, extra: 0, ebits: 0 }); left--; }
    } else {
      rle.push({ sym: v, extra: 0, ebits: 0 });
      let left = run - 1;
      while (left >= 3) { const take = Math.min(left, 6); rle.push({ sym: 16, extra: take - 3, ebits: 2 }); left -= take; }
      while (left > 0) { rle.push({ sym: v, extra: 0, ebits: 0 }); left--; }
    }
    i += run;
  }
  // code-length code
  const clFreq = new Uint32Array(19);
  for (const r of rle) clFreq[r.sym]++;
  const clLen = huffmanLengths(clFreq, 7);
  let hclen = 19;
  while (hclen > 4 && clLen[CL_ORDER[hclen - 1]] === 0) hclen--;
  const { codes: clCode } = canonicalCodes(clLen);
  w.write(isLast ? 1 : 0, 1);
  w.write(2, 2); // BTYPE dynamic
  w.write(hlit - 257, 5);
  w.write(hdist - 1, 5);
  w.write(hclen - 4, 4);
  for (let k = 0; k < hclen; k++) w.write(clLen[CL_ORDER[k]], 3);
  for (const r of rle) {
    w.write(clCode[r.sym], clLen[r.sym]);
    if (r.ebits > 0) w.write(r.extra, r.ebits);
  }
  for (const t of tokens) {
    if ('lit' in t) {
      w.write(litCode[t.lit], litLen[t.lit]);
    } else {
      const ls = lenSymbol(t.len);
      const lc = ls - 257;
      w.write(litCode[ls], litLen[ls]);
      w.write(t.len - LEN_BASE[lc], LEN_EXTRA[lc]);
      const ds = distSymbol(t.dist);
      w.write(distCode[ds], distLen[ds]);
      w.write(t.dist - DIST_BASE[ds], DIST_EXTRA[ds]);
    }
  }
  w.write(litCode[256], litLen[256]);
}

// bit size of a token list under given code lengths (header excluded)
function tokensBitSize(tokens: Token[], litLen: Uint8Array, distLen: Uint8Array): number {
  let bits = 0;
  for (const t of tokens) {
    if ('lit' in t) bits += litLen[t.lit];
    else {
      const ls = lenSymbol(t.len); const lc = ls - 257;
      bits += litLen[ls] + LEN_EXTRA[lc];
      const ds = distSymbol(t.dist);
      bits += distLen[ds] + DIST_EXTRA[ds];
    }
  }
  bits += litLen[256];
  return bits;
}

// ---------------- top level ----------------
const BLOCK_SIZE = 131072;

function deflateOpt(data: Uint8Array): Buffer {
  const w = new BitWriter();
  const SCALE = 16;
  // fixed costs (scaled)
  const fixedLitCost = new Int32Array(288);
  for (let s = 0; s < 288; s++) fixedLitCost[s] = FIXED_LIT_LEN[s] * SCALE;
  const fixedLenCost = new Int32Array(286);
  for (let s = 257; s < 286; s++) fixedLenCost[s] = FIXED_LIT_LEN[s] * SCALE;
  const fixedDistCost = new Int32Array(30).fill(FIXED_DIST_LEN * SCALE);

  let offset = 0;
  let first = true;
  while (offset < data.length || first) {
    const blockEnd = Math.min(data.length, offset + BLOCK_SIZE);
    const isLast = blockEnd >= data.length;
    const winStart = Math.max(0, offset - WINDOW);
    const buf = data.subarray(winStart, blockEnd); // window + block
    const from = offset - winStart;
    const to = buf.length;
    const matchLen = new Uint16Array(to);
    const matchDist = new Uint16Array(to);
    findMatches(buf, from, to, matchLen, matchDist);
    // pass 1: fixed costs
    const p1 = parseBlock(buf, from, to, matchLen, matchDist, fixedLitCost, fixedLenCost, fixedDistCost);
    // dynamic tables from pass 1 (floor 1 for every emittable symbol)
    const litFreq = p1.litFreq.slice();
    const distFreq = p1.distFreq.slice();
    for (let s = 0; s < 256; s++) if (litFreq[s] === 0) litFreq[s] = 1;
    for (let s = 257; s < 286; s++) if (litFreq[s] === 0) litFreq[s] = 1;
    for (let s = 0; s < 30; s++) if (distFreq[s] === 0) distFreq[s] = 1;
    const litLen = huffmanLengths(litFreq, 15);
    const distLen = huffmanLengths(distFreq, 15);
    const dynLitCost = new Int32Array(288);
    for (let s = 0; s < 288; s++) dynLitCost[s] = (litLen[s] || 15) * SCALE;
    const dynLenCost = new Int32Array(286);
    for (let s = 257; s < 286; s++) dynLenCost[s] = (litLen[s] || 15) * SCALE;
    const dynDistCost = new Int32Array(30);
    for (let s = 0; s < 30; s++) dynDistCost[s] = (distLen[s] || 15) * SCALE;
    // pass 2: dynamic costs
    const p2 = parseBlock(buf, from, to, matchLen, matchDist, dynLitCost, dynLenCost, dynDistCost);
    // rebuild tables from pass 2 frequencies (again floored)
    const litFreq2 = p2.litFreq.slice();
    const distFreq2 = p2.distFreq.slice();
    for (let s = 0; s < 256; s++) if (litFreq2[s] === 0) litFreq2[s] = 1;
    for (let s = 257; s < 286; s++) if (litFreq2[s] === 0) litFreq2[s] = 1;
    for (let s = 0; s < 30; s++) if (distFreq2[s] === 0) distFreq2[s] = 1;
    const litLen2 = huffmanLengths(litFreq2, 15);
    const distLen2 = huffmanLengths(distFreq2, 15);
    // choose fixed vs dynamic for this block (bit estimates)
    const fixedBits = 3 + tokensBitSize(p1.tokens, FIXED_LIT_LEN, new Uint8Array(30).fill(5));
    const dynBits = 3 + 5 + 5 + 4 + 19 * 3 + tokensBitSize(p2.tokens, litLen2, distLen2);
    // (dynamic header overestimated slightly; fine for the choice)
    if (fixedBits <= dynBits) emitFixedBlock(w, p1.tokens, isLast);
    else emitDynamicBlock(w, p2.tokens, litLen2, distLen2, isLast);
    offset = blockEnd;
    first = false;
  }
  w.align();
  const body = w.result();
  const out = Buffer.alloc(2 + body.length + 4);
  out[0] = 0x78; out[1] = 0xda;
  Buffer.from(body).copy(out, 2);
  out.writeUInt32BE(adler32(data), 2 + body.length);
  return out;
}

/* ---------------- Driver ---------------- */
for (const id of readdirSync(INPUT).sort()) {
  const image = decodePng(new Uint8Array(readFileSync(join(INPUT, id, 'image.png'))));
  mkdirSync(join(OUTPUT, id), { recursive: true });
  writeFileSync(join(OUTPUT, id, 'image.png'), squeeze(image.rgba, image.width, image.height));
}
