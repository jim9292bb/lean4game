// Every file the manifests and indexes name must exist locally and be paired
// to the same runtime build — a partial or mixed tree would strand the site.
// Used by scripts/upload-artifacts.sh; run alone to check a staged tree:
//   node scripts/preflight-artifacts.mjs [client/public]
import { existsSync, readFileSync, statSync } from "node:fs";
import { RUNTIME_GZIP_MANIFEST, gzipManifestFault, graphPartsOf } from "../infra/site-objects.mjs";
const pub = process.argv[2] ?? "client/public";
const read = (p) => JSON.parse(readFileSync(pub + p, "utf8"));
let bad = false, files = 0;
const need = (url) => { files++; if (!existsSync(pub + url)) { console.error("MISSING: " + pub + url); bad = true; } };
// A compressed part the tracked files name (scripts/compress-artifacts.mjs proved its bytes): here, at its size.
let copies = 0;
const needCopy = (url, bytes) => {
  copies++;
  const size = statSync(pub + url, { throwIfNoEntry: false })?.size;
  if (size === bytes) { files++; return; }
  console.error(`${size === undefined ? "MISSING" : `${size} bytes, not ${bytes}`}: ${pub}${url} — run scripts/compress-artifacts.mjs`);
  bad = true;
};
const rt = read("/runtime/runtime-manifest.json");
let chunks = 0;
for (const f of Object.values(rt.files ?? {})) for (const c of f.chunks ?? []) { chunks++; need(c.url); }
if (chunks === 0) { console.error("runtime manifest lists no chunks — refusing"); bad = true; }
if (existsSync(pub + RUNTIME_GZIP_MANIFEST)) {
  const gz = read(RUNTIME_GZIP_MANIFEST);
  const fault = gzipManifestFault(rt, gz);
  if (fault) { console.error(`${pub}${RUNTIME_GZIP_MANIFEST}: ${fault} — run scripts/compress-artifacts.mjs`); bad = true; }
  else for (const f of Object.values(gz.files)) for (const c of f.chunks) needCopy(c.url, c.bytes);
}
const pi = read("/profiles/index.json");
if (pi.runtime?.buildId && pi.runtime.buildId !== rt.buildId) { console.error(`profile index runtime ${pi.runtime.buildId} != manifest ${rt.buildId}`); bad = true; }
let parts = 0;
for (const p of pi.profiles ?? []) {
  need(p.manifest);
  if (!existsSync(pub + p.manifest)) continue;
  for (const part of read(p.manifest).content?.pack?.transport?.parts ?? []) { parts++; need(part.url); }
}
const sn = read("/snapshots/index.json");
for (const s of sn.snapshots ?? []) {
  need(s.url);
  if (s.baked && !existsSync(pub + s.url)) console.error(`  (trimmed from ${s.baked.url}: scripts/trim-snapshots.mjs makes it)`);
  try { for (const part of graphPartsOf(s)) needCopy(part.url, part.bytes); }
  catch (e) { console.error(`snapshot ${s.url}: its ${e.message} — run scripts/compress-artifacts.mjs`); bad = true; }
  if (s.runtime && s.runtime !== rt.buildId) { console.error(`snapshot ${s.url} paired to ${s.runtime}, manifest is ${rt.buildId}`); bad = true; }
}
if (bad) process.exit(3);
console.log(`preflight ok: runtime ${rt.buildId}: ${chunks} chunks, ${parts} profile parts, ${(sn.snapshots ?? []).length} snapshots${copies ? `, ${copies} compressed parts` : ""} (${files} files)`);
const plain = (sn.snapshots ?? []).filter((s) => s.graphParts === undefined).map((s) => s.name);
if (plain.length) console.log(`preflight note: no graph copy of ${plain.join(", ")}: served as gzip (scripts/compress-artifacts.mjs makes one)`);
