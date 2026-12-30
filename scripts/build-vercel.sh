#!/bin/bash
# The build of the Vercel test site (vercel.json's buildCommand): the Linear Algebra
# Game alone, every file a static one, no Worker and no R2 (wasm/DEPLOY.md, "A test
# site on Vercel"). Needs an installed tree (npm ci), about 4 GB of memory and 3 GB
# of disk. What git does not hold comes from the live site, verified; the trimmed
# snapshot and the compressed copies are made here from it and proven
# (trim-snapshots.mjs, compress-artifacts.mjs).
#
# The headers and cache rules infra/worker.js sets are vercel.json's here
# (infra/vercel.test.mjs compares the two).
set -euo pipefail
cd "$(dirname "$0")/.."
GAME=lag
node scripts/fetch-artifacts.mjs --only "$GAME"
node scripts/trim-snapshots.mjs --only "$GAME"
node scripts/compress-artifacts.mjs --only runtime "$GAME"
npm run build:client

# A tree of its own: client/dist stays what the local server expects.
OUT=wasm/out/vercel
rm -rf "$OUT"; mkdir -p wasm/out
cp -al client/dist "$OUT"
# The URL a boot reads answers with the compressed runtime, as the Worker has it; the plain
# parts, which only that manifest's plain twin names, are not shipped.
rm "$OUT/runtime/runtime-manifest.json"
cp client/public/runtime/runtime-manifest.gzip.json "$OUT/runtime/runtime-manifest.json"
find "$OUT/runtime/chunks" -type f ! -name '*.gz.part-*' ! -name '*.br.part-*' -delete
rm -f "$OUT/_headers" "$OUT/tsconfig.tsbuildinfo"
# Every file a first visit asks for is here, with the size its manifest names.
node --input-type=module - "$OUT" "$GAME" <<'JS'
import fs from "node:fs";
import { graphFilesOf, isBrotli, runtimePartsOf } from "./infra/site-objects.mjs";
const [out, game] = process.argv.slice(2);
const json = (rel) => JSON.parse(fs.readFileSync(`${out}/${rel}`, "utf8"));
const entry = json("snapshots/index.json").snapshots.find((s) => s.name === game);
const chunks = runtimePartsOf(json("runtime/runtime-manifest.json")), parts = graphFilesOf(entry);
if (!chunks.some((c) => isBrotli(c.url))) throw new Error("the runtime has no brotli parts");
if (!parts.length) throw new Error(`${game} has no graph parts`);
for (const { url, bytes } of [...chunks, ...parts, { url: entry.url, bytes: entry.transfer }]) {
  const size = fs.statSync(out + url, { throwIfNoEntry: false })?.size;
  if (size !== bytes) throw new Error(`${url}: ${size} bytes, ${bytes} expected`);
}
// What a visit reads: of each file that is here twice, the brotli one.
const read = (list) => list.filter((f) => isBrotli(f.url) || !/\.gz\./.test(f.url));
const MB = (list) => (list.reduce((n, p) => n + p.bytes, 0) / 1e6).toFixed(1);
console.log(`build-vercel: runtime ${MB(read(chunks))} MB, ${game} ${MB(read(parts))} MB in ${read(parts).length} files`);
JS
echo "build-vercel: $(find "$OUT" -type f | wc -l | tr -d ' ') files, $(du -sh "$OUT" | cut -f1) in $OUT"
