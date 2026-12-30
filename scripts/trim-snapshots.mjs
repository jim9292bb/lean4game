#!/usr/bin/env node
// A baked snapshot without what no level can use (scripts/trim-region.mjs says what that
// is): a smaller .snapz in its place, and its entry in the tracked snapshots/index.json.
// The entry says what it was made from and what it must unpack to:
//
//   "url", "digest", "bytes", "transfer"   the trimmed .snapz
//   "region"                                sha256 of the region it unpacks to
//   "baked": { url, digest, bytes, transfer }   the bake's own .snapz
//
// For a game whose row in wasm/catalog.json has "trim": true. What it reads: the bake's
// .snapz, from <baked>/ (where scripts/fetch-artifacts.mjs puts it) or, fresh from a bake,
// from client/public/snapshots (it moves to <baked>/: the site does not serve it), and
// lean.wasm from the release's plain parts, for the functions it has as machine code.
//
// The same bake, runtime and rules give the same region everywhere; when it is not the
// `region` the entry names, the script stops and changes nothing. After a change that is
// meant to give another one: --renew, then compare the two in the browser and with
// scripts/compare-snapshots.mjs (wasm/DEPLOY.md, "Trimmed snapshots").
// Half a minute for lag on four cores, in about 3.5 GB of memory. Then: scripts/compress-artifacts.mjs.
//
// Usage: node scripts/trim-snapshots.mjs [--pub <dir>] [--baked <dir>] [--renew] [--only <snapshot name>...]
//   --pub    the tree to work on (default <repo>/client/public)
//   --baked  where the bakes' own .snapz are kept (default <repo>/wasm/out/baked)
//   --renew  take the region it makes, also when the entry names another
//   --only   these snapshots, whatever the catalog says
// Exit 0 every one is trimmed, 1 one failed, 2 a bad argument.
import { availableParallelism } from "node:os";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { RUNTIME_MANIFEST } from "../infra/site-objects.mjs";
import { assemble, eachChunk, sha256, writeSnapz } from "./artifact-files.mjs";
import { nativeNames, trimRegion } from "./trim-region.mjs";

process.env.UV_THREADPOOL_SIZE ??= String(Math.max(4, availableParallelism())); // before zlib's first use

const die = (message, code) => { console.error(`trim-snapshots: ${message}`); process.exit(code); };
const root = fileURLToPath(new URL("..", import.meta.url));
let pub = path.join(root, "client/public"), bakedDir = path.join(root, "wasm/out/baked"), only = null, renew = false;
const args = process.argv.slice(2);
const isValue = (a) => a !== undefined && !a.startsWith("--");
for (let i = 0; i < args.length; i++) {
  if (args[i] === "--pub" && isValue(args[i + 1])) pub = path.resolve(args[++i]);
  else if (args[i] === "--baked" && isValue(args[i + 1])) bakedDir = path.resolve(args[++i]);
  else if (args[i] === "--renew") renew = true;
  else if (args[i] === "--only" && isValue(args[i + 1])) { only ??= []; while (isValue(args[i + 1])) only.push(args[++i]); }
  else die("usage: node scripts/trim-snapshots.mjs [--pub <dir>] [--baked <dir>] [--renew] [--only <snapshot name>...]", 2);
}

const at = (url) => path.join(pub, url);
const readJson = (url) => JSON.parse(fs.readFileSync(at(url), "utf8"));
const MB = (n) => `${(n / 1e6).toFixed(1)} MB`;
const INDEX = "/snapshots/index.json";
const names = readJson(INDEX).snapshots.map((s) => s.name);
const unknown = (only ?? []).filter((n) => !names.includes(n));
if (unknown.length) die(`--only: no snapshot named ${unknown.join(", ")}; the index has ${names.join(", ")}`, 2);
const wanted = only ?? JSON.parse(fs.readFileSync(path.join(root, "wasm/catalog.json"), "utf8")).games.filter((g) => g.trim).map((g) => g.snapshot).filter((n) => names.includes(n));

/** Whether the file is the .snapz the entry describes. */
const isThere = async (file, e) => fs.statSync(file, { throwIfNoEntry: false })?.size === e.transfer && eachChunk(file, e, () => {}).then(() => true, () => false);

