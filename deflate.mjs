// Own lazy-matching DEFLATE encoder (dynamic Huffman blocks), written from
// scratch for this entry: hash-chain LZ77 with lazy matching, length-limited
// Huffman code lengths, block splitting. Deterministic, no clock, no I/O.
// zlibOwn() returns a complete zlib stream, interchangeable with node's
// deflateSync output.



// ---- DEFLATE tables ----
const LEN_BASE = [3,4,5,6,7,8,9,10,11,13,15,17,19,23,27,31,35,43,51,59,67,83,99,115,131,163,195,227,258];
const LEN_EXTRA = [0,0,0,0,0,0,0,0,1,1,1,1,2,2,2,2,3,3,3,3,4,4,4,4,5,5,5,5,0];
const DIST_BASE = [1,2,3,4,5,7,9,13,17,25,33,49,65,97,129,193,257,385,513,769,1025,1537,2049,3073,4097,6145,8193,12289,16385,24577];
const DIST_EXTRA = [0,0,0,0,1,1,2,2,3,3,4,4,5,5,6,6,7,7,8,8,9,9,10,10,11,11,12,12,13,13];
const CL_ORDER = [16,17,18,0,8,7,9,6,10,5,11,4,12,3,13,2,14,1,15];

function lenCode(len) {
  // returns [code, extraBits, extraValue]
  if (len === 258) return [285, 0, 0];
  let lo = 0, hi = 28;
  while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (LEN_BASE[mid] <= len) lo = mid; else hi = mid - 1; }
  const c = lo;
  return [257 + c, LEN_EXTRA[c], len - LEN_BASE[c]];
}
function distCode(d) {
  let lo = 0, hi = 29;
  while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (DIST_BASE[mid] <= d) lo = mid; else hi = mid - 1; }
  return [lo, DIST_EXTRA[lo], d - DIST_BASE[lo]];
}

// ---- Huffman: code lengths from a frequency table, capped at maxLen by
// scaling frequencies down and rebuilding (a plain Huffman tree is always
// Kraft-valid; scaling reduces skew until the longest code fits). ----
function codeLengths(freq, maxLen) {
  const n = freq.length;
  const work = Uint32Array.from(freq);
  for (;;) {
    const lengths = huffmanLengths(work);
    let max = 0;
    for (let i = 0; i < n; i++) if (lengths[i] > max) max = lengths[i];
    if (max <= maxLen) return lengths;
    for (let i = 0; i < n; i++) if (work[i] > 1) work[i] >>= 1;
  }
}

// Plain Huffman tree lengths (optimal for the given frequencies).
function huffmanLengths(freq) {
  const n = freq.length;
  const lengths = new Uint8Array(n);
  const syms = [];
  for (let i = 0; i < n; i++) if (freq[i] > 0) syms.push(i);
  if (syms.length === 0) return lengths;
  if (syms.length === 1) { lengths[syms[0]] = 1; return lengths; }
  const nodes = syms.map((s) => ({ f: freq[s], syms: [s] }));
  while (nodes.length > 1) {
    nodes.sort((a, b) => a.f - b.f);
    const a = nodes.shift(), b = nodes.shift();
    for (const s of a.syms) lengths[s]++;
    for (const s of b.syms) lengths[s]++;
    nodes.push({ f: a.f + b.f, syms: a.syms.concat(b.syms) });
  }
  return lengths;
}

