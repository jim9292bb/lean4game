#!/usr/bin/env node
// The site's compressed copies of what a first visit downloads (infra/site-objects.mjs
// says what they are and who gets them), made from the files already under
// client/public (scripts/fetch-artifacts.mjs, or the from-source bundle lane):
//
//   runtime/chunks/<file>.<20 hex of its sha256>.gz.part-NNN, the same slices as
//   .br.part-NNN, and the tracked runtime/runtime-manifest.gzip.json that names both,
//   from the release's plain parts;
//   snapshots/<name>.<digest>.g3-NNN.snapz for every .snapz present, its strings beside
//   them as .g3-text.br.snapz and .g3-text.gz.snapz, and that entry's `graphParts` and
//   `graphText` (their sizes) in the tracked snapshots/index.json. A region the codec
//   (wasm/region-codec) does not take has none: the site serves its .snapz.
//
// The release's manifest, its parts and the .snapz files are only read: nothing a
// deployed shell or a returning player holds changes its name or its digest.
//
// Nothing takes its name before it is proven: every input is checked against its
// tracked digest, and every output is decoded again and compared with what it was made
// from. A part that is already there is checked the same way, and made again only when
// it does not match.
//
// About a minute for the largest snapshot (1.2 GB raw), in about 4 GB of memory, and a
// minute and a half for the runtime, on four cores: brotli at its slowest is most of both.
//
// Usage: node scripts/compress-artifacts.mjs [--pub <dir>] [--only runtime|<snapshot name>...]
//   --pub   the tree to work on (default <repo>/client/public)
//   --only  only these: `runtime`, or snapshots by their name in snapshots/index.json
// Exit 0 everything present is compressed and proven, 1 a file failed, 2 a bad
// argument or nothing to work on.
import fs from "node:fs";
import { availableParallelism } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import zlib from "node:zlib";
import { DECODED_SLICE, RUNTIME_GZIP_MANIFEST, RUNTIME_MANIFEST, RUNTIME_V1, RUNTIME_V2, graphFilesOf, graphPart, graphText, gzipManifestFault, runtimePartsOf } from "../infra/site-objects.mjs";
import { assemble, eachChunk, sha256 } from "./artifact-files.mjs";
import { RegionRefused, decodeRegion, encodeRegion } from "./region-codec.mjs";

// Every zlib call below works in libuv's pool, which holds four threads unless it
// is told before its first use.
const CORES = availableParallelism();
process.env.UV_THREADPOOL_SIZE ??= String(Math.max(4, CORES));

const die = (message, code) => { console.error(`compress-artifacts: ${message}`); process.exit(code); };
const gzip = promisify(zlib.gzip), gunzip = promisify(zlib.gunzip);
const brotli = promisify(zlib.brotliCompress), unbrotli = promisify(zlib.brotliDecompress);
/** The window is the largest a browser takes. */
const brotliOptions = (bytes) => ({ params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 11, [zlib.constants.BROTLI_PARAM_LGWIN]: 24, [zlib.constants.BROTLI_PARAM_SIZE_HINT]: bytes } });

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
const onDisk = (url) => fs.readFileSync(at(url));
const MB = (n) => `${(n / 1e6).toFixed(1)} MB`;
/** Written whole or not at all: a reader never sees half a file under its name. */
const writeWhole = (url, data) => { fs.writeFileSync(`${at(url)}.partial`, data); fs.renameSync(`${at(url)}.partial`, at(url)); };

const INDEX = "/snapshots/index.json";
const index = readJson(INDEX);
const names = index.snapshots.map((s) => s.name);
const unknown = (only ?? []).filter((n) => n !== "runtime" && !names.includes(n));
if (unknown.length) die(`--only: no snapshot named ${unknown.join(", ")}; the index has ${names.join(", ")} (and \`runtime\`)`, 2);

// ---------------------------------------------------------------- the runtime --

