#!/usr/bin/env node
// A baked snapshot without what no level can use (scripts/trim-region.mjs says what that
// is) and, for a game whose subject wasm/trim/<snapshot name>.json describes, without what
// its players cannot meet (scripts/prune-region.mjs): a smaller .snapz in its place, and its
// entry in the tracked snapshots/index.json. The entry says what it was made from and what
// it must unpack to:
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
// meant to give another one: --renew, then compare the two with scripts/compare-snapshots.mjs
// and, in the browser, scripts/e2e/compare-sites.mjs (wasm/DEPLOY.md, "Trimmed snapshots").
// About a minute for lag on four cores, in about 4 GB of memory. Then:
// scripts/compress-artifacts.mjs.
//
// Usage: node scripts/trim-snapshots.mjs [--pub <dir>] [--baked <dir>] [--rules <dir>] [--renew [--names <dir>]] [--only <snapshot name>...]
//   --pub    the tree to work on (default <repo>/client/public)
//   --baked  where the bakes' own .snapz are kept (default <repo>/wasm/out/baked)
//   --rules  where the games' subjects are described (default <repo>/wasm/trim)
//   --renew  take the region it makes, also when the entry names another
//   --names  with --renew and --only <one name>: write the "names" of its rules anew, from
//            the Lean files of the game's source in this directory
//   --only   these snapshots, whatever the catalog says
// Exit 0 every one is trimmed, 1 one failed, 2 a bad argument.
import { availableParallelism } from "node:os";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { RUNTIME_MANIFEST } from "../infra/site-objects.mjs";
import { assemble, eachChunk, sha256, writeSnapz } from "./artifact-files.mjs";
import { pruneRegion, quotedNames } from "./prune-region.mjs";
import { nativeNames, trimRegion } from "./trim-region.mjs";

process.env.UV_THREADPOOL_SIZE ??= String(Math.max(4, availableParallelism())); // before zlib's first use

const die = (message, code) => { console.error(`trim-snapshots: ${message}`); process.exit(code); };
const root = fileURLToPath(new URL("..", import.meta.url));
let pub = path.join(root, "client/public"), bakedDir = path.join(root, "wasm/out/baked"), rulesDir = path.join(root, "wasm/trim"), only = null, renew = false, sourceDir = null;
const args = process.argv.slice(2);
const isValue = (a) => a !== undefined && !a.startsWith("--");
for (let i = 0; i < args.length; i++) {
  if (args[i] === "--pub" && isValue(args[i + 1])) pub = path.resolve(args[++i]);
  else if (args[i] === "--baked" && isValue(args[i + 1])) bakedDir = path.resolve(args[++i]);
  else if (args[i] === "--rules" && isValue(args[i + 1])) rulesDir = path.resolve(args[++i]);
  else if (args[i] === "--renew") renew = true;
  else if (args[i] === "--names" && isValue(args[i + 1])) sourceDir = path.resolve(args[++i]);
  else if (args[i] === "--only" && isValue(args[i + 1])) { only ??= []; while (isValue(args[i + 1])) only.push(args[++i]); }
  else die("usage: node scripts/trim-snapshots.mjs [--pub <dir>] [--baked <dir>] [--rules <dir>] [--renew [--names <dir>]] [--only <snapshot name>...]", 2);
}
if (sourceDir && !(renew && only?.length === 1)) die("--names goes with --renew and --only <one snapshot name>", 2);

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

/** The text of a rules file with other names: its last list, wrapped as the rest of it is. */
function withNames(text, names) {
  const lines = [""];
  for (const s of names.map((n, i) => JSON.stringify(n) + (i < names.length - 1 ? "," : ""))) {
    if (lines.at(-1) && lines.at(-1).length + s.length > 94) lines.push("");
    lines[lines.length - 1] += `${lines.at(-1) && " "}${s}`;
  }
  const out = text.replace(/("names": \[)[^\]]*(\]\s*\}\s*)$/, (_, a, b) => `${a}\n${lines.map((l) => `    ${l}`).join("\n")}\n  ${b}`);
  if (JSON.stringify(JSON.parse(out).names) !== JSON.stringify(names)) throw new Error("the rules file does not end with its \"names\"");
  return out;
}

