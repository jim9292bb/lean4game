#!/usr/bin/env node
// The site's compressed copies of what a first visit downloads (infra/site-objects.mjs
// says what they are and who gets them), made from the files already under
// client/public (scripts/fetch-artifacts.mjs, or the from-source bundle lane):
//
//   runtime/chunks/<file>.<20 hex of its sha256>.gz.part-NNN and the tracked
//   runtime/runtime-manifest.gzip.json, from the release's plain parts;
//   snapshots/<name>.<digest>.g2-NNN.snapz for every .snapz present, and that
//   entry's `graphParts` (their sizes) in the tracked snapshots/index.json. A region
//   the codec (wasm/region-codec) does not take has none: the site serves its .snapz.
//
// The release's manifest, its parts and the .snapz files are only read: nothing a
// deployed shell or a returning player holds changes its name or its digest.
//
// Nothing takes its name before it is proven: every input is checked against its
// tracked digest, and every output is decoded again and compared with what it was made
// from. A part that is already there is checked the same way, and made again only when
// it does not match.
//
// Half a minute for the largest snapshot (1.2 GB raw), in about 4 GB of memory.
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
import { DECODED_SLICE, RUNTIME_GZIP_MANIFEST, RUNTIME_MANIFEST, RUNTIME_V1, RUNTIME_V2, graphPart, graphPartsOf, gzipManifestFault } from "../infra/site-objects.mjs";
import { RegionRefused, decodeRegion, encodeRegion } from "./region-codec.mjs";

// Every zlib call below works in libuv's pool, which holds four threads unless it
// is told before its first use.
const CORES = availableParallelism();
process.env.UV_THREADPOOL_SIZE ??= String(Math.max(4, CORES));

const die = (message, code) => { console.error(`compress-artifacts: ${message}`); process.exit(code); };
const gzip = promisify(zlib.gzip), gunzip = promisify(zlib.gunzip);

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

/** The region bytes per segment, about. Smaller ones reach a browser's decoders sooner and
 * cost less to fetch again, larger ones repeat less of what the coder learns: from 12 to
 * 32 segments of the largest region the size moves by half a percent. */
const SEGMENT = 40e6;

/** Where Lean's allocator puts a region in the browser, by the runtime's build id. The
 * parts hold the region with the pointers it needs at this address: Lean then takes it as
 * it is, where it would else rewrite every one at every boot (74 million for lag, 0.7 s).
 * A region of a runtime not listed here, or one that lands elsewhere after all, is only
 * slower: Lean compares the addresses. wasm/DEPLOY.md, "The address", says how to find it. */
const LOADED_AT = { "wasm64-24f92aa50d027c97": 56692736n };

/** A .snapz's region, handed to `each(chunk, offset)`; throws at its end unless the .snapz
 * is the one the index names. */
async function eachChunk(e, each) {
  const hash = createHash("sha256");
  let served = 0, total = 0;
  async function* counted(source) { for await (const chunk of source) { hash.update(chunk); served += chunk.length; yield chunk; } }
  async function* read(source) {
    for await (const chunk of source) {
      if (total + chunk.length > e.bytes) throw new Error(`${e.url} does not hold the ${e.bytes} bytes the index says`);
      each(chunk, total);
      total += chunk.length;
    }
  }
  await pipeline(fs.createReadStream(at(e.url), { highWaterMark: 1 << 20 }), counted, zlib.createGunzip({ chunkSize: 1 << 20 }), read);
  if (total !== e.bytes) throw new Error(`${e.url} does not hold the ${e.bytes} bytes the index says`);
  const digest = `sha256:${hash.digest("hex")}`;
  if (served !== e.transfer || digest !== e.digest) throw new Error(`${e.url} is not the .snapz the index names (${served} bytes, ${digest})`);
}

/** The base a region was baked with: in its header, so in the first chunk. */
const baseOf = (region) => region.readBigUInt64LE(0x50);

