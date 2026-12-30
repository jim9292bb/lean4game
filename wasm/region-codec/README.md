# region-codec

Packs a game's environment for the first visit. The environment is a compacted region, the
memory image Lean's compactor writes: every object of the graph, children before
parents, with absolute pointers. `region-codec.c` turns it into parts and back, byte for
byte, and first moves it to the address the checker will load it at (`move_to`), so that
Lean has no pointer to rewrite. For the Linear Algebra Game: 899 MB raw
(trimmed first: `scripts/trim-region.mjs`), 270 MB as gzip, 54 MB as parts and 4 MB of
strings.

- `client/public/region-codec.wasm` is the module, both directions, built from the one
  source by `build.sh` (clang and wasm-ld with a wasm32 target; 18 was used). It is
  committed, so neither a deploy nor a clone needs a compiler. `built.sha256` ties the
  two together; `scripts/region-codec.test.mjs` checks it.
- `scripts/region-codec.mjs` runs it in Node, for `scripts/compress-artifacts.mjs`.
- `client/public/snapshot-parts.worker.js` runs the decoder in the page.
- What is published where, and the fallback: `wasm/DEPLOY.md`, "Compressed copies".

## Why it is smaller

A general compressor sees 8-byte pointers whose values never repeat. The graph has
structure it cannot see:

- **The order is known.** The objects lie in the order a depth-first walk from the root
  completes them. Walking the same way, the decoder knows where the next new object goes:
  "new" is a symbol, not an address. 31 of 74 million pointers are that.
- **What an object is follows from where it hangs.** Its kind (constructor, field count,
  size) is predicted from the slot that points to it.
- **Where the others point is mostly recent.** Each slot has the targets last seen in
  the same surroundings (the parent's and the previous sibling's targets) as candidates;
  a hit is a symbol. A miss is a distance, within the numbering of the target's kind.
- **Hashes are computed, not sent.** Names, levels and expressions end in a field Lean
  derives from their children. All 14 million follow the formulas in the source; an object
  that has the shape and not the value is listed as an exception.

Every symbol is one of 16, coded by rANS under the mean of two adaptive tables, a specific
context's and a general one's. SIMD makes that one step per symbol.

## Parts

Part 000, the head: the region's header and tail, the kinds, and for every segment where it
starts, its checksum, how many objects of each kind come before it, and the walk's stack
at that point. Then a part per segment, about 40 MB of the region. A segment's tables start
empty, so segments decode in any order, each on its own thread. What they leave open, a
pointer into an earlier segment and the computed fields, `finish` fills in, in order, and
compares the checksum.

A segment is decoded while its part arrives: what every step needs, the exceptions and the
raw bits, comes first, and the coder's words follow in the order they are read. The decoder
waits on a count of the bytes that are there (`await_part`), which whoever downloads keeps.

The strings are not in the parts. All their bytes, in the region's order, are one text, 19 MB
for the Linear Algebra Game, which brotli packs to 4; `finish` puts them in and counts their
characters.

## Limits

It takes what Lean 4.36 writes for this site: rc 0 everywhere, no null fields, no compact
region dependencies, up to 510 kinds, under 4 GB with the decoder's own memory. `prepare`
refuses anything else and the site then serves the `.snapz` alone. A Lean that changes a
hash formula still round-trips (every value becomes an exception), only larger.
