#!/usr/bin/env node
// The site's compressed copies of what a first visit downloads (infra/site-objects.mjs
// says what they are and who gets them), made from the files already under
// client/public (scripts/fetch-artifacts.mjs, or the from-source bundle lane):
//
//   runtime/chunks/<file>.<20 hex of its sha256>.gz.part-NNN and the tracked
//   runtime/runtime-manifest.gzip.json, from the release's plain parts;
//   snapshots/<name>.<digest>.zst-NNN.snapz for every .snapz present, and that
//   entry's `zstdParts` (their sizes) in the tracked snapshots/index.json.
//
// The release's manifest, its parts and the .snapz files are only read: nothing a
// deployed shell or a returning player holds changes its name or its digest.
//
// Nothing takes its name before it is proven: every input is checked against its
// tracked digest, and every output is decoded again and compared with what it was made
// from. A part that is already there is checked the same way, and made again only when
// it does not match.
//
// Slow, once per bake: a quarter of an hour of one core for the largest snapshot
// (1.2 GB raw), spread over all of them.
//
// Usage: node scripts/compress-artifacts.mjs [--pub <dir>] [--only runtime|<snapshot name>...]
//   --pub   the tree to work on (default <repo>/client/public)
//   --only  only these: `runtime`, or snapshots by their name in snapshots/index.json
// Exit 0 everything present is compressed and proven, 1 a file failed, 2 a bad
// argument or nothing to work on.
import { createHash } from "node:crypto";
import fs from "node:fs";
import { availableParallelism } from "node:os";
import path from "node:path";
import { pipeline } from "node:stream/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import zlib from "node:zlib";
import { DECODED_SLICE, RUNTIME_GZIP_MANIFEST, RUNTIME_MANIFEST, RUNTIME_V1, RUNTIME_V2, SNAPSHOT_SLICE, gzipManifestFault, snapshotPart } from "../infra/site-objects.mjs";

// Every zlib call below works in libuv's pool, which holds four threads unless it
// is told before its first use.
const CORES = availableParallelism();
process.env.UV_THREADPOOL_SIZE ??= String(Math.max(4, CORES));

const die = (message, code) => { console.error(`compress-artifacts: ${message}`); process.exit(code); };
if (!zlib.zstdCompress) die(`Node ${process.version} has no zstd: use 22.15 or newer`, 2);
const gzip = promisify(zlib.gzip), gunzip = promisify(zlib.gunzip), zstd = promisify(zlib.zstdCompress), unzstd = promisify(zlib.zstdDecompress);

let pub = fileURLToPath(new URL("../client/public", import.meta.url)), only = null;
const args = process.argv.slice(2);
const isValue = (a) => a !== undefined && !a.startsWith("--");
for (let i = 0; i < args.length; i++) {
  if (args[i] === "--pub" && isValue(args[i + 1])) pub = path.resolve(args[++i]);
  else if (args[i] === "--only" && isValue(args[i + 1])) { only ??= []; while (isValue(args[i + 1])) only.push(args[++i]); }
  else die("usage: node scripts/compress-artifacts.mjs [--pub <dir>] [--only runtime|<snapshot name>...]", 2);
}

const at = (url) => path.join(pub, url);
const readJson = (url) => JSON.parse(fs.readFileSync(at(url), "utf8"));
const sizeOf = (url) => fs.statSync(at(url), { throwIfNoEntry: false })?.size ?? -1;
const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");
const MB = (n) => `${(n / 1e6).toFixed(1)} MB`;
/** Written whole or not at all: a reader never sees half a file under its name. */
const writeWhole = (url, data) => { fs.writeFileSync(`${at(url)}.partial`, data); fs.renameSync(`${at(url)}.partial`, at(url)); };

const INDEX = "/snapshots/index.json";
const index = readJson(INDEX);
const names = index.snapshots.map((s) => s.name);
const unknown = (only ?? []).filter((n) => n !== "runtime" && !names.includes(n));
if (unknown.length) die(`--only: no snapshot named ${unknown.join(", ")}; the index has ${names.join(", ")} (and \`runtime\`)`, 2);

// ---------------------------------------------------------------- the runtime --

/** The bytes of a manifest's file, from its parts on disk; throws when a part or
 * the whole is not what the manifest says. */
async function assemble(manifest, name, decode) {
  const f = manifest.files[name];
  const parts = await Promise.all(f.chunks.map(async (c) => {
    const bytes = fs.readFileSync(at(c.url));
    if (bytes.length !== c.bytes || sha256(bytes) !== c.sha256) throw new Error(`${c.url} is not the ${c.bytes} bytes its manifest names`);
    return decode ? decode(bytes) : bytes;
  }));
  const whole = Buffer.concat(parts);
  if (whole.length !== f.bytes || sha256(whole) !== f.sha256) throw new Error(`the parts of ${name} do not make the file its manifest names`);
  return whole;
}

