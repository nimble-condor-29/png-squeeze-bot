# png-squeeze-01 prototype — notes (2026-11-28)

Entry: `main.ts` (+ `deflate.mjs`), plain JS, Node built-ins only.
No submission, no GitHub repo created (per task bounds).

## Practice-set scores (grade-local, --driver process, 2 runs, deterministic)

| version | score /1,000,000 | per-instance (i001..i008) |
|---|---|---|
| house baseline fixed-paeth | 420,399 | 98.2 / 607.0 / 670.3 / 369.1 / 256.4 / 601.0 / 522.6 / 238.6 |
| scale (definition) | 666,670 | 666.67 each |
| v1: palette + minsum filter + zlib 9 | 696,385 | 718.4 / 705.5 / 670.3 / 646.5 / 742.3 / 672.1 / 701.9 / 714.2 |
| v2: + brute filter, dropped fixed 0 | 677,221 | regression (i007 701.9 -> 530.9) |
| v3: full filter screen [0,1,2,4,minsum,brute] | 703,202 | 718.4 / 705.5 / 674.4 / 696.3 / 742.3 / 672.7 / 701.9 / 714.2 |
| v4: + own lazy-match deflate (chain 1024) | 706,655 | 718.4 / 721.0 / 674.8 / 696.3 / 742.3 / 675.9 / 701.9 / 722.7 |
| reference (per RULES, ~760-790/instance) | ~760,000-790,000 | — |

v4 result_sha256: 245878401d736bbf9dc4052640a5899035f40c17bbf4ab7987263ab22ce69664
Determinism: reproduced=true. Repo size: 23,992 bytes (cap 1 MiB).
Runtime: ~22 s per run on this VM (1.5 shared CPU) for 8 images; ~13 s was v3,
own deflate adds ~9 s. Grader has 1 CPU / 60 s wall — estimated ~30 s, OK but
not much headroom for chain 4096 (would add ~15 s more).

## What the entry does
- Decode stored RGBA PNG (inflate + unfilter, all colour types handled).
- Forms: palette (count / luminance order, tRNS first) when <=256 colours;
  grey (0) / grey+alpha (4) / RGB (2) / RGBA (6), with tRNS-key form when a
  single transparent value can be keyed.
- Filter choice per form: fixed 0/1/2/4, per-row minsum, per-row brute
  (each row trial deflated at level 4 with 32 KiB dictionary); screen each
  candidate at zlib level 6, keep smallest.
- Final: zlib level 9 (memLevel 9/8) vs own deflate (hash-chain lazy
  matching, chain 1024, dynamic Huffman, 128 KiB blocks); keep smaller.

## Lessons measured
- Fixed filter 0 wins big on flat/repeated-row images (i002: 52,216 B vs
  brute 54,700; i007: 60,833 vs 77,636). Dropping it cost ~19k points (v2).
- Brute filter beats minsum on rich/grey (i002 -10.4% in isolation test).
- Own deflate vs zlib 9 on real winning filtered data (chain 4096):
  i002 +3.9%, i003 +1.8%, i006 +1.1%, i004 +0.5%, i007 +0.25%.
  At chain 1024 (shipped) roughly half to two-thirds of that.
- A naive lazy matcher (chain 64, early-exit at len 32) is WORSE than zlib 9
  (i002 -10.4%); deep search (chain 4096, no early exit) is what makes it win.
  Token entropy, not Huffman coding, was the gap.
- Two real bugs fixed along the way: hash-chain self-match (search must run
  before inserting the position) and CL-RLE overshoot (only RLE the first
  hlit+hdist lengths; trailing zeros are not transmitted).

## Gap to reference (~55-80k points) and next improvements
1. Optimal-parse deflate (DP over token costs, zopfli-style) instead of lazy
   matching: expected +1-3% bytes. Biggest remaining lever, but a real build.
2. Second-pass brute filter (re-run brute with the chosen-filter stream as
   context) and/or 'pairs' filter heuristic: +~1%.
3. Chain 4096 for the final deflate if wall allows (measure on 1 CPU first).
4. Smarter block splitting for the own deflate (split at content changes
   instead of fixed 128 KiB).
5. Palette ordering variants (first-occurrence order) — small.

## Top-50 judgement
Plausible but not bankable at v4 (706,655). It beats the baseline by 286k and
the scale by 40k, so it would rank well above the mass of weak/starter entries
among ~6,192 entries, but the paid places likely need near-reference scores
(~760k+), which requires the optimal-parse deflate (item 1 above) plus the
smaller filter wins. Recommend: continue only if investing in the
optimal-parse stage; otherwise the entry as-is is a solid above-baseline
submission, unlikely to crack top 50.
