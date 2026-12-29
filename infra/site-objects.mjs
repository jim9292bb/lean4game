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
 * whole file verified again against the release's digest.
 *
 * The snapshots. Beside a <name>.snapz (gzip, what the index names and the
 * digest covers) the site may hold the same region as zstd, a fifth smaller, in
 * parts: <name>.<digest>.zst-NNN.snapz, each a zstd frame of its own that decodes
 * to SNAPSHOT_SLICE bytes of the region. The index entry's `zstdParts` lists their
 * sizes. A page has no zstd decoder of its own, so the Worker declares a part
 * Content-Encoding: zstd and the browser decodes it. In parts, because a browser
 * does not resume a cut download that has a Content-Encoding (Chromium 159 asks for
 * all of it again), and does resume the .snapz, which has none: a cut then costs a
 * part, not the region (client/public/snapshot-parts.worker.js).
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

const GZIP_PART = /^\/runtime\/chunks\/([A-Za-z0-9][A-Za-z0-9._-]*\.gz\.part-\d{3})$/;

/** Where the object of a gzip runtime part lives, as a site path, or null for any
 * other path. Under /snapshots/, the one directory the release record leaves to
 * the site (hosting.siteOwned): /runtime/* is mapped into the release. So every
 * deployed Worker, also one from before this file, answers for the object, and
 * deploy-guard can ask the live origin about it before the deploy that needs it. */
export function runtimePartObject(pathname) {
  const name = GZIP_PART.exec(pathname)?.[1];
  return name === undefined ? null : `/snapshots/runtime/${name}`;
}

/** Every zstd part but a region's last decodes to exactly this: large enough to
 * compress as well as the whole region does (the window is 8 MB), small enough that
 * a cut costs little (some 15 MB of a Mathlib game's parts). The names do not say
 * it, so changing it needs new names: an immutable part cached under the old one
 * holds another slice. */
export const SNAPSHOT_SLICE = 64 * 1024 * 1024;

/* The names end in .snapz because that is what a service worker leaves to the
 * network, also the ones already installed; any other name under /snapshots/ it
 * would keep a second copy of. */
const ZSTD_PART = /^\/snapshots\/.+\.zst-\d{3}\.snapz$/;

/** Whether a path names a part of a snapshot's zstd copy. */
export const isSnapshotPart = (pathname) => ZSTD_PART.test(pathname);

/** Part `i` of the zstd copy of the snapshot at a .snapz URL. */
export const snapshotPart = (snapzUrl, i) => snapzUrl.replace(/\.snapz$/, `.zst-${String(i).padStart(3, "0")}.snapz`);

/** The parts of an index entry's zstd copy, `{ url, bytes }` in order; none when it
 * names none. Throws on a `zstdParts` that cannot be this entry's. */
export function snapshotParts(entry) {
  const sizes = entry.zstdParts;
  if (sizes === undefined) return [];
  const count = Math.ceil(entry.bytes / SNAPSHOT_SLICE);
  if (!Array.isArray(sizes) || sizes.length !== count || !sizes.every(positive)) throw new Error(`zstdParts is ${JSON.stringify(sizes)}, not the sizes of the ${count} parts of a region of ${entry.bytes} bytes`);
  return sizes.map((bytes, i) => ({ url: snapshotPart(entry.url, i), bytes }));
}

/** Whether the client that sent this request decodes zstd. Cloudflare rewrites
 * Accept-Encoding to "br, gzip" before a Worker runs and keeps the client's own
 * value in request.cf.clientAcceptEncoding. */
export function acceptsZstd(request) {
  const sent = request.cf?.clientAcceptEncoding || request.headers.get("accept-encoding") || "";
  return sent.split(",").some((item) => {
    const [coding, ...params] = item.split(";").map((s) => s.trim().toLowerCase());
    return coding === "zstd" && !params.some((p) => /^q\s*=\s*0(?:\.0*)?$/.test(p));
  });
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
      if (runtimePartObject(c?.url ?? "") === null) return `part ${i} of its ${name} names ${JSON.stringify(c?.url)}, not a .gz.part-NNN under /runtime/chunks/`;
      if (!positive(c.bytes) || !/^[0-9a-f]{64}$/.test(c.sha256)) return `part ${i} of its ${name} has no size and sha256`;
      const last = i === f.chunks.length - 1;
      if (!positive(c.decodedBytes) || (last ? c.decodedBytes > DECODED_SLICE : c.decodedBytes !== DECODED_SLICE)) return `part ${i} of its ${name} decodes to ${c.decodedBytes} bytes (${DECODED_SLICE} each, the last at most that)`;
      decoded += c.decodedBytes;
    }
    if (decoded !== f.bytes) return `the parts of its ${name} decode to ${decoded} bytes, the file is ${f.bytes}`;
  }
  return null;
}
