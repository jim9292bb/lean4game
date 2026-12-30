/* The site's compressed copies of what a first visit downloads: their names, and
 * who gets them. One module for the Worker that serves them (infra/worker.js),
 * the script that makes them (scripts/compress-artifacts.mjs) and the checks
 * around a deploy (preflight-artifacts, deploy-guard), so the names cannot drift.
 * No imports: scripts run it without node_modules.
 *
 * The runtime. The toolchain release publishes lean.js and lean.wasm as plain
 * 16 MiB parts (runtime/v1, 109 MB) and its bytes are not ours to change. The
 * site adds a second description of the same two files, the same buildId, cut in
 * the same slices with each slice a gzip member (runtime/v2, 17 MB), which the
 * pinned qed64 workers read: a part is verified as served, inflated, and the
 * whole file verified again against the release's digest. Each part of it also
 * names the same slice in brotli (10 MB), which this site's page asks for
 * (client/src/wasm/runtime-brotli.ts): the browser decodes it, because it goes out
 * with `Content-Encoding: br`. A page from before those reads the gzip parts.
 *
 * The snapshots. Beside a <name>.snapz (gzip, what the index names and the
 * digest covers) the site may hold the same region as the object graph it is, under a
 * quarter of the size, in parts: <name>.<digest>.g3-NNN.snapz, made by
 * wasm/region-codec. Part 000 is what the others share, every other part a segment of
 * the region that decodes by itself; the region's strings are beside them as one text,
 * <name>.<digest>.g3-text.br.snapz, served with `Content-Encoding: br` as the runtime's
 * brotli parts are, and .g3-text.gz.snapz for where that header is lost. The index entry's
 * `graphParts` lists the parts' sizes, its `graphText` the text's.
 * To the Worker and every cache they are files like the .snapz; the page decodes them
 * (client/public/snapshot-parts.worker.js).
 *
 * Both are optional: without them every URL answers as it did before. The .snapz
 * always answers as it did before. */

/** The URL a boot reads its runtime manifest from. */
export const RUNTIME_MANIFEST = "/runtime/runtime-manifest.json";

/** The site's gzip description of the same runtime: tracked beside the release's
 * manifest, shipped in the deploy, answered at RUNTIME_MANIFEST. */
export const RUNTIME_GZIP_MANIFEST = "/runtime/runtime-manifest.gzip.json";

export const RUNTIME_V1 = "org.lean-browser64.runtime/v1";
export const RUNTIME_V2 = "org.lean-browser64.runtime/v2";

/** Every part but a file's last decodes to exactly this (runtime/v2's rule). */
export const DECODED_SLICE = 16 * 1024 * 1024;

const SITE_PART = /^\/runtime\/chunks\/([A-Za-z0-9][A-Za-z0-9._-]*\.(gz|br)\.part-\d{3})$/;

/** Whether a path is a brotli runtime part's: served with `Content-Encoding: br`. */
export const isBrotliPart = (pathname) => SITE_PART.exec(pathname)?.[2] === "br";

/** Where the object of a gzip or brotli runtime part lives, as a site path, or null for
 * any other path. Under /snapshots/, the one directory the release record leaves to
 * the site (hosting.siteOwned): /runtime/* is mapped into the release. So every
 * deployed Worker, also one from before this file, answers for the object, and
 * deploy-guard can ask the live origin about it before the deploy that needs it. */
export function runtimePartObject(pathname) {
  const name = SITE_PART.exec(pathname)?.[1];
  return name === undefined ? null : `/snapshots/runtime/${name}`;
}

/** The files a gzip manifest names, `{ url, bytes }`: its parts, then their brotli twins. */
export function runtimePartsOf(gzip) {
  const chunks = Object.values(gzip.files).flatMap((f) => f.chunks);
  return [...chunks, ...chunks.flatMap((c) => c.brotli ?? [])].map(({ url, bytes }) => ({ url, bytes }));
}

/** The version of the parts' format (FORMAT in wasm/region-codec/region-codec.c). It is in
 * their names: a part is cached for a year under the one it has. */
export const GRAPH_FORMAT = 3;

/** Part `i` of the graph copy of the snapshot at a .snapz URL. The names end in .snapz
 * because that is what a service worker leaves to the network, also the ones already
 * installed; any other name under /snapshots/ it would keep a second copy of. */
