/* scripts/compress-artifacts.mjs, the site's compressed copies:
 * `node --test scripts/compress-artifacts.test.mjs`.
 *
 * The script runs for real on a small tree under the OS temp dir (--pub): a
 * runtime of two files, one over its slice, and three snapshots, one of them no region
 * the codec takes.
 */
import test, { after, before } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import zlib from "node:zlib";
import { DECODED_SLICE, graphFilesOf, graphPart, graphText, gzipManifestFault, runtimePartsOf } from "../infra/site-objects.mjs";
import { decodeRegion } from "./region-codec.mjs";
import { sampleRegion } from "./sample-region.mjs";

const SCRIPT = fileURLToPath(new URL("./compress-artifacts.mjs", import.meta.url));
const sha256 = (b) => createHash("sha256").update(b).digest("hex");
/** Compressible bytes that differ along the file. */
const filler = (n, seed) => { const b = Buffer.alloc(n); for (let i = 0; i < n; i += 4) b.writeUInt32LE(((i >>> 6) * 2654435761 + seed) >>> 0, i); return b; };

const WASM = filler(DECODED_SLICE + 4096, 1), JS = Buffer.from("var Module = {};\n".repeat(500));
const REGIONS = { lag: sampleRegion(), nng4: sampleRegion({ size: 900, seed: 5 }), odd: Buffer.concat([Buffer.from("olean"), filler(90_000, 7)]) };
let pub;
const at = (rel) => path.join(pub, rel);
const json = (rel) => JSON.parse(fs.readFileSync(at(rel), "utf8"));
const listing = () => Object.fromEntries(fs.readdirSync(pub, { recursive: true }).sort().filter((f) => fs.statSync(at(f)).isFile()).map((f) => [f, `${sha256(fs.readFileSync(at(f)))} ${fs.statSync(at(f)).mtimeMs}`]));
const run = (...args) => spawnSync(process.execPath, [SCRIPT, "--pub", pub, ...args], { encoding: "utf8" });

before(() => {
  pub = fs.mkdtempSync(path.join(os.tmpdir(), "l4g-compress-"));
  for (const d of ["runtime/chunks", "snapshots"]) fs.mkdirSync(at(d), { recursive: true });
  const file = (name, bytes) => {
    const chunks = [];
    for (let o = 0, i = 0; o < bytes.length; o += DECODED_SLICE, i++) {
      const b = bytes.subarray(o, o + DECODED_SLICE), url = `/runtime/chunks/${name}.${sha256(b).slice(0, 20)}.part-00${i}`;
      fs.writeFileSync(at(url), b);
      chunks.push({ url, bytes: b.length, sha256: sha256(b) });
    }
    return { bytes: bytes.length, sha256: sha256(bytes), chunks };
  };
  fs.writeFileSync(at("runtime/runtime-manifest.json"), JSON.stringify({ schema: "org.lean-browser64.runtime/v1", buildId: "wasm64-0123456789abcdef", pointerBits: 64, files: { "lean.js": file("lean.js", JS), "lean.wasm": file("lean.wasm", WASM) } }));
  const snap = (name, bytes) => {
    const gz = zlib.gzipSync(bytes), digest = sha256(gz), url = `/snapshots/${name}.${digest.slice(0, 16)}.snapz`;
    fs.writeFileSync(at(url), gz);
    return { name, url, digest: `sha256:${digest}`, bytes: bytes.length, transfer: gz.length, imports: [], ...(name === "lag" ? { runtime: "wasm64-24f92aa50d027c97" } : {}) };
  };
  const absent = { ...snap("absent", Buffer.from("olean, never fetched")) };
  fs.rmSync(at(absent.url));
  fs.writeFileSync(at("snapshots/index.json"), `${JSON.stringify({ schema: "qed64.snapshot-index/v1", snapshots: [...Object.entries(REGIONS).map(([name, bytes]) => snap(name, bytes)), absent] }, null, 1)}\n`);
});
after(() => fs.rmSync(pub, { recursive: true, force: true }));

test("the runtime and every snapshot present are compressed, each output decodes to its input, and no input changes", async () => {
  const before = listing(), indexBefore = json("snapshots/index.json");
  const r = run();
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stderr, /no \.snapz here for absent/);
  assert.match(r.stdout, /^odd: it is not a compacted region: served as .* of gzip$/m);
  const after = listing();
  for (const f of Object.keys(before)) if (f !== "snapshots/index.json") assert.equal(after[f], before[f], f);
  assert.ok(!Object.keys(after).some((f) => f.endsWith(".partial")));

  const release = json("runtime/runtime-manifest.json"), gzip = json("runtime/runtime-manifest.gzip.json");
  assert.equal(gzipManifestFault(release, gzip), null);
  assert.equal(gzip.pointerBits, 64, "the rest of the release's manifest is kept");
  for (const [name, whole] of [["lean.js", JS], ["lean.wasm", WASM]]) {
    const parts = gzip.files[name].chunks.map((c) => {
      const b = fs.readFileSync(at(c.url));
      assert.equal(b.length, c.bytes);
      assert.equal(sha256(b), c.sha256);
      assert.ok(c.url.includes(`.${c.sha256.slice(0, 20)}.gz.part-`), "named by its bytes as served");
      const plain = zlib.gunzipSync(b), br = fs.readFileSync(at(c.brotli.url));
      assert.equal(br.length, c.brotli.bytes);
      assert.ok(c.brotli.url.includes(`.${sha256(br).slice(0, 20)}.br.part-`), "so is its brotli twin");
      assert.ok(zlib.brotliDecompressSync(br).equals(plain), "which holds the same slice");
      assert.equal(c.brotli.decodedSha256, sha256(plain));
      return plain;
    });
    assert.ok(Buffer.concat(parts).equals(whole), name);
  }
  assert.deepEqual(gzip.files["lean.wasm"].chunks.map((c) => c.decodedBytes), [DECODED_SLICE, 4096]);

  const index = json("snapshots/index.json");
  for (const [i, e] of index.snapshots.entries()) {
    const { graphParts, graphText: sizes, ...rest } = e;
    assert.deepEqual(rest, indexBefore.snapshots[i], "only graphParts and graphText are added");
    if (e.name === "absent" || e.name === "odd") { assert.deepEqual([graphParts, sizes], [undefined, undefined]); continue; }
    const parts = graphFilesOf(e).map(({ url, bytes }) => { const b = fs.readFileSync(at(url)); assert.equal(b.length, bytes); return b; });
    const [text, twin] = [zlib.brotliDecompressSync(parts.at(-2)), zlib.gunzipSync(parts.at(-1))];
    parts.length -= 2;
    assert.ok(text.equals(twin) && text.length === sizes.bytes, `${e.name}'s strings, twice`);
    // lag names a runtime whose load address is known: its parts are the region at that address
    assert.ok(Buffer.from((await decodeRegion({ parts, text })).region).equals(e.name === "lag" ? sampleRegion({ base: 56692736n }) : REGIONS[e.name]), e.name);
  }
  assert.equal(fs.readFileSync(at("snapshots/index.json"), "utf8"), `${JSON.stringify(index, null, 1)}\n`);
});

