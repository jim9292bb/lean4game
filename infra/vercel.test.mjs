/* vercel.json, the headers of the Vercel test site: `node --test infra/vercel.test.mjs`.
 * That site has no Worker, so what infra/worker.js answers is written out there a
 * second time; this keeps the copy equal. A source is read here as an anchored regular
 * expression, which the few sources of that file are. */
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { isBrotli } from "./site-objects.mjs";
import { CONTENT_SECURITY_POLICY, isImmutable } from "./worker.js";

const config = JSON.parse(readFileSync(new URL("../vercel.json", import.meta.url), "utf8"));
/** The headers of a path: every rule that matches, a later one over an earlier one. */
const headersOf = (path) => Object.fromEntries(config.headers
  .filter((rule) => new RegExp(`^${rule.source}$`).test(path))
  .flatMap((rule) => rule.headers.map((h) => [h.key.toLowerCase(), h.value])));

const LAG = JSON.parse(readFileSync(new URL("../client/public/snapshots/index.json", import.meta.url), "utf8")).snapshots.find((s) => s.name === "lag").url;
const IMMUTABLE = "public, max-age=31536000, immutable", REVALIDATE = "public, max-age=0, must-revalidate";
const PATHS = [
  "/", "/index.html", "/sw.js", "/api/games", "/region-codec.wasm", "/snapshot-parts.worker.js", "/workers/lean.worker.js",
  "/assets/index-D0iGDiga.js", "/assets/codicon.ttf", "/assets/extensionHost.worker-XjPZH_rn.js",
  "/data/g/ZRTMRH/LinearAlgebraGame/game.json",
  "/runtime/runtime-manifest.json", "/runtime/chunks/lean.wasm.0c8b8b141637125c3184.gz.part-003", "/runtime/chunks/lean.wasm.0123456789abcdef0123.br.part-003",
  "/profiles/index.json", "/snapshots/index.json",
  LAG, ...["000", "text.br", "text.gz"].map((part) => LAG.replace(/snapz$/, `g3-${part}.snapz`)),
];

test("every path is cross-origin isolated, under the Worker's policy", () => {
  for (const path of PATHS) {
    const h = headersOf(path);
    assert.equal(h["cross-origin-opener-policy"], "same-origin", path);
    assert.equal(h["cross-origin-embedder-policy"], "require-corp", path);
    assert.equal(h["cross-origin-resource-policy"], "same-origin", path);
    assert.equal(h["content-security-policy"], CONTENT_SECURITY_POLICY, path);
  }
});

test("what is cached for good is what the Worker caches for good", () => {
  for (const path of PATHS) assert.equal(headersOf(path)["cache-control"], isImmutable(path) ? IMMUTABLE : REVALIDATE, path);
});

test("a snapshot this site does not hold keeps no rule that would cache its 404", () => {
  assert.equal(headersOf("/snapshots/nng4.0123456789abcdef.snapz")["cache-control"], REVALIDATE);
});

/* Vercel adds brotli to an application/octet-stream response (seen 2026-12-29, though its
 * list of compressed types does not name it; no-transform does not stop it), and the qed64
 * workers refuse a runtime part that comes with a Content-Encoding: Lean does not start.
 * application/gzip it leaves alone. The graph parts are not gzip; nothing reads their type,
 * and unencoded they arrive about a third faster. */
test("the parts go out under a type Vercel does not compress", () => {
  const parts = PATHS.filter((p) => /\.snapz$|\.part-/.test(p));
  assert.equal(parts.length, 6);
  for (const path of parts) assert.equal(headersOf(path)["content-type"], "application/gzip", path);
});

test("the brotli files, and no others, say that they are", () => {
  assert.equal(PATHS.filter(isBrotli).length, 2);
  for (const path of PATHS) assert.equal(headersOf(path)["content-encoding"], isBrotli(path) ? "br" : undefined, path);
});