export const graphPart = (snapzUrl, i) => snapzUrl.replace(/\.snapz$/, `.g${GRAPH_FORMAT}-${String(i).padStart(3, "0")}.snapz`);

/** The strings of the graph copy, `kind` br or gz. */
export const graphText = (snapzUrl, kind) => snapzUrl.replace(/\.snapz$/, `.g${GRAPH_FORMAT}-text.${kind}.snapz`);

/** Whether a path is one that is served with `Content-Encoding: br`. */
export const isBrotli = (pathname) => isBrotliPart(pathname) || /^\/snapshots\/[^/]+\.g\d+-text\.br\.snapz$/.test(pathname);

/** Every file of an index entry's graph copy, `{ url, bytes }`: its parts, then its text. */
export function graphFilesOf(entry) {
  const parts = graphPartsOf(entry), t = entry.graphText;
  if (!parts.length) return [];
  if (!t || ![t.bytes, t.br, t.gz].every(positive)) throw new Error(`graphText is ${JSON.stringify(t)}, not the sizes of its strings, plain, in brotli and in gzip`);
  return [...parts, ...["br", "gz"].map((kind) => ({ url: graphText(entry.url, kind), bytes: t[kind] }))];
}

/** The parts of an index entry's graph copy, `{ url, bytes }` in order; none when it
 * names none. Throws on a `graphParts` that cannot be one. */
export function graphPartsOf(entry) {
  const sizes = entry.graphParts;
  if (sizes === undefined) return [];
  if (!Array.isArray(sizes) || sizes.length < 2 || sizes.length > 1000 || !sizes.every(positive)) throw new Error(`graphParts is ${JSON.stringify(sizes)}, not the sizes of a head part and its segments`);
  return sizes.map((bytes, i) => ({ url: graphPart(entry.url, i), bytes }));
}

const positive = (n) => Number.isSafeInteger(n) && n > 0;

/** Why `gzip` is not a runtime/v2 description of the runtime `release` describes,
 * or null when it is: the same build and the same decoded files, in gzip parts
 * the site can serve. Reads the two manifests only, never a part. */
export function gzipManifestFault(release, gzip) {
  if (gzip?.schema !== RUNTIME_V2) return `its schema is ${JSON.stringify(gzip?.schema)}, not ${RUNTIME_V2}`;
  if (gzip.buildId !== release.buildId) return `it describes runtime ${gzip.buildId}, the release's manifest ${release.buildId}`;
  const names = Object.keys(release.files ?? {});
  if (!names.length || Object.keys(gzip.files ?? {}).join() !== names.join()) return `its files are ${Object.keys(gzip.files ?? {}).join(", ") || "none"}, the release's ${names.join(", ") || "none"}`;
  for (const name of names) {
    const want = release.files[name], f = gzip.files[name];
    if (f.bytes !== want.bytes || f.sha256 !== want.sha256) return `its ${name} is not the release's (${f.bytes} bytes, sha256 ${f.sha256})`;
    if (f.encoding !== "gzip" || !Array.isArray(f.chunks) || !f.chunks.length) return `its ${name} is not in gzip parts`;
    let decoded = 0;
    for (const [i, c] of f.chunks.entries()) {
      if (runtimePartObject(c?.url ?? "") === null || isBrotliPart(c.url)) return `part ${i} of its ${name} names ${JSON.stringify(c?.url)}, not a .gz.part-NNN under /runtime/chunks/`;
      if (!positive(c.bytes) || !/^[0-9a-f]{64}$/.test(c.sha256)) return `part ${i} of its ${name} has no size and sha256`;
      const last = i === f.chunks.length - 1;
      if (!positive(c.decodedBytes) || (last ? c.decodedBytes > DECODED_SLICE : c.decodedBytes !== DECODED_SLICE)) return `part ${i} of its ${name} decodes to ${c.decodedBytes} bytes (${DECODED_SLICE} each, the last at most that)`;
      if (c.brotli && (!isBrotliPart(c.brotli.url ?? "") || !positive(c.brotli.bytes) || !/^[0-9a-f]{64}$/.test(c.brotli.decodedSha256))) return `part ${i} of its ${name} has a brotli twin that is not one: ${JSON.stringify(c.brotli)}`;
      decoded += c.decodedBytes;
    }
    if (decoded !== f.bytes) return `the parts of its ${name} decode to ${decoded} bytes, the file is ${f.bytes}`;
  }
  return null;
}