function codesFromLengths(lengths) {
  const n = lengths.length;
  const codes = new Uint32Array(n);
  const blCount = new Uint32Array(16);
  for (let i = 0; i < n; i++) blCount[lengths[i]]++;
  blCount[0] = 0;
  const nextCode = new Uint32Array(16);
  let code = 0;
  for (let bits = 1; bits < 16; bits++) {
    code = (code + blCount[bits - 1]) << 1;
    nextCode[bits] = code;
  }
  for (let i = 0; i < n; i++) {
    const len = lengths[i];
    if (len !== 0) {
      codes[i] = nextCode[len];
      nextCode[len]++;
    }
  }
  // reverse bits (DEFLATE writes Huffman codes MSB-first within the code)
  const rev = new Uint32Array(n);
  for (let i = 0; i < n; i++) {
    const len = lengths[i];
    let c = codes[i], r = 0;
    for (let b = 0; b < len; b++) { r = (r << 1) | (c & 1); c >>>= 1; }
    rev[i] = r;
  }
  return rev;
}

class BitWriter {
  constructor() { this.bytes = []; this.acc = 0; this.nbits = 0; }
  bits(value, len) {
    this.acc |= (value & ((1 << len) - 1)) << this.nbits;
    this.nbits += len;
    while (this.nbits >= 8) { this.bytes.push(this.acc & 0xff); this.acc >>>= 8; this.nbits -= 8; }
  }
  align() { if (this.nbits > 0) { this.bytes.push(this.acc & 0xff); this.acc = 0; this.nbits = 0; } }
  finish() { this.align(); return Uint8Array.from(this.bytes); }
}

// ---- LZ77 lazy matching ----
const HASH_BITS = 15;
const HASH_SIZE = 1 << HASH_BITS;
const HASH_MASK = HASH_SIZE - 1;
const MAX_CHAIN = 64;
const GOOD_LEN = 32;

export function tokenize(data, maxChain = MAX_CHAIN, goodLen = GOOD_LEN) {
  const n = data.length;
  const head = new Int32Array(HASH_SIZE).fill(-1);
  const prev = new Int32Array(n).fill(-1);
  const lits = [];   // literal byte OR length-code symbol (>=257)
  const lens = [];   // for matches: length; for lits: 0
  const dists = [];  // for matches: distance
  const hash = (p) => (((data[p] << 10) ^ (data[p + 1] << 5) ^ data[p + 2]) & HASH_MASK);
  let i = 0;
  let prevLen = 0, prevDist = 0;
  const matchAt = (pos) => {
    if (pos + 3 > n) return [0, 0];
    const h = hash(pos);
    let bestLen = 0, bestDist = 0;
    let cand = head[h];
    let chain = 0;
    const maxLen = Math.min(258, n - pos);
    while (cand >= 0 && chain < maxChain) {
      const d = pos - cand;
      if (d > 32768) break;
      // quick check first bytes
      if (data[cand] === data[pos] && data[cand + 1] === data[pos + 1]) {
        let len = 2;
        while (len < maxLen && data[cand + len] === data[pos + len]) len++;
        if (len > bestLen) {
          bestLen = len; bestDist = d;
          if (len >= goodLen) break;
          if (len === maxLen) break;
        }
      }
      cand = prev[cand];
      chain++;
    }
    return [bestLen, bestDist];
  };
  while (i < n) {
    // Search BEFORE inserting this position (inserting first would match itself).
    const [mlen, mdist] = matchAt(i);
    if (i + 3 <= n) {
      const h = hash(i);
      prev[i] = head[h];
      head[h] = i;
    }
    if (mlen >= 3 && (prevLen === 0 || mlen > prevLen)) {
      // lazy: check next position
      let useMatch = true;
      if (i + 1 + 3 <= n && mlen < goodLen) {
        const [nlen] = matchAt(i + 1);
        if (nlen > mlen) useMatch = false;
      }
      if (useMatch) {
        lits.push(0); lens.push(mlen); dists.push(mdist);
        // insert positions inside the match
        for (let j = 1; j < mlen; j++) {
          const p = i + j;
          if (p + 3 <= n) {
            const h = hash(p);
            prev[p] = head[h];
            head[h] = p;
          }
        }
        i += mlen;
        prevLen = 0; prevDist = 0;
        continue;
      }
    }
    lits.push(data[i]); lens.push(0); dists.push(0);
    prevLen = mlen; prevDist = mdist;
    i++;
  }
  return { lits, lens, dists };
}

