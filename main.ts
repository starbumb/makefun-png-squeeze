// png-squeeze-01: lossless PNG re-encoder.
// Reads each 1280x720 RGBA screenshot from $MAKEFUN_INPUT_DIR/<id>/image.png
// (a stored PNG) and writes the smallest valid PNG it can to
// $MAKEFUN_OUTPUT_DIR/<id>/image.png.
//
// Method (pure Node, built-in zlib only, fully deterministic — no clock,
// no randomness, no environment-dependent choices):
//   1. decode the stored PNG to RGBA;
//   2. analyse it (opaque? grey? at most 256 colours? a single fully
//      transparent value usable as a tRNS key?);
//   3. build candidate forms: palette (colour type 3) in three index
//      orders (by count, by luminance, greedy nearest-neighbour), and the
//      channel form (grey / grey+alpha / RGB / RGBA, with tRNS key where
//      it holds the image exactly);
//   4. for each form, try filter choices (fixed 0-4, per-row minimum
//      signed-sum, fewest distinct byte pairs, and brute force: each row
//      weighed by a real level-4 deflate after the previous 32 KiB);
//   5. screen every candidate with zlib level 6, keep the best few, and
//      re-deflate them at level 9 with several memLevel/strategy settings
//      and with sync-flushed segmentation (fresh Huffman tables per
//      row-block), keeping the smallest stream. The file holds only IHDR /
//      PLTE / tRNS / IDAT / IEND, bit depth 8, non-interlaced.
import { mkdirSync, readFileSync, readdirSync, writeFileSync, chmodSync } from 'node:fs';
import { join } from 'node:path';
import { deflateSync, inflateSync, createDeflateRaw, constants as zlibConstants } from 'node:zlib';

const INPUT_DIR = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const OUTPUT_DIR = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

// ---------------------------------------------------------------- PNG I/O

const SIGNATURE = Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10);

const CRC_TABLE = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c;
  }
  return t;
})();