/** Throws unless the parts decode to the region of the .snapz, at the address for it. */
async function prove(e, parts) {
  const { region, moveTo } = await decodeRegion(parts, { threads: CORES }), bytes = Buffer.from(region.buffer, region.byteOffset, region.length), base = LOADED_AT[e.runtime];
  if (bytes.length !== e.bytes) throw new Error(`its graph parts decode to ${bytes.length} bytes`);
  if (base !== undefined && baseOf(bytes) !== base) throw new Error(`its graph parts are for address ${baseOf(bytes)}, not ${base}`);
  await eachChunk(e, (chunk, o) => {
    if (o === 0) moveTo(baseOf(chunk));
    if (chunk.compare(bytes, o, o + chunk.length)) throw new Error(`its graph parts decode to other bytes near ${o}`);
  });
}

async function compressSnapshot(e) {
  const started = Date.now();
  const dir = path.dirname(at(e.url)), prefix = `${path.basename(e.url, ".snapz")}.g`;
  const mine = () => fs.readdirSync(dir).filter((f) => f.startsWith(prefix) && /^\d+-\d+\.snapz(\.partial)?$/.test(f.slice(prefix.length)));
  /** Records the parts' sizes, or that there are none, and drops every other part here. */
  const record = (sizes) => {
    // Read again: only this field is this run's to write.
    const now = readJson(INDEX), entry = now.snapshots.find((s) => s.name === e.name && s.digest === e.digest);
    if (!entry) throw new Error(`the index no longer names ${e.url}`);
    if (JSON.stringify(entry.graphParts) !== JSON.stringify(sizes)) {
      if (sizes) entry.graphParts = sizes; else delete entry.graphParts;
      writeWhole(INDEX, `${JSON.stringify(now, null, 1)}\n`);
    }
    const named = new Set((sizes ?? []).map((_, i) => path.basename(graphPart(e.url, i))));
    for (const f of mine()) if (!named.has(f)) fs.rmSync(path.join(dir, f));
  };
  const total = (sizes) => `${MB(sizes.reduce((n, b) => n + b, 0))}, ${sizes.length} parts`;

  // The parts the index names, when they are here and prove right.
  let listed = [];
  try { listed = graphPartsOf(e); } catch { /* made again below */ }
  if (listed.length && listed.every((p) => sizeOf(p.url) === p.bytes)) {
    const stands = await prove(e, listed.map((p) => fs.readFileSync(at(p.url)))).then(() => true, () => false);
    if (stands) { record(e.graphParts); return console.log(`${e.name}: already compressed, ${total(e.graphParts)}`); }
  }
  let parts;
  try {
    parts = await encodeRegion(e.bytes, (region) => eachChunk(e, (chunk, o) => region.set(chunk, o)), { slice: SEGMENT, threads: CORES, base: LOADED_AT[e.runtime] });
  } catch (error) {
    if (!(error instanceof RegionRefused)) throw error;
    record(undefined);
    return console.log(`${e.name}: ${error.message}: served as ${MB(e.transfer)} of gzip`);
  }
  await prove(e, parts);
  parts.forEach((bytes, i) => writeWhole(graphPart(e.url, i), bytes));
  const sizes = parts.map((p) => p.length);
  record(sizes);
  if (!(e.runtime in LOADED_AT)) console.log(`${e.name}: no load address known for runtime ${e.runtime}: Lean will rewrite its pointers at every boot (wasm/DEPLOY.md, "The address")`);
  console.log(`${e.name}: ${MB(e.transfer)} -> ${total(sizes)} in ${Math.round((Date.now() - started) / 1000)} s`);
}

// ----------------------------------------------------------------------- main --

const failed = [];
const attempt = async (name, work) => { try { await work(); } catch (e) { failed.push(name); console.error(`${name}: ${e.message}`); } };
if (!only || only.includes("runtime")) await attempt("runtime", compressRuntime);
const wanted = index.snapshots.filter((e) => (only ? only.includes(e.name) : true));
const present = wanted.filter((e) => sizeOf(e.url) >= 0), absent = wanted.filter((e) => sizeOf(e.url) < 0);
for (const e of present) await attempt(e.name, () => compressSnapshot(e)); // one at a time: it fills the cores, and the memory
// Asked for by name, an absent .snapz is a failure; otherwise the site serves its gzip.
if (absent.length) {
  console.error(`no .snapz here for ${absent.map((e) => e.name).join(", ")} (scripts/fetch-artifacts.mjs fetches them): not compressed`);
  if (only) failed.push(...absent.map((e) => e.name));
}
if (failed.length) die(`FAILED: ${failed.join(", ")}`, 1);