/** Whether the tracked gzip manifest describes this runtime and its parts on disk prove it. */
async function gzipRuntimeStands(release) {
  if (sizeOf(RUNTIME_GZIP_MANIFEST) < 0) return false;
  try {
    const manifest = readJson(RUNTIME_GZIP_MANIFEST);
    if (gzipManifestFault(release, manifest)) return false;
    for (const name of Object.keys(manifest.files)) await assemble(manifest, name, onDisk, gunzip);
    // The brotli twins: what each decodes to, as the page's worker checks it.
    return (await Promise.all(Object.values(manifest.files).flatMap((f) => f.chunks).map(async ({ brotli: b }) => b && sizeOf(b.url) === b.bytes && sha256(await unbrotli(onDisk(b.url))) === b.decodedSha256))).every(Boolean);
  } catch {
    return false; // a part missing or changed: made again below
  }
}

async function compressRuntime() {
  const release = readJson(RUNTIME_MANIFEST);
  if ((release.schema ?? RUNTIME_V1) !== RUNTIME_V1) throw new Error(`the release's runtime manifest is ${release.schema}: this script compresses ${RUNTIME_V1} (plain parts)`);
  const sum = (chunks) => MB(chunks.reduce((n, c) => n + c.bytes, 0)), partsOf = (m) => Object.values(m.files).flatMap((f) => f.chunks);
  const sizes = (m) => `${sum(partsOf(m))} of gzip, ${sum(partsOf(m).map((c) => c.brotli))} of brotli`;
  if (await gzipRuntimeStands(release)) return console.log(`runtime ${release.buildId}: already compressed, ${sizes(readJson(RUNTIME_GZIP_MANIFEST))}`);
  const files = {};
  for (const name of Object.keys(release.files)) {
    const whole = await assemble(release, name, onDisk);
    const slices = [];
    for (let o = 0; o < whole.length; o += DECODED_SLICE) slices.push(whole.subarray(o, o + DECODED_SLICE));
    const chunks = await Promise.all(slices.map(async (slice, i) => {
      const part = async (kind, encode, decode) => {
        const bytes = await encode();
        if (!slice.equals(await decode(bytes))) throw new Error(`part ${i} of ${name} does not decode to its slice (${kind})`);
        const digest = sha256(bytes), url = `/runtime/chunks/${name}.${digest.slice(0, 20)}.${kind}.part-${String(i).padStart(3, "0")}`;
        writeWhole(url, bytes);
        return { url, bytes: bytes.length, digest };
      };
      const [gz, br] = await Promise.all([part("gz", () => gzip(slice, { level: 9 }), gunzip), part("br", () => brotli(slice, brotliOptions(slice.length)), unbrotli)]);
      return { url: gz.url, bytes: gz.bytes, sha256: gz.digest, decodedBytes: slice.length, brotli: { url: br.url, bytes: br.bytes, decodedSha256: sha256(slice) } };
    }));
    files[name] = { encoding: "gzip", bytes: whole.length, sha256: release.files[name].sha256, chunks };
  }
  const manifest = { ...release, schema: RUNTIME_V2, files };
  const fault = gzipManifestFault(release, manifest);
  if (fault) throw new Error(`the manifest it made is wrong: ${fault}`);
  writeWhole(RUNTIME_GZIP_MANIFEST, `${JSON.stringify(manifest, null, 2)}\n`);
  // Local parts of another compression: this manifest names none of them. (R2 keeps its own.)
  const named = new Set(runtimePartsOf(manifest).map((c) => path.basename(c.url)));
  for (const f of fs.readdirSync(at("/runtime/chunks"))) if (/\.(gz|br)\.part-\d+$/.test(f) && !named.has(f)) fs.rmSync(at(`/runtime/chunks/${f}`));
  console.log(`runtime ${release.buildId}: ${sum(partsOf(release))} -> ${sizes(manifest)}, ${named.size} parts`);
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

/** The base a region was baked with: in its header, so in the first chunk. */
const baseOf = (region) => region.readBigUInt64LE(0x50);

/** Throws unless the copy decodes to the region of the .snapz, at the address for it. */
async function prove(e, copy) {
  const { region, moveTo } = await decodeRegion(copy, { threads: CORES }), bytes = Buffer.from(region.buffer, region.byteOffset, region.length), base = LOADED_AT[e.runtime];
  if (bytes.length !== e.bytes) throw new Error(`its graph parts decode to ${bytes.length} bytes`);
  if (base !== undefined && baseOf(bytes) !== base) throw new Error(`its graph parts are for address ${baseOf(bytes)}, not ${base}`);
  await eachChunk(at(e.url), e, (chunk, o) => {
    if (o === 0) moveTo(baseOf(chunk));
    if (chunk.compare(bytes, o, o + chunk.length)) throw new Error(`its graph parts decode to other bytes near ${o}`);
  });
}

async function compressSnapshot(e) {
  const started = Date.now();
  const dir = path.dirname(at(e.url)), prefix = `${path.basename(e.url, ".snapz")}.g`;
  const mine = () => fs.readdirSync(dir).filter((f) => f.startsWith(prefix) && /^\d+-(\d+|text\.(br|gz))\.snapz(\.partial)?$/.test(f.slice(prefix.length)));
  /** Records the copy's sizes, or that there is none, and drops every other copy's files here. */
  const record = (sizes, text) => {
    // Read again: only this field is this run's to write.
    const now = readJson(INDEX), entry = now.snapshots.find((s) => s.name === e.name && s.digest === e.digest);
    if (!entry) throw new Error(`the index no longer names ${e.url}`);
    if (JSON.stringify([entry.graphParts, entry.graphText]) !== JSON.stringify([sizes, text])) {
      if (sizes) Object.assign(entry, { graphParts: sizes, graphText: text }); else { delete entry.graphParts; delete entry.graphText; }
      writeWhole(INDEX, `${JSON.stringify(now, null, 1)}\n`);
    }
    const named = new Set((sizes ? graphFilesOf(entry) : []).map((f) => path.basename(f.url)));
    for (const f of mine()) if (!named.has(f)) fs.rmSync(path.join(dir, f));
  };
  const total = (sizes, text) => `${MB(sizes.reduce((n, b) => n + b, text.br))}, ${sizes.length} parts and ${MB(text.br)} of strings`;

  // The parts the index names, when they are here and prove right.
  let listed = [];
  try { listed = graphFilesOf(e); } catch { /* made again below */ }
  if (listed.length && listed.every((p) => sizeOf(p.url) === p.bytes)) {
    const files = listed.map((p) => onDisk(p.url)), [br, gz] = files.splice(-2);
    const stands = await Promise.all([unbrotli(br), gunzip(gz)]).then(([text, again]) => text.equals(again) && prove(e, { parts: files, text })).then((r) => r !== false, () => false);
    if (stands) { record(e.graphParts, e.graphText); return console.log(`${e.name}: already compressed, ${total(e.graphParts, e.graphText)}`); }
  }
  let copy;
  try {
    copy = await encodeRegion(e.bytes, (region) => eachChunk(at(e.url), e, (chunk, o) => region.set(chunk, o)), { slice: SEGMENT, threads: CORES, base: LOADED_AT[e.runtime] });
  } catch (error) {
    if (!(error instanceof RegionRefused)) throw error;
    record(undefined);
    return console.log(`${e.name}: ${error.message}: served as ${MB(e.transfer)} of gzip`);
  }
  const { parts, text } = copy;
  const [, br, gz] = await Promise.all([prove(e, copy), brotli(text, brotliOptions(text.length)), gzip(text, { level: 9 })]);
  if (!text.equals(await unbrotli(br)) || !text.equals(await gunzip(gz))) throw new Error("its strings do not decode to themselves");
  parts.forEach((bytes, i) => writeWhole(graphPart(e.url, i), bytes));
  writeWhole(graphText(e.url, "br"), br);
  writeWhole(graphText(e.url, "gz"), gz);
  const sizes = parts.map((p) => p.length), texts = { bytes: text.length, br: br.length, gz: gz.length };
  record(sizes, texts);
  if (!(e.runtime in LOADED_AT)) console.log(`${e.name}: no load address known for runtime ${e.runtime}: Lean will rewrite its pointers at every boot (wasm/DEPLOY.md, "The address")`);
  console.log(`${e.name}: ${MB(e.transfer)} -> ${total(sizes, texts)} in ${Math.round((Date.now() - started) / 1000)} s`);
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
  console.error(`no .snapz here for ${absent.map((e) => e.name).join(", ")} (scripts/fetch-artifacts.mjs fetches them, scripts/trim-snapshots.mjs makes the trimmed ones): not compressed`);
  if (only) failed.push(...absent.map((e) => e.name));
}
if (failed.length) die(`FAILED: ${failed.join(", ")}`, 1);