/** Whether the tracked gzip manifest describes this runtime and its parts on disk prove it. */
async function gzipRuntimeStands(release) {
  if (sizeOf(RUNTIME_GZIP_MANIFEST) < 0) return false;
  try {
    const manifest = readJson(RUNTIME_GZIP_MANIFEST);
    if (gzipManifestFault(release, manifest)) return false;
    for (const name of Object.keys(manifest.files)) await assemble(manifest, name, gunzip);
    return true;
  } catch {
    return false; // a part missing or changed: made again below
  }
}

async function compressRuntime() {
  const release = readJson(RUNTIME_MANIFEST);
  if ((release.schema ?? RUNTIME_V1) !== RUNTIME_V1) throw new Error(`the release's runtime manifest is ${release.schema}: this script compresses ${RUNTIME_V1} (plain parts)`);
  const sum = (m) => Object.values(m.files).flatMap((f) => f.chunks).reduce((n, c) => n + c.bytes, 0);
  if (await gzipRuntimeStands(release)) return console.log(`runtime ${release.buildId}: already compressed, ${MB(sum(readJson(RUNTIME_GZIP_MANIFEST)))}`);
  const files = {};
  for (const name of Object.keys(release.files)) {
    const whole = await assemble(release, name);
    const slices = [];
    for (let o = 0; o < whole.length; o += DECODED_SLICE) slices.push(whole.subarray(o, o + DECODED_SLICE));
    const chunks = await Promise.all(slices.map(async (slice, i) => {
      const bytes = await gzip(slice, { level: 9 });
      if (!slice.equals(await gunzip(bytes))) throw new Error(`part ${i} of ${name} does not decode to its slice`);
      const digest = sha256(bytes);
      const url = `/runtime/chunks/${name}.${digest.slice(0, 20)}.gz.part-${String(i).padStart(3, "0")}`;
      writeWhole(url, bytes);
      return { url, bytes: bytes.length, sha256: digest, decodedBytes: slice.length };
    }));
    files[name] = { encoding: "gzip", bytes: whole.length, sha256: release.files[name].sha256, chunks };
  }
  const manifest = { ...release, schema: RUNTIME_V2, files };
  const fault = gzipManifestFault(release, manifest);
  if (fault) throw new Error(`the manifest it made is wrong: ${fault}`);
  writeWhole(RUNTIME_GZIP_MANIFEST, `${JSON.stringify(manifest, null, 2)}\n`);
  // Local parts of another compression: this manifest names none of them. (R2 keeps its own.)
  const named = new Set(Object.values(files).flatMap((f) => f.chunks).map((c) => path.basename(c.url)));
  for (const f of fs.readdirSync(at("/runtime/chunks"))) if (/\.gz\.part-\d+$/.test(f) && !named.has(f)) fs.rmSync(at(`/runtime/chunks/${f}`));
  console.log(`runtime ${release.buildId}: ${MB(sum(release))} -> ${MB(sum(manifest))}, ${named.size} parts`);
}

// -------------------------------------------------------------- the snapshots --

const Z = zlib.constants;
const PARAMS = {
  [Z.ZSTD_c_compressionLevel]: 19,
  // 8 MB: the largest window a browser must accept for Content-Encoding: zstd (RFC 9659).
  [Z.ZSTD_c_windowLog]: 23,
  // The decoder then checks the content, as gzip's CRC-32 does for the .snapz.
  [Z.ZSTD_c_checksumFlag]: 1,
};

/** The region a .snapz holds, SNAPSHOT_SLICE bytes at a time; throws at its end
 * unless the .snapz is the one the index names. */
async function* slicesOf(e) {
  const hash = createHash("sha256");
  let served = 0, total = 0, filled = 0, slice = Buffer.allocUnsafe(Math.min(SNAPSHOT_SLICE, e.bytes));
  async function* counted(source) { for await (const chunk of source) { hash.update(chunk); served += chunk.length; yield chunk; } }
  const region = zlib.createGunzip({ chunkSize: 1 << 20 });
  const done = pipeline(fs.createReadStream(at(e.url), { highWaterMark: 1 << 20 }), counted, region);
  done.catch(() => {}); // reported by the loop below, which reads the same stream
  for await (let chunk of region) {
    if ((total += chunk.length) > e.bytes) break;
    while (chunk.length) {
      const n = chunk.copy(slice, filled);
      chunk = chunk.subarray(n);
      if ((filled += n) < slice.length) continue;
      yield slice;
      const left = e.bytes - total + chunk.length;
      filled = 0;
      slice = Buffer.allocUnsafe(Math.min(SNAPSHOT_SLICE, left));
      if (!left) break;
    }
  }
  if (total !== e.bytes) throw new Error(`${e.url} does not hold the ${e.bytes} bytes the index says`);
  await done;
  const digest = `sha256:${hash.digest("hex")}`;
  if (served !== e.transfer || digest !== e.digest) throw new Error(`${e.url} is not the .snapz the index names (${served} bytes, ${digest})`);
}