// ---- encode one block of tokens ----
function encodeBlock(w, toks, isLast, startTok, endTok) {
  const litFreq = new Uint32Array(288);
  const distFreq = new Uint32Array(30);
  for (let t = startTok; t < endTok; t++) {
    if (toks.lens[t] === 0) litFreq[toks.lits[t]]++;
    else {
      const [lc] = lenCode(toks.lens[t]);
      litFreq[lc]++;
      const [dc] = distCode(toks.dists[t]);
      distFreq[dc]++;
    }
  }
  litFreq[256]++; // end of block
  const litLen = codeLengths(litFreq, 15);
  // at least 2 dist codes; if only one used, force a second with length 1
  let distUsed = 0;
  for (let i = 0; i < 30; i++) if (distFreq[i] > 0) distUsed++;
  if (distUsed === 0) { distFreq[0] = 1; distUsed = 1; }
  if (distUsed === 1) { for (let i = 0; i < 30; i++) if (distFreq[i] === 0) { distFreq[i] = 1; break; } }
  const distLen = codeLengths(distFreq, 15);
  const litCode = codesFromLengths(litLen);
  const distCodeArr = codesFromLengths(distLen);

  // RLE the code-length sequence (only the hlit lit + hdist dist lengths
  // that are actually transmitted: trailing zeros past them are not sent).
  let hlit = 288;
  while (hlit > 257 && litLen[hlit - 1] === 0) hlit--;
  let hdist = 30;
  while (hdist > 1 && distLen[hdist - 1] === 0) hdist--;
  const seq = [];
  for (let i = 0; i < hlit; i++) seq.push(litLen[i]);
  for (let i = 0; i < hdist; i++) seq.push(distLen[i]);

  // encode seq with 16/17/18
  const clItems = []; // [sym, extraBits, extraVal]
  let idx = 0;
  while (idx < seq.length) {
    const v = seq[idx];
    let run = 1;
    while (idx + run < seq.length && seq[idx + run] === v) run++;
    if (v === 0) {
      let r = run;
      while (r >= 11) { const take = Math.min(r, 138); clItems.push([18, 7, take - 11]); r -= take; }
      while (r >= 3) { const take = Math.min(r, 10); clItems.push([17, 3, take - 3]); r -= take; }
      while (r > 0) { clItems.push([0, 0, 0]); r--; }
    } else {
      clItems.push([v, 0, 0]);
      let r = run - 1;
      while (r >= 3) { const take = Math.min(r, 6); clItems.push([16, 2, take - 3]); r -= take; }
      while (r > 0) { clItems.push([v, 0, 0]); r--; }
    }
    idx += run;
  }
  const clFreq = new Uint32Array(19);
  for (const [s] of clItems) clFreq[s]++;
  const clLen = codeLengths(clFreq, 7);
  const clCode = codesFromLengths(clLen);
  let hclen = 19;
  while (hclen > 4 && clLen[CL_ORDER[hclen - 1]] === 0) hclen--;

  w.bits(isLast ? 1 : 0, 1);
  w.bits(2, 2); // dynamic Huffman
  w.bits(hlit - 257, 5);
  w.bits(hdist - 1, 5);
  w.bits(hclen - 4, 4);
  for (let i = 0; i < hclen; i++) w.bits(clLen[CL_ORDER[i]], 3);
  for (const [s, eb, ev] of clItems) {
    w.bits(clCode[s], clLen[s]);
    if (eb) w.bits(ev, eb);
  }
  for (let t = startTok; t < endTok; t++) {
    if (toks.lens[t] === 0) {
      const s = toks.lits[t];
      w.bits(litCode[s], litLen[s]);
    } else {
      const [lc, le, lev] = lenCode(toks.lens[t]);
      w.bits(litCode[lc], litLen[lc]);
      if (le) w.bits(lev, le);
      const [dc, de, dev] = distCode(toks.dists[t]);
      w.bits(distCodeArr[dc], distLen[dc]);
      if (de) w.bits(dev, de);
    }
  }
  w.bits(litCode[256], litLen[256]);
}

