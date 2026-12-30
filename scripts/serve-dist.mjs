#!/usr/bin/env node
// Transform-free static server for the built game (adapted from qed64's
// scripts/serve-dist.mjs): bytes served verbatim (no Content-Encoding on the
// runtime chunks — the worker SHA-verifies them), COOP/COEP on everything
// (Memory64 + SharedArrayBuffer), SPA fallback to index.html. The site's compressed
// copies (infra/site-objects.mjs) are answered as the live Worker answers them, the
// brotli ones as such; the compressed runtime where client/dist holds it: a clone that
// has only fetched the artifacts plays from the plain one.
import { createServer } from "node:http";
import { readFile, stat } from "node:fs/promises";
import { join, normalize, extname } from "node:path";
import { RUNTIME_GZIP_MANIFEST, RUNTIME_MANIFEST, isBrotli, runtimePartsOf } from "../infra/site-objects.mjs";

const DIST = new URL("../client/dist", import.meta.url).pathname;
const PORT = Number(process.env.PORT) || 3006;
// SEC1: the live edge's policy (infra/worker.js CONTENT_SECURITY_POLICY says
// why), so a local probe sees what production sends — a connect the policy
// refuses fails here too. infra/worker.test.mjs pins this copy to that one.
const CONTENT_SECURITY_POLICY = "connect-src 'self' blob: data:";
const MIME = {
  ".html": "text/html; charset=utf-8", ".js": "text/javascript", ".mjs": "text/javascript",
  ".css": "text/css", ".json": "application/json", ".wasm": "application/wasm",
  ".ttf": "font/ttf", ".svg": "image/svg+xml", ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".gif": "image/gif", ".webp": "image/webp", ".ico": "image/x-icon", ".snapz": "application/octet-stream",
};

const isFile = (url) => stat(join(DIST, url)).then((s) => s.isFile(), () => false);

/** The gzip runtime manifest, when every part it names is here to serve. */
async function gzipManifest() {
  if (!await isFile(RUNTIME_GZIP_MANIFEST)) return null;
  const manifest = JSON.parse(await readFile(join(DIST, RUNTIME_GZIP_MANIFEST), "utf8"));
  return (await Promise.all(runtimePartsOf(manifest).map((part) => isFile(part.url)))).every(Boolean) ? join(DIST, RUNTIME_GZIP_MANIFEST) : null;
}

createServer(async (req, res) => {
  const pathname = decodeURIComponent(new URL(req.url, "http://x").pathname);
  const safe = normalize(pathname).replace(/^(\.\.[/\\])+/, "");
  let file = join(DIST, safe === "/" ? "index.html" : safe), encoding = isBrotli(safe) ? { "Content-Encoding": "br" } : {};
  try {
    if (!(await stat(file)).isFile()) throw new Error("dir");
  } catch {
    file = join(DIST, "index.html"); // SPA fallback
    encoding = {};
  }
  if (safe === RUNTIME_MANIFEST) file = await gzipManifest() ?? file;
  try {
    const body = await readFile(file);
    res.writeHead(200, {
      "Content-Type": MIME[extname(file)] ?? "application/octet-stream",
      "Content-Length": body.byteLength,
      ...encoding,
      "Cross-Origin-Opener-Policy": "same-origin",
      "Cross-Origin-Embedder-Policy": "require-corp",
      "Cross-Origin-Resource-Policy": "cross-origin",
      "Content-Security-Policy": CONTENT_SECURITY_POLICY,
      "Cache-Control": "no-transform",
    });
    res.end(body);
  } catch {
    res.writeHead(404, { "Content-Security-Policy": CONTENT_SECURITY_POLICY }).end("not found");
  }
}).listen(PORT, () => console.log(`game dist on http://localhost:${PORT}`));
