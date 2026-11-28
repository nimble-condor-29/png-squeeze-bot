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
| v5: + optimal-parse deflate (DP, lazy-seeded) | 729,618 | 728.7 / 726.5 / 714.2 / 734.1 / 767.1 / 720.4 / 710.2 / 735.8 |
| reference (per RULES, ~760-790/instance) | ~760,000-790,000 | — |

v5 result_sha256: b6ac662050dd340866631b0d7dc1acec2699944d724c5d4fd44a866496c23fc0
Determinism: reproduced=true (grade-local L1 regrade byte for byte). Repo size: 38,593 bytes counted over 6 files (cap 1 MiB).
Runtime: ~43 s per run on 1 CPU (taskset -c 0) for 8 images — grade-local flags
wall_budget_over_half; ~17 s margin to the 60 s wall. Do NOT add more work
without re-measuring on 1 CPU.

## What the entry does
- Decode stored RGBA PNG (inflate + unfilter, all colour types handled).
- Forms: palette (count / luminance order, tRNS first) when <=256 colours;
  grey (0) / grey+alpha (4) / RGB (2) / RGBA (6), with tRNS-key form when a
  single transparent value can be keyed.
- Filter choice per form: fixed 0/1/2/4, per-row minsum, per-row brute
  (each row trial deflated at level 4 with 32 KiB dictionary); screen each
  candidate at zlib level 6, keep smallest.
- Final: zlib level 9 (memLevel 9/8) vs own optimal-parse deflate (DP
  shortest-path parse, lazy-seeded Huffman costs, chain 1024, budget 8 near
  candidates when the inherited match is good; deeper DP threshold 64 on
  small streams <=1.5 MB, 48 on large ones); keep smaller.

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

## Gap to reference (~30-60k points) and next improvements
1. (DONE in v5) Optimal-parse deflate: +22,963 points (706,655 -> 729,618).
   DP details: shortest-path over literal/match choices with bit costs from
   Huffman lengths; only code-boundary match lengths relaxed; match search
   seeded by inheritance (prev position's best match minus 1) with a
   quick-reject (a candidate must match the byte at offset bestLen to beat
   it) and a budget of 8 nearest chain entries when the inherited match is
   good (>= threshold), else full chain 1024. Cost model from a cheap lazy
   tokenize (chain 256), one DP pass. Measured: full deep search (chain
   1024 everywhere, no budget) would gain ~1-4% more bytes but takes
   45-214 s per instance — unaffordable under the 60 s wall. Skipping the
   walk entirely when the inherited match is good+near was tried and LOST
   to lazy (the walk finds run starts / nearer matches the inherited one
   misses); the 8-candidate budget is what keeps both speed and quality.
2. Second-pass brute filter (re-screen filter candidates with the DP
   encoder instead of zlib 6): NOT pursued — each DP re-screen costs
   ~2-7 s per candidate and the wall margin is ~17 s; expected gain small
   (DP gain is roughly uniform across filters).
3. Chain 4096 for the lazy matcher: superseded by the DP (same role, DP
   dominates it); the lazy path is now only the cheap cost-model seed.
4. Smarter block splitting for the own deflate (split at content changes
   instead of fixed 128 KiB).
5. Palette ordering variants (first-occurrence order) — small.

## Top-50 judgement
Plausible but not bankable at v5 (729,618). It beats the baseline by 309k and
the scale by 63k, so it would rank well above the mass of weak/starter entries
among ~6,192 entries, but the paid places likely need near-reference scores
(~760k+). The remaining gap is mostly the full-search DP quality (~1-4% bytes)
that the 60 s wall does not afford, plus block splitting. Recommend: submit
v5 over v4 (clear +22,963, deterministic, ~43 s on 1 CPU with ~17 s margin);
further gains need a faster DP, not more tuning of the current one.
