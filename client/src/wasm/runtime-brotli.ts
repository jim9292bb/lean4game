/**
 * The runtime from its brotli parts. The site's manifest lists the slices of lean.js and
 * lean.wasm as gzip members, and beside each the same slice in brotli, over two fifths
 * smaller (infra/site-objects.mjs). A brotli part goes out with `Content-Encoding: br`, so
 * what a fetch of it reads is the slice itself: this describes the runtime by those, to
 * everything in the page that asks for its files. The checker verifies each slice, and the
 * whole file, as it does any runtime's.
 *
 * `gzip` stays with every part, for the checker's worker (scripts/lean-worker-fetch.js):
 * a server that does not say `br` sent something else, and the gzip part is read instead.
 */
import type { RuntimeManifest } from "qed64/embed";

type Chunk = RuntimeManifest["files"]["lean.js"]["chunks"][number];
type SiteChunk = Chunk & { decodedBytes?: number; brotli?: { url: string; bytes: number; decodedSha256: string } };
export type BrotliChunk = Chunk & { gzip: string };

/** The manifest by its brotli parts, or as it is where one has none. */
export function brotliRuntime(manifest: RuntimeManifest): RuntimeManifest {
  const files = Object.entries(manifest.files ?? {}) as [string, { bytes: number; sha256: string; chunks: SiteChunk[] }][];
  if (!files.length || !files.every(([, f]) => f.chunks?.length && f.chunks.every((c) => c.brotli && c.decodedBytes))) return manifest;
  const slice = (c: SiteChunk): BrotliChunk => ({ url: c.brotli!.url, bytes: c.decodedBytes!, sha256: c.brotli!.decodedSha256, gzip: c.url });
  return {
    ...manifest,
    schema: "org.lean-browser64.runtime/v1", // plain slices, as far as a reader can tell
    files: Object.fromEntries(files.map(([name, f]) => [name, { bytes: f.bytes, sha256: f.sha256, chunks: f.chunks.map(slice) }])) as unknown as RuntimeManifest["files"],
  };
}