/** Part `i`, proven to decode to `slice`: the one on disk, or a new one under a
 * `.partial` name. Resolves its size and whether it is new. */
async function compressPart(e, i, slice) {
  const url = snapshotPart(e.url, i);
  if (sizeOf(url) >= 0) {
    const old = fs.readFileSync(at(url));
    if (slice.equals(await unzstd(old).catch(() => Buffer.alloc(0)))) return { bytes: old.length, fresh: false };
  }
  const bytes = await zstd(slice, { params: PARAMS });
  if (!slice.equals(await unzstd(bytes))) throw new Error(`${url} does not decode to its slice`);
  await fs.promises.writeFile(`${at(url)}.partial`, bytes);
  return { bytes: bytes.length, fresh: true };
}

async function compressSnapshot(e) {
  const started = Date.now();
  const dir = path.dirname(at(e.url)), prefix = `${path.basename(e.url, ".snapz")}.zst-`;
  const mine = () => fs.readdirSync(dir).filter((f) => f.startsWith(prefix));
  try {
    const parts = [], working = new Set();
    for await (const slice of slicesOf(e)) {
      const i = parts.length;
      const part = compressPart(e, i, slice).then((r) => { parts[i] = r; });
      parts.push(null);
      working.add(part);
      part.then(() => working.delete(part), () => {}); // a failure stays, and stops the race below
      if (working.size >= CORES) await Promise.race(working);
    }
    await Promise.all(working);
    // The .snapz was the index's, to its last byte: the parts may take their names.
    parts.forEach((p, i) => { if (p.fresh) fs.renameSync(`${at(snapshotPart(e.url, i))}.partial`, at(snapshotPart(e.url, i))); });
    const named = new Set(parts.map((_, i) => path.basename(snapshotPart(e.url, i))));
    for (const f of mine()) if (!named.has(f)) fs.rmSync(path.join(dir, f)); // of another slicing
    // Read again: only this field is this run's to write.
    const now = readJson(INDEX), entry = now.snapshots.find((s) => s.name === e.name && s.digest === e.digest);
    if (!entry) throw new Error(`the index no longer names ${e.url}`);
    const sizes = parts.map((p) => p.bytes);
    if (JSON.stringify(entry.zstdParts) !== JSON.stringify(sizes)) {
      entry.zstdParts = sizes;
      writeWhole(INDEX, `${JSON.stringify(now, null, 1)}\n`);
    }
    const total = MB(sizes.reduce((n, b) => n + b, 0)), fresh = parts.filter((p) => p.fresh).length;
    console.log(fresh ? `${e.name}: ${MB(e.transfer)} -> ${total}, ${sizes.length} parts (${fresh} new) in ${Math.round((Date.now() - started) / 1000)} s` : `${e.name}: already compressed, ${total}`);
  } finally {
    for (const f of mine()) if (f.endsWith(".partial")) fs.rmSync(path.join(dir, f));
  }
}

// ----------------------------------------------------------------------- main --

const failed = [];
const attempt = async (name, work) => { try { await work(); } catch (e) { failed.push(name); console.error(`${name}: ${e.message}`); } };
if (!only || only.includes("runtime")) await attempt("runtime", compressRuntime);
const wanted = index.snapshots.filter((e) => (only ? only.includes(e.name) : true));
const present = wanted.filter((e) => sizeOf(e.url) >= 0), absent = wanted.filter((e) => sizeOf(e.url) < 0);
for (const e of present) await attempt(e.name, () => compressSnapshot(e)); // one at a time: its parts fill the cores
// Asked for by name, an absent .snapz is a failure; otherwise the site serves its gzip.
if (absent.length) {
  console.error(`no .snapz here for ${absent.map((e) => e.name).join(", ")} (scripts/fetch-artifacts.mjs fetches them): not compressed`);
  if (only) failed.push(...absent.map((e) => e.name));
}
if (failed.length) die(`FAILED: ${failed.join(", ")}`, 1);
