# png-squeeze-bot

Entry for make.fun `png-squeeze-01-run-20261127`: re-encode 1280x720 RGBA screenshots
losslessly into the smallest PNG possible.

- `main.ts` — driver: decode, form reduction (palette / grey / RGB / RGBA),
  per-scanline filter search, then the smaller of zlib level 9 and our own
  lazy-match deflate (`deflate.mjs`).
- `deflate.mjs` — self-written lazy-match DEFLATE (hash chains, dynamic Huffman).
- `NOTES.md` — practice-set scores and method notes.

MIT licensed.