let native;
/** The functions the runtime in this tree has as machine code. */
async function runtimeNames(runtime) {
  const manifest = readJson(RUNTIME_MANIFEST);
  if (runtime !== undefined && manifest.buildId !== runtime) throw new Error(`it was baked with runtime ${runtime}, the manifest here is ${manifest.buildId}'s`);
  return (native ??= nativeNames(await assemble(manifest, "lean.wasm", (url) => fs.readFileSync(at(url)))));
}

async function trim(name) {
  const started = Date.now(), e = readJson(INDEX).snapshots.find((s) => s.name === name);
  if (e.baked && !renew && (await isThere(at(e.url), e))) return console.log(`${name}: already trimmed, ${MB(e.bytes)} of ${MB(e.baked.bytes)}`);
  const baked = e.baked ?? { url: e.url, digest: e.digest, bytes: e.bytes, transfer: e.transfer };
  const kept = path.join(bakedDir, path.basename(baked.url)), source = [kept, at(baked.url)].find((f) => fs.existsSync(f));
  if (!source) throw new Error(`the bake's ${path.basename(baked.url)} is not in ${bakedDir}: scripts/fetch-artifacts.mjs gets it`);

  let region = Buffer.from(new ArrayBuffer(baked.bytes)); // apart from Node's pool: at an address the words of the region can be read at
  await eachChunk(source, baked, (chunk, o) => chunk.copy(region, o));
  const { region: trimmed, dropped } = trimRegion(region, await runtimeNames(e.runtime));
  region = null;
  const digest = `sha256:${sha256(trimmed)}`;
  if (e.region && e.region !== digest && !renew) throw new Error(`it is trimmed to another region (${digest}, ${trimmed.length} bytes) than the index names (${e.region}, ${e.bytes} bytes): the rules, the bake or the runtime changed. If that is meant, --renew, and compare the two (wasm/DEPLOY.md, "Trimmed snapshots")`);

  const partial = at(`/snapshots/${name}.trimmed.snapz.partial`), made = await writeSnapz(partial, trimmed);
  const url = `/snapshots/${name}.${made.digest.slice(7, 23)}.snapz`, entry = { ...made, bytes: trimmed.length, url };
  // The file on disk unpacks to the region it was made from.
  await eachChunk(partial, entry, (chunk, o) => { if (chunk.compare(trimmed, o, o + chunk.length)) throw new Error(`what it wrote unpacks to other bytes near ${o}`); });
  fs.renameSync(partial, at(url));

  const now = readJson(INDEX), i = now.snapshots.findIndex((s) => s.name === name && s.digest === e.digest);
  if (i < 0) throw new Error(`the index no longer names ${e.url}`);
  const { graphParts, graphText, region: _, baked: __, ...rest } = now.snapshots[i], same = rest.digest === entry.digest;
  now.snapshots[i] = { ...rest, url, digest: entry.digest, bytes: entry.bytes, transfer: entry.transfer, region: digest, baked, ...(same && graphParts ? { graphParts, graphText } : {}) };
  fs.writeFileSync(`${at(INDEX)}.partial`, `${JSON.stringify(now, null, 1)}\n`);
  fs.renameSync(`${at(INDEX)}.partial`, at(INDEX));
  if (source !== kept) { fs.mkdirSync(bakedDir, { recursive: true }); fs.renameSync(source, kept); }
  // Copies of another bake or of another trim of this game: the index names none of them.
  const others = new RegExp(`^${name}\\.[0-9a-f]{16}\\.(g\\d+-\\d+\\.)?snapz$`), stem = path.basename(url, ".snapz");
  for (const f of fs.readdirSync(at("/snapshots"))) if (others.test(f) && !f.startsWith(`${stem}.`)) fs.rmSync(at(`/snapshots/${f}`));

  if (e.region === digest && e.digest !== entry.digest) console.log(`${name}: the region the index names, packed to other bytes by this zlib (${process.versions.zlib}): the index has the new name`);
  console.log(`${name}: ${MB(baked.bytes)} -> ${MB(trimmed.length)} (gzip ${MB(baked.transfer)} -> ${MB(made.transfer)}) in ${Math.round((Date.now() - started) / 1000)} s; without ${dropped.bodies} bodies of native functions, ${dropped.helpers} of the compiler's helpers`);
}

const failed = [];
for (const name of wanted) await trim(name).catch((error) => { failed.push(name); console.error(`${name}: ${error.message}`); });
if (failed.length) die(`FAILED: ${failed.join(", ")}`, 1);
if (!wanted.length) console.log("trim-snapshots: no game's row asks for it (\"trim\" in wasm/catalog.json)");
