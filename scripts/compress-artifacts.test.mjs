/* scripts/compress-artifacts.mjs, the site's compressed copies:
 * `node --test scripts/compress-artifacts.test.mjs`.
 *
 * The script runs for real on a small tree under the OS temp dir (--pub): a
 * runtime of two files and two snapshots, one of each over its slice.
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
import { DECODED_SLICE, SNAPSHOT_SLICE, gzipManifestFault, snapshotPart, snapshotParts } from "../infra/site-objects.mjs";

const SCRIPT = fileURLToPath(new URL("./compress-artifacts.mjs", import.meta.url));
const sha256 = (b) => createHash("sha256").update(b).digest("hex");
/** Compressible bytes that differ along the file. */
const filler = (n, seed) => { const b = Buffer.alloc(n); for (let i = 0; i < n; i += 4) b.writeUInt32LE(((i >>> 6) * 2654435761 + seed) >>> 0, i); return b; };

const WASM = filler(DECODED_SLICE + 4096, 1), JS = Buffer.from("var Module = {};\n".repeat(500));
const REGION = Buffer.concat([Buffer.from("olean"), filler(3_000_000, 7), Buffer.alloc(SNAPSHOT_SLICE - 3_000_000), filler(5000, 9)]); // 5005 bytes over a slice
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
    return { name, url, digest: `sha256:${digest}`, bytes: bytes.length, transfer: gz.length, imports: [] };
  };
  const absent = { ...snap("absent", Buffer.from("olean, never fetched")) };
  fs.rmSync(at(absent.url));
  fs.writeFileSync(at("snapshots/index.json"), `${JSON.stringify({ schema: "qed64.snapshot-index/v1", snapshots: [snap("lag", REGION), snap("nng4", REGION.subarray(0, 900_000)), absent] }, null, 1)}\n`);
});
after(() => fs.rmSync(pub, { recursive: true, force: true }));

test("the runtime and every snapshot present are compressed, each output decodes to its input, and no input changes", () => {
  const before = listing(), indexBefore = json("snapshots/index.json");
  const r = run();
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stderr, /no \.snapz here for absent/);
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
      return zlib.gunzipSync(b);
    });
    assert.ok(Buffer.concat(parts).equals(whole), name);
  }
  assert.deepEqual(gzip.files["lean.wasm"].chunks.map((c) => c.decodedBytes), [DECODED_SLICE, 4096]);

  const index = json("snapshots/index.json");
  for (const [i, e] of index.snapshots.entries()) {
    const { zstdParts, ...rest } = e;
    assert.deepEqual(rest, indexBefore.snapshots[i], "only zstdParts is added");
    if (e.name === "absent") { assert.equal(zstdParts, undefined); continue; }
    const parts = snapshotParts(e);
    assert.equal(parts.length, e.name === "lag" ? 2 : 1);
    const slices = parts.map(({ url, bytes }) => {
      const zst = fs.readFileSync(at(url));
      assert.equal(zst.length, bytes);
      // The frame a browser must decode: at most an 8 MB window, with a content checksum (RFC 8878 §3.1.1.1).
      const descriptor = zst[4], single = descriptor & 0x20;
      assert.equal(zst.readUInt32LE(0), 0xfd2fb528);
      assert.ok(descriptor & 0x04, "checksum");
      if (!single) assert.ok(10 + (zst[5] >> 3) <= 23, "window");
      return zlib.zstdDecompressSync(zst);
    });
    assert.ok(slices.slice(0, -1).every((b) => b.length === SNAPSHOT_SLICE));
    assert.ok(Buffer.concat(slices).equals(REGION.subarray(0, e.bytes)), e.name);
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
  const [lag, nng4] = index.snapshots, zst = at(snapshotPart(lag.url, 1)), bytes = fs.readFileSync(zst);
  bytes[bytes.length >> 1] ^= 1; // the same size, one bit off
  fs.writeFileSync(zst, bytes);
  delete nng4.zstdParts; // as a restaged entry
  fs.writeFileSync(at(snapshotPart(nng4.url, 1)), "of another slicing");
  fs.writeFileSync(at("snapshots/index.json"), `${JSON.stringify(index, null, 1)}\n`);
  fs.rmSync(at(gzip.files["lean.wasm"].chunks[1].url));
  fs.writeFileSync(at("runtime/chunks/lean.wasm.ffffffffffffffffffff.gz.part-000"), "older");
  const r = run();
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /^lag: .* -> .*, 2 parts \(1 new\)/m);
  assert.match(r.stdout, /^nng4: already compressed/m);
  assert.deepEqual(contents(listing()), contents(before));
});

test("an input that is not what the tracked files name fails, exit 1, and leaves no copy of it", () => {
  const { snapshots: [lag] } = json("snapshots/index.json"), good = fs.readFileSync(at(lag.url));
  for (const { url } of snapshotParts(lag)) fs.rmSync(at(url));
  fs.writeFileSync(at(lag.url), zlib.gzipSync(REGION, { level: 1 }));
  const chunk = json("runtime/runtime-manifest.json").files["lean.js"].chunks[0].url;
  fs.rmSync(at("runtime/runtime-manifest.gzip.json"));
  fs.writeFileSync(at(chunk), Buffer.concat([JS.subarray(1), Buffer.from("x")]));
  const r = run();
  assert.equal(r.status, 1);
  assert.match(r.stderr, /^runtime: \/runtime\/chunks\/lean\.js\..* is not the \d+ bytes its manifest names$/m);
  assert.match(r.stderr, /^lag: .*\.snapz is not the \.snapz the index names/m);
  assert.match(r.stderr, /FAILED: runtime, lag/);
  assert.ok(!fs.existsSync(at("runtime/runtime-manifest.gzip.json")));
  assert.ok(!fs.readdirSync(at("snapshots")).some((f) => f.startsWith("lag.") && f.includes(".zst-")));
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