function crc32(bytes, start = 0, end = bytes.length) {
  let c = -1;
  for (let i = start; i < end; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}

function pngOf(chunks) {
  let size = SIGNATURE.length;
  for (const [, data] of chunks) size += 12 + data.length;
  const out = new Uint8Array(size);
  const view = new DataView(out.buffer);
  out.set(SIGNATURE, 0);
  let at = SIGNATURE.length;
  for (const [type, data] of chunks) {
    view.setUint32(at, data.length);
    out[at + 4] = type.charCodeAt(0);
    out[at + 5] = type.charCodeAt(1);
    out[at + 6] = type.charCodeAt(2);
    out[at + 7] = type.charCodeAt(3);
    out.set(data, at + 8);
    view.setUint32(at + 8 + data.length, crc32(out, at + 4, at + 8 + data.length));
    at += 12 + data.length;
  }
  return out;
}

function ihdrOf(width, height, colourType) {
  const d = new Uint8Array(13);
  const v = new DataView(d.buffer);
  v.setUint32(0, width);
  v.setUint32(4, height);
  d[8] = 8;
  d[9] = colourType;
  return d;
}

function paeth(a, b, c) {
  const p = a + b - c;
  const pa = p > a ? p - a : a - p;
  const pb = p > b ? p - b : b - p;
  const pc = p > c ? p - c : c - p;
  if (pa <= pb && pa <= pc) return a;
  return pb <= pc ? b : c;
}

// Decode the input PNG. The harness guarantees a stored colour-type-6
// PNG, but unfiltering is implemented generally for type 6 so any legal
// filter choice still decodes.
function decodePng(bytes) {
  if (bytes.length < 8 || SIGNATURE.some((b, i) => bytes[i] !== b)) {
    throw new Error('not a PNG');
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let at = 8;
  let width = 0;
  let height = 0;
  let colourType = -1;
  const idat = [];
  let ended = false;
  while (at < bytes.length) {
    if (ended) throw new Error('bytes after IEND');
    const len = view.getUint32(at);
    const type = String.fromCharCode(bytes[at + 4], bytes[at + 5], bytes[at + 6], bytes[at + 7]);
    const data = bytes.subarray(at + 8, at + 8 + len);
    const dstart = at + 8;
    at += 12 + len;
    if (type === 'IHDR') {
      width = view.getUint32(dstart);
      height = view.getUint32(dstart + 4);
      if (data[8] !== 8 || data[12] !== 0) throw new Error('unsupported IHDR');
      colourType = data[9];
      if (colourType !== 6) throw new Error('input is not RGBA');
    } else if (type === 'IDAT') {
      idat.push(data);
    } else if (type === 'IEND') {
      ended = true;
    }
  }
  if (!ended || idat.length === 0) throw new Error('truncated PNG');
  const raw = inflateSync(idat.length === 1 ? idat[0] : Buffer.concat(idat));
  const stride = width * 4;
  const expected = height * (stride + 1);
  if (raw.length !== expected) throw new Error('unexpected inflated size');
  const rgba = new Uint8Array(height * stride);
  for (let y = 0; y < height; y++) {
    const ft = raw[y * (stride + 1)];
    const src = y * (stride + 1) + 1;
    const o = y * stride;
    const p = o - stride;
    if (ft === 0) {
      rgba.set(raw.subarray(src, src + stride), o);
    } else if (ft === 1) {
      for (let i = 0; i < stride; i++) rgba[o + i] = raw[src + i] + (i >= 4 ? rgba[o + i - 4] : 0);
    } else if (ft === 2) {
      for (let i = 0; i < stride; i++) rgba[o + i] = raw[src + i] + (y > 0 ? rgba[p + i] : 0);
    } else if (ft === 3) {
      for (let i = 0; i < stride; i++) {
        rgba[o + i] = raw[src + i] + (((i >= 4 ? rgba[o + i - 4] : 0) + (y > 0 ? rgba[p + i] : 0)) >> 1);
      }
    } else if (ft === 4) {
      for (let i = 0; i < stride; i++) {
        const a = i >= 4 ? rgba[o + i - 4] : 0;
        const b = y > 0 ? rgba[p + i] : 0;
        const c = y > 0 && i >= 4 ? rgba[p + i - 4] : 0;
        rgba[o + i] = raw[src + i] + paeth(a, b, c);
      }
    } else {
      throw new Error('bad filter type');
    }
  }
  return { rgba, width, height };
}

// ------------------------------------------------------- image analysis

// What the image holds: whether every pixel is opaque, whether every
// pixel is grey, and its colours (with counts) when at most 256.
function analyse(rgba) {
  const n = rgba.length >>> 2;
  const u32 = new Uint32Array(rgba.buffer, rgba.byteOffset, n);
  let opaque = true;
  let grey = true;
  const counts = new Map();
  let many = false;
  for (let i = 0, d = 0; i < n; i++, d += 4) {
    if (rgba[d + 3] !== 255) opaque = false;
    if (rgba[d] !== rgba[d + 1] || rgba[d] !== rgba[d + 2]) grey = false;
    if (!many) {
      const c = u32[i];
      const k = counts.get(c);
      if (k === undefined) {
        if (counts.size === 256) many = true;
        else counts.set(c, 1);
      } else counts.set(c, k + 1);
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

// The one fully transparent value (grey or RGB) the image may key by
// tRNS instead of an alpha channel: every pixel opaque or that exact
// value at alpha 0, and no opaque pixel of the same value. -1 when none.
function transparentKey(rgba, grey) {
  let key = -1;
  for (let d = 0; d < rgba.length; d += 4) {
    const a = rgba[d + 3];
    if (a === 255) continue;
    if (a !== 0) return -1;
    const v = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
    if (key === -1) key = v;
    else if (key !== v) return -1;
  }
  if (key === -1) return -1;
  for (let d = 0; d < rgba.length; d += 4) {
    if (rgba[d + 3] !== 255) continue;
    const v = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
    if (v === key) return -1;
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
    else if (ct === 4) {
      out[s] = rgba[d];
      out[s + 1] = rgba[d + 3];
    } else {
      out[s] = rgba[d];
      out[s + 1] = rgba[d + 1];
      out[s + 2] = rgba[d + 2];
    }
  }
  return out;
}

// A palette's entries in the order a trial writes them: transparent
// entries first (by alpha), then by `order`:
//   - 'count': most frequent first;
//   - 'luminance': darkest first (smooth gradients get close indices);
//   - 'greedy': a nearest-neighbour walk in RGB space from the most
//     frequent colour, so similar colours get close indices.
function paletteOrder(colours, order) {
  const lum = (c) => 299 * c.rgba[0] + 587 * c.rgba[1] + 114 * c.rgba[2];
  const sorted = [...colours].sort((x, y) => {
    const ta = x.rgba[3] === 255 ? 1 : 0;
    const tb = y.rgba[3] === 255 ? 1 : 0;
    if (ta !== tb) return ta - tb;
    if (ta === 0 && x.rgba[3] !== y.rgba[3]) return x.rgba[3] - y.rgba[3];
    if (order === 'luminance') return lum(x) - lum(y) || x.word - y.word;
    return y.count - x.count || x.word - y.word;
  });
  if (order !== 'greedy') return sorted;
  // Greedy nearest-neighbour walk over the opaque entries (transparent
  // entries stay first, in alpha order, as sorted above).
  const head = sorted.filter((c) => c.rgba[3] !== 255);
  const rest = sorted.filter((c) => c.rgba[3] === 255);
  const out = [...head];
  const used = new Uint8Array(rest.length);
  let cur = null;
  // Start from the most frequent opaque colour.
  let start = 0;
  for (let i = 1; i < rest.length; i++) if (rest[i].count > rest[start].count) start = i;
  if (rest.length > 0) {
    cur = rest[start];
    used[start] = 1;
    out.push(cur);
  }
  for (let k = 1; k < rest.length; k++) {
    let best = -1;
    let bestD = Infinity;
    for (let i = 0; i < rest.length; i++) {
      if (used[i]) continue;
      const c = rest[i];
      const dr = c.rgba[0] - cur.rgba[0];
      const dg = c.rgba[1] - cur.rgba[1];
      const db = c.rgba[2] - cur.rgba[2];
      const d = dr * dr + dg * dg + db * db;
      if (d < bestD || (d === bestD && c.word < rest[best].word)) {
        bestD = d;
        best = i;
      }
    }
    cur = rest[best];
    used[best] = 1;
    out.push(cur);
  }
  return out;
}

function paletteForm(rgba, colours, order) {
  const entries = paletteOrder(colours, order);
  const index = new Map(entries.map((c, i) => [c.word, i]));
  const plte = new Uint8Array(entries.length * 3);
  let transparent = 0;
  entries.forEach((c, i) => {
    plte[i * 3] = c.rgba[0];
    plte[i * 3 + 1] = c.rgba[1];
    plte[i * 3 + 2] = c.rgba[2];
    if (c.rgba[3] !== 255) transparent = i + 1;
  });
  const trns = transparent === 0 ? null : Uint8Array.from(entries.slice(0, transparent), (c) => c.rgba[3]);
  const n = rgba.length >>> 2;
  const u32 = new Uint32Array(rgba.buffer, rgba.byteOffset, n);
  const indices = new Uint8Array(n);
  for (let i = 0; i < n; i++) indices[i] = index.get(u32[i]);
  return { colourType: 3, bpp: 1, samples: indices, plte, trns };
}

// The forms the screen tries for an image.
function formsOf(rgba) {
  const { opaque, grey, colours } = analyse(rgba);
  const forms = [];
  if (colours !== null) {
    for (const order of ['count', 'luminance', 'greedy']) {
      forms.push(paletteForm(rgba, colours, order));
    }
    if (!grey) return forms;
  }
  const key = opaque ? -1 : transparentKey(rgba, grey);
  let ct;
  let trns = null;
  if (grey) {
    ct = opaque || key !== -1 ? 0 : 4;
    if (key !== -1) trns = Uint8Array.of(0, key);
  } else {
    ct = opaque || key !== -1 ? 2 : 6;
    if (key !== -1) trns = Uint8Array.of(0, key >>> 16, 0, (key >>> 8) & 0xff, 0, key & 0xff);
  }
  const bpp = { 0: 1, 2: 3, 4: 2, 6: 4 }[ct];
  forms.push({ colourType: ct, bpp, samples: samplesOf(rgba, ct), plte: null, trns });
  return forms;
}

// ---------------------------------------------------------------- filters

function filterRow(type, cur, prev, bpp, out) {
  const n = cur.length;
  if (type === 0) {
    out.set(cur);
  } else if (type === 1) {
    for (let i = 0; i < n; i++) out[i] = cur[i] - (i >= bpp ? cur[i - bpp] : 0);
  } else if (type === 2) {
    for (let i = 0; i < n; i++) out[i] = cur[i] - (prev === null ? 0 : prev[i]);
  } else if (type === 3) {
    for (let i = 0; i < n; i++) out[i] = cur[i] - (((i >= bpp ? cur[i - bpp] : 0) + (prev === null ? 0 : prev[i])) >> 1);
  } else {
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
  for (let i = 0; i < row.length; i++) {
    const v = row[i];
    s += v < 128 ? v : 256 - v;
  }
  return s;
}

function pairsOf(row, seen, stamp) {
  let n = 0;
  for (let i = 1; i < row.length; i++) {
    const pair = (row[i - 1] << 8) | row[i];
    if (seen[pair] !== stamp) {
      seen[pair] = stamp;
      n++;
    }
  }
  return n;
}

const BRUTE_CONTEXT = 32768;
const BRUTE_LEVEL = 4;

// The raw data of an image of `samples` (height rows of width x bpp
// samples), each row behind its filter byte, by `choice`: a filter type
// (0 to 4) for every row, or 'minsum', 'pairs' or 'brute' (per-row: the
// filter whose row, deflated at level 4 after the 32 KiB written before
// it, is smallest). Ties keep the lower filter type.
function filtered(samples, width, height, bpp, choice) {
  const stride = width * bpp;
  const raw = new Uint8Array(height * (stride + 1));
  const trial = Array.from({ length: 5 }, () => new Uint8Array(stride));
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
    let type = 0;
    let best = Infinity;
    for (let t = 0; t < 5; t++) {
      filterRow(t, cur, prev, bpp, trial[t]);
      let cost;
      if (choice === 'minsum') cost = signedSum(trial[t]);
      else if (choice === 'pairs') cost = pairsOf(trial[t], seen, ++stamp);
      else {
        const before = raw.subarray(Math.max(0, at - BRUTE_CONTEXT), at);
        const rowBuf = new Uint8Array(stride + 1);
        rowBuf[0] = t;
        rowBuf.set(trial[t], 1);
        cost = before.length === 0
          ? deflateSync(rowBuf, { level: BRUTE_LEVEL, memLevel: 9 }).length
          : deflateSync(rowBuf, { level: BRUTE_LEVEL, memLevel: 9, dictionary: before }).length;
      }
      if (cost < best) {
        best = cost;
        type = t;
      }
    }
    raw[at] = type;
    raw.set(trial[type], at + 1);
  }
  return raw;
}

function adler32(bytes) {
  let a = 1;
  let b = 0;
  for (let i = 0; i < bytes.length;) {
    const end = Math.min(bytes.length, i + 5552);
    for (; i < end; i++) {
      a += bytes[i];
      b += a;
    }
    a %= 65521;
    b %= 65521;
  }
  return ((b << 16) | a) >>> 0;
}

// Deflate `data` in segments of `segBytes`, flushing with Z_SYNC_FLUSH
// between them: one zlib stream whose blocks each get fresh Huffman
// tables, which adapts to regions of the image with different statistics.
// Returns the zlib stream (header + raw deflate + adler32).
function segDeflate(data, segBytes, opts) {
  return new Promise((resolve, reject) => {
    const d = createDeflateRaw(opts);
    const chunks = [];
    d.on('data', (c) => chunks.push(c));
    d.on('error', reject);
    d.on('end', () => {
      const raw = Buffer.concat(chunks);
      const out = new Uint8Array(raw.length + 6);
      out[0] = 0x78;
      out[1] = 0xda;
      out.set(raw, 2);
      const a = adler32(data);
      out[out.length - 4] = (a >>> 24) & 0xff;
      out[out.length - 3] = (a >>> 16) & 0xff;
      out[out.length - 2] = (a >>> 8) & 0xff;
      out[out.length - 1] = a & 0xff;
      resolve(out);
    });
    (async () => {
      let at = 0;
      while (at < data.length) {
        const end = Math.min(data.length, at + segBytes);
        const last = end === data.length;
        if (!d.write(data.subarray(at, end))) await new Promise((r) => d.once('drain', r));
        at = end;
        if (!last) await new Promise((r) => d.flush(zlibConstants.Z_SYNC_FLUSH, r));
      }
      d.end();
    })().catch(reject);
  });
}

// ------------------------------------------------------------ screening

const SCREEN = { level: 6, memLevel: 8, strategy: zlibConstants.Z_DEFAULT_STRATEGY };

function chunkBytes(form) {
  return (form.plte === null ? 0 : 12 + form.plte.length) + (form.trns === null ? 0 : 12 + form.trns.length);
}

function fnv(data) {
  let h = 2166136261;
  for (let i = 0; i < data.length; i++) {
    h ^= data[i];
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

// Screen every form x filter choice at zlib level 6; return the best
// few distinct filtered streams with their screen sizes (smallest first).
function screen(rgba, width, height) {
  const forms = formsOf(rgba);
  const best = [];
  const seenData = new Set();
  for (const form of forms) {
    const choices = form.colourType === 3 ? [0, 'minsum', 'pairs', 'brute'] : [0, 1, 2, 3, 4, 'minsum', 'pairs', 'brute'];
    const chunks = chunkBytes(form);
    for (const choice of choices) {
      const data = filtered(form.samples, width, height, form.bpp, choice);
      const key = fnv(data);
      if (seenData.has(key)) continue;
      seenData.add(key);
      const zlib = deflateSync(data, SCREEN);
      const bytes = zlib.length + chunks;
      best.push({ form, data, zlib, bytes });
      best.sort((a, b) => a.bytes - b.bytes);
      if (best.length > 3) best.length = 3;
    }
  }
  return best;
}

// The final deflate options tried on the winning streams: level 9,
// both memLevels, default and filtered strategy, plus segmented
// (sync-flushed) streams at two row granularities on the best stream.
// The level-6 screen stream is kept as a candidate too: level 9 is
// occasionally larger (notably on alpha-heavy images).
async function finalStreams(cands, width, height) {
  const out = [];
  const opts = [
    { level: 9, memLevel: 9 },
    { level: 9, memLevel: 8 },
    { level: 9, memLevel: 9, strategy: zlibConstants.Z_FILTERED },
    { level: 9, memLevel: 8, strategy: zlibConstants.Z_FILTERED },
  ];
  for (let ci = 0; ci < cands.length; ci++) {
    const cand = cands[ci];
    out.push({ form: cand.form, stream: cand.zlib, bytes: cand.bytes });
    const n = ci <= 1 ? opts.length : 1;
    for (let i = 0; i < n; i++) {
      const stream = deflateSync(cand.data, opts[i]);
      out.push({ form: cand.form, stream, bytes: stream.length + chunkBytes(cand.form) });
    }
    if (ci === 0) {
      const rowBytes = width * cand.form.bpp + 1;
      for (const rows of [45, 90, 180]) {
        const stream = await segDeflate(cand.data, rows * rowBytes, { level: 9, memLevel: 8 });
        out.push({ form: cand.form, stream, bytes: stream.length + chunkBytes(cand.form) });
      }
    }
  }
  out.sort((a, b) => a.bytes - b.bytes);
  return out[0];
}

function pngOfForm(width, height, form, idat) {
  const chunks = [['IHDR', ihdrOf(width, height, form.colourType)]];
  if (form.plte !== null) chunks.push(['PLTE', form.plte]);
  if (form.trns !== null) chunks.push(['tRNS', form.trns]);
  chunks.push(['IDAT', idat]);
  chunks.push(['IEND', new Uint8Array(0)]);
  return pngOf(chunks);
}

async function encodeImage(rgba, width, height) {
  const cands = screen(rgba, width, height);
  const best = await finalStreams(cands, width, height);
  return pngOfForm(width, height, best.form, best.stream);
}

// ------------------------------------------------------------------ main

async function main() {
  for (const id of readdirSync(INPUT_DIR).sort()) {
    const image = decodePng(new Uint8Array(readFileSync(join(INPUT_DIR, id, 'image.png'))));
    const out = await encodeImage(image.rgba, image.width, image.height);
    const dir = join(OUTPUT_DIR, id);
    mkdirSync(dir, { recursive: true });
    const path = join(dir, 'image.png');
    writeFileSync(path, out);
    chmodSync(path, 0o644);
  }
}

main().catch((err) => {
  throw err;
});