async function trim(name) {
  const started = Date.now(), e = readJson(INDEX).snapshots.find((s) => s.name === name);
  if (e.baked && !renew && (await isThere(at(e.url), e))) return console.log(`${name}: already trimmed, ${MB(e.bytes)} of ${MB(e.baked.bytes)}`);
  const baked = e.baked ?? { url: e.url, digest: e.digest, bytes: e.bytes, transfer: e.transfer };
  const kept = path.join(bakedDir, path.basename(baked.url)), source = [kept, at(baked.url)].find((f) => fs.existsSync(f));
  if (!source) throw new Error(`the bake's ${path.basename(baked.url)} is not in ${bakedDir}: scripts/fetch-artifacts.mjs gets it`);

  let region = Buffer.from(new ArrayBuffer(baked.bytes)); // apart from Node's pool: at an address the words of the region can be read at
  await eachChunk(source, baked, (chunk, o) => chunk.copy(region, o));
  const rulesFile = path.join(rulesDir, `${name}.json`), rules = fs.existsSync(rulesFile) ? JSON.parse(fs.readFileSync(rulesFile, "utf8")) : null;
  if (sourceDir && !rules) throw new Error(`there is no ${rulesFile} to write its names to`);
  const quoted = rules && quotedNames(region), first = trimRegion(region, await runtimeNames(e.runtime)), { dropped } = first;
  region = null;
  let trimmed = first.region, pruned = null, names = null;
  if (rules) {
    const text = sourceDir === null ? undefined : fs.readdirSync(sourceDir, { recursive: true }).filter((f) => f.endsWith(".lean")).sort().map((f) => fs.readFileSync(path.join(sourceDir, f), "utf8")).join("\n");
    first.region = null;
    ({ region: trimmed, dropped: pruned, names } = pruneRegion(trimmed, rules, quoted, { source: text }));
  }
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
  if (sourceDir) fs.writeFileSync(rulesFile, withNames(fs.readFileSync(rulesFile, "utf8"), names));
  if (source !== kept) { fs.mkdirSync(bakedDir, { recursive: true }); fs.renameSync(source, kept); }
  // Copies of another bake or of another trim of this game: the index names none of them.
  const others = new RegExp(`^${name}\\.[0-9a-f]{16}\\.(g\\d+-(\\d+|text\\.\\w+)\\.)?snapz$`), stem = path.basename(url, ".snapz");
  for (const f of fs.readdirSync(at("/snapshots"))) if (others.test(f) && !f.startsWith(`${stem}.`)) fs.rmSync(at(`/snapshots/${f}`));

  if (e.region === digest && e.digest !== entry.digest) console.log(`${name}: the region the index names, packed to other bytes by this zlib (${process.versions.zlib}): the index has the new name`);
  console.log(`${name}: ${MB(baked.bytes)} -> ${MB(trimmed.length)} (gzip ${MB(baked.transfer)} -> ${MB(made.transfer)}) in ${Math.round((Date.now() - started) / 1000)} s; without ${dropped.bodies} bodies of native functions, ${dropped.helpers} of the compiler's helpers${pruned ? `; and what its players cannot meet: ${pruned.declarations} of ${pruned.of} declarations, ${pruned.entries} entries of the automation, ${pruned.functions} functions` : ""}`);
}

const failed = [];
for (const name of wanted) await trim(name).catch((error) => { failed.push(name); console.error(`${name}: ${error.message}`); });
if (failed.length) die(`FAILED: ${failed.join(", ")}`, 1);
if (!wanted.length) console.log("trim-snapshots: no game's row asks for it (\"trim\" in wasm/catalog.json)");