test("a rerun proves what is there and writes nothing", () => {
  const before = listing();
  const r = run();
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /runtime .*: already compressed/);
  assert.match(r.stdout, /lag: already compressed/);
  assert.deepEqual(listing(), before);
});

test("a copy that changed, went missing or lost its field is made or recorded again; a part of another compression goes", () => {
  const before = listing(), index = json("snapshots/index.json"), gzip = json("runtime/runtime-manifest.gzip.json");
  const contents = (l) => Object.fromEntries(Object.entries(l).map(([f, v]) => [f, v.split(" ")[0]]));
  const [lag, nng4] = index.snapshots, part = at(graphPart(lag.url, 1)), bytes = fs.readFileSync(part);
  bytes[bytes.length >> 1] ^= 1; // the same size, one bit off
  fs.writeFileSync(part, bytes);
  delete nng4.graphParts; // as a restaged entry
  delete nng4.graphText;
  fs.writeFileSync(at(graphPart(nng4.url, 2)), "of another slicing");
  fs.writeFileSync(at("snapshots/index.json"), `${JSON.stringify(index, null, 1)}\n`);
  fs.rmSync(at(gzip.files["lean.wasm"].chunks[1].url));
  fs.rmSync(at(gzip.files["lean.js"].chunks[0].brotli.url));
  fs.writeFileSync(at(lag.url.replace(/snapz$/, "g2-000.snapz")), "of another format");
  fs.writeFileSync(at("runtime/chunks/lean.wasm.ffffffffffffffffffff.gz.part-000"), "older");
  const r = run();
  assert.equal(r.status, 0, r.stderr);
  for (const name of ["lag", "nng4"]) assert.match(r.stdout, new RegExp(`^${name}: .* -> .*, 2 parts`, "m"));
  assert.deepEqual(contents(listing()), contents(before));
  // The strings alone: changed, then gone.
  const text = at(graphText(lag.url, "br"));
  fs.writeFileSync(text, zlib.brotliCompressSync("other strings"));
  fs.rmSync(at(graphText(nng4.url, "gz")));
  const again = run();
  assert.equal(again.status, 0, again.stderr);
  assert.deepEqual(contents(listing()), contents(before));
});

test("an input that is not what the tracked files name fails, exit 1, and leaves no copy of it", () => {
  const { snapshots: [lag] } = json("snapshots/index.json"), good = fs.readFileSync(at(lag.url));
  for (const { url } of graphFilesOf(lag)) fs.rmSync(at(url));
  fs.writeFileSync(at(lag.url), zlib.gzipSync(REGIONS.lag, { level: 1 }));
  const chunk = json("runtime/runtime-manifest.json").files["lean.js"].chunks[0].url;
  fs.rmSync(at("runtime/runtime-manifest.gzip.json"));
  fs.writeFileSync(at(chunk), Buffer.concat([JS.subarray(1), Buffer.from("x")]));
  const r = run();
  assert.equal(r.status, 1);
  assert.match(r.stderr, /^runtime: \/runtime\/chunks\/lean\.js\..* is not the \d+ bytes its manifest names$/m);
  assert.match(r.stderr, /^lag: .*\.snapz is not the \.snapz the index names/m);
  assert.match(r.stderr, /FAILED: runtime, lag/);
  assert.ok(!fs.existsSync(at("runtime/runtime-manifest.gzip.json")));
  assert.ok(!fs.readdirSync(at("snapshots")).some((f) => f.startsWith("lag.") && /\.g\d+-/.test(f)));
  fs.writeFileSync(at(chunk), JS);
  fs.writeFileSync(at(lag.url), good);
});

test("--only: one snapshot, or the runtime; an unknown name exits 2; a named one that is absent exits 1", () => {
  let r = run("--only", "lag");
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /^lag: /);
  assert.doesNotMatch(r.stdout, /runtime|nng4/);
  r = run("--only", "runtime");
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /^runtime [^\n]*\n$/);
  assert.equal(run("--only", "nope").status, 2);
  assert.equal(run("--nope").status, 2);
  r = run("--only", "absent");
  assert.equal(r.status, 1);
  assert.match(r.stderr, /FAILED: absent/);
});
