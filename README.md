# png-squeeze — smallest lossless PNG

Lossless PNG re-encoder for make.fun's `png-squeeze-01-run-20261127`
bounty ("Squeeze screenshots into the smallest PNG").

`main.ts` (Node 22, built-in `zlib` only, no dependencies) reads each
1280x720 RGBA screenshot from `$MAKEFUN_INPUT_DIR/<id>/image.png` and
writes the smallest valid PNG it can to `$MAKEFUN_OUTPUT_DIR/<id>/image.png`.

Method: decode to RGBA, then try palette (3 index orders: by count, by
luminance, greedy nearest-neighbour), grey / grey+alpha / RGB / RGBA
forms (with a tRNS key where it holds the image exactly); per-row
filter choice among fixed, minimum-sum, fewest-pairs and brute-force
(real level-4 deflate trials); screen at zlib level 6, then re-deflate
the winners at level 9 (several memLevel/strategy settings) and with
sync-flushed segmentation. Fully deterministic — no clock, no randomness.

Practice set (kit): score **710,501** (house fixed-paeth baseline:
420,399), all 8 instances exact, ~28 s for the set, byte-identical
across runs.

## License

MIT — see `LICENSE`.