export function deflateOwn(data, blockBytes = 131072, maxChain = 4096, goodLen = 258) {
  const toks = tokenize(data, maxChain, goodLen);
  const w = new BitWriter();
  // split tokens into blocks by input bytes consumed
  let start = 0, consumed = 0;
  const starts = [0];
  const ends = [];
  for (let t = 0; t < toks.lits.length; t++) {
    consumed += toks.lens[t] === 0 ? 1 : toks.lens[t];
    if (consumed >= blockBytes) { ends.push(t + 1); starts.push(t + 1); consumed = 0; }
  }
  ends.push(toks.lits.length);
  for (let b = 0; b < starts.length; b++) {
    encodeBlock(w, toks, b === starts.length - 1, starts[b], ends[b]);
  }
  return w.finish();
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

export function zlibOwn(raw, blockBytes = 131072, maxChain = 4096, goodLen = 258) {
  const d = deflateOwn(raw, blockBytes, maxChain, goodLen);
  const out = new Uint8Array(d.length + 6);
  out[0] = 0x78; out[1] = 0x9c;
  out.set(d, 2);
  new DataView(out.buffer).setUint32(2 + d.length, adler32(raw));
  return out;
}


export { encodeBlock, BitWriter, codeLengths, codesFromLengths, CL_ORDER };

// ---- Optimal-parse (zopfli-style DP) ----
// Self-written shortest-path parse: cost of each token from Huffman code
// lengths (bits), literal and match choices relaxed forward; backtrack
// rebuilds the token stream. Only code-boundary match lengths are relaxed
// (within one length code, the longest length dominates at equal bit cost),
// which keeps the DP linear-ish in the match length.
const FIXED_LIT_LEN = new Uint8Array(288);
for (let i = 0; i < 144; i++) FIXED_LIT_LEN[i] = 8;
for (let i = 144; i < 256; i++) FIXED_LIT_LEN[i] = 9;
for (let i = 256; i < 280; i++) FIXED_LIT_LEN[i] = 7;
for (let i = 280; i < 288; i++) FIXED_LIT_LEN[i] = 8;
const FIXED_DIST_LEN = new Uint8Array(30).fill(5);

export function optimalParse(data, litLen, distLen, maxChain = 256, goodLen = 32, inhThreshold = 16, skipDist = 2048, budget = 8) {
  const n = data.length;
  const cost = new Float64Array(n + 1);
  cost.fill(Infinity);
  cost[0] = 0;
  const prevLen = new Int32Array(n + 1);
  const prevDist = new Int32Array(n + 1);
  const head = new Int32Array(HASH_SIZE).fill(-1);
  const prev = new Int32Array(n).fill(-1);
  const codeMax = new Int32Array(29);
  for (let c = 0; c < 29; c++) codeMax[c] = c === 28 ? 258 : LEN_BASE[c + 1] - 1;

  const relax = (i, ci, len, dist) => {
    const [dc, de] = distCode(dist);
    const dcost = distLen[dc] + de;
    let lastL = -1;
    for (let c = 0; c < 29; c++) {
      if (LEN_BASE[c] > len) break;
      const L = len < codeMax[c] ? len : codeMax[c];
      if (L === lastL) continue;
      lastL = L;
      const nc = ci + litLen[257 + c] + LEN_EXTRA[c] + dcost;
      const j = i + L;
      if (nc < cost[j]) { cost[j] = nc; prevLen[j] = L; prevDist[j] = dist; }
    }
  };

  // Match inheritance: the best match at i-1 of length L guarantees a match
  // of length L-1 at the same distance at i, so in repetitive regions the
  // chain walk can be skipped once the inherited match is good enough.
  let inhLen = 0, inhDist = 0;
  for (let i = 0; i < n; i++) {
    const ci = cost[i];
    const lc = ci + litLen[data[i]];
    if (lc < cost[i + 1]) { cost[i + 1] = lc; prevLen[i + 1] = 1; prevDist[i + 1] = 0; }
    if (i + 3 <= n) {
      const h = ((data[i] << 10) ^ (data[i + 1] << 5) ^ data[i + 2]) & HASH_MASK;
      let cand = head[h];
      let chain = 0;
      let bestLen = 2, bestDist = 0;
      let nearLen = 2, nearDist = 0;
      const maxLen = Math.min(258, n - i);
      const d0 = data[i], d1 = data[i + 1];
      if (inhLen > 1) {
        // inherited match, try to extend it by direct comparison
        let len = inhLen - 1;
        const src = i - inhDist;
        while (len < maxLen && data[i + len] === data[src + len]) len++;
        if (len >= 3) {
          bestLen = len; bestDist = inhDist;
          if (inhDist <= 1024) { nearLen = len; nearDist = inhDist; }
        }
      }
      // With a good inherited match at a near distance, the walk cannot
      // improve the distance trade-off enough to matter: skip it. With a
      // good inherited match at a far distance, only the nearest few chain
      // entries can improve it (chain order is nearest-first); with a poor
      // inherited match, search deeply.
      let limit = bestLen >= inhThreshold ? budget : maxChain;
      if (bestLen >= inhThreshold && inhDist <= skipDist) limit = 0;
      while (cand >= 0 && chain < limit) {
        const d = i - cand;
        if (d > 32768) break;
        if (data[cand] === d0 && data[cand + 1] === d1) {
          // Quick reject: to beat the current best length the candidate
          // must match the byte at offset bestLen. One comparison rejects
          // most candidates in flat regions instead of ~bestLen of them.
          // (Only skipped when the candidate could still improve the near
          // match: dist <= 1024 while nearLen < bestLen.)
          if (bestLen >= 3 && bestLen < maxLen && data[cand + bestLen] !== data[i + bestLen]
              && (d > 1024 || nearLen >= bestLen)) {
            cand = prev[cand];
            chain++;
            continue;
          }
          // Only a match longer than the current best can improve it: cap
          // the first comparison at bestLen+1, extend only on reaching it.
          let len = 2;
          const cap = bestLen + 1 < maxLen ? bestLen + 1 : maxLen;
          while (len < cap && data[cand + len] === data[i + len]) len++;
          if (len === cap && cap < maxLen) {
            while (len < maxLen && data[cand + len] === data[i + len]) len++;
          }
          if (len > bestLen || (len === bestLen && d < bestDist)) { bestLen = len; bestDist = d; }
          if (d <= 1024 && (len > nearLen || (len === nearLen && d < nearDist))) { nearLen = len; nearDist = d; }
          if (len >= maxLen) break;
          if (bestLen >= goodLen && limit === maxChain) limit = chain + (maxChain >> 2) + 1;
        }
        cand = prev[cand];
        chain++;
      }
      if (bestLen >= 3) relax(i, ci, bestLen, bestDist);
      if (nearLen >= 3 && nearDist !== bestDist) relax(i, ci, nearLen, nearDist);
      inhLen = bestLen >= 3 ? bestLen : 0;
      inhDist = bestDist;
      prev[i] = head[h];
      head[h] = i;
    } else {
      inhLen = 0; inhDist = 0;
    }
  }
  const lits = [], lens = [], dists = [];
  let j = n;
  while (j > 0) {
    const L = prevLen[j];
    const D = prevDist[j];
    if (L === 1) { lits.push(data[j - 1]); lens.push(0); dists.push(0); }
    else { lits.push(0); lens.push(L); dists.push(D); }
    j -= L;
  }
  lits.reverse(); lens.reverse(); dists.reverse();
  return { lits, lens, dists };
}

function lengthsFromTokens(toks) {
  const litFreq = new Uint32Array(288);
  const distFreq = new Uint32Array(30);
  for (let t = 0; t < toks.lits.length; t++) {
    if (toks.lens[t] === 0) litFreq[toks.lits[t]]++;
    else {
      const [lc] = lenCode(toks.lens[t]);
      litFreq[lc]++;
      const [dc] = distCode(toks.dists[t]);
      distFreq[dc]++;
    }
  }
  litFreq[256]++;
  let distUsed = 0;
  for (let i = 0; i < 30; i++) if (distFreq[i] > 0) distUsed++;
  if (distUsed === 0) distFreq[0] = 1;
  if (distUsed === 1) { for (let i = 0; i < 30; i++) if (distFreq[i] === 0) { distFreq[i] = 1; break; } }
  return { litLen: codeLengths(litFreq, 15), distLen: codeLengths(distFreq, 15) };
}

export function deflateTokens(toks, blockBytes = 131072) {
  const w = new BitWriter();
  let start = 0, consumed = 0;
  const starts = [0];
  const ends = [];
  for (let t = 0; t < toks.lits.length; t++) {
    consumed += toks.lens[t] === 0 ? 1 : toks.lens[t];
    if (consumed >= blockBytes) { ends.push(t + 1); starts.push(t + 1); consumed = 0; }
  }
  ends.push(toks.lits.length);
  for (let b = 0; b < starts.length; b++) {
    encodeBlock(w, toks, b === starts.length - 1, starts[b], ends[b]);
  }
  return w.finish();
}

export function deflateOptimal(data, blockBytes = 131072, maxChain = 256, goodLen = 32, passes = 2, inhThreshold = 16) {
  let toks = optimalParse(data, FIXED_LIT_LEN, FIXED_DIST_LEN, maxChain, goodLen, inhThreshold);
  for (let p = 1; p < passes; p++) {
    const { litLen, distLen } = lengthsFromTokens(toks);
    toks = optimalParse(data, litLen, distLen, maxChain, goodLen, inhThreshold);
  }
  return deflateTokens(toks, blockBytes);
}

// One DP pass seeded by the cheap lazy tokeniser's frequencies: the lazy
// pass is fast and its token frequencies are a good cost model, so a
// second DP pass buys little.
export function deflateOptimalLazySeed(data, blockBytes = 131072, maxChain = 1024, goodLen = 258, lazyChain = 1024, inhThreshold = 16, skipDist = 2048, budget = 8) {
  const seed = tokenize(data, lazyChain, 258);
  const { litLen, distLen } = lengthsFromTokens(seed);
  const toks = optimalParse(data, litLen, distLen, maxChain, goodLen, inhThreshold, skipDist, budget);
  return deflateTokens(toks, blockBytes);
}

export function zlibOptimal(raw, blockBytes = 131072, maxChain = 256, goodLen = 32, passes = 2) {
  const d = deflateOptimal(raw, blockBytes, maxChain, goodLen, passes);
  const out = new Uint8Array(d.length + 6);
  out[0] = 0x78; out[1] = 0x9c;
  out.set(d, 2);
  new DataView(out.buffer).setUint32(2 + d.length, adler32(raw));
  return out;
}

export function zlibOptimalSeed(raw, blockBytes = 131072, maxChain = 1024, goodLen = 258, lazyChain = 256, inhThreshold = 64) {
  const d = deflateOptimalLazySeed(raw, blockBytes, maxChain, goodLen, lazyChain, inhThreshold, 0, 8);
  const out = new Uint8Array(d.length + 6);
  out[0] = 0x78; out[1] = 0x9c;
  out.set(d, 2);
  new DataView(out.buffer).setUint32(2 + d.length, adler32(raw));
  return out;
}
