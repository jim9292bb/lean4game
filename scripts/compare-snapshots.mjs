#!/usr/bin/env node
// Does Lean answer the same on a trimmed snapshot as on the bake it was made from? Every
// tactic case of scripts/trim-cases.json (a statement and a proof of it, right or wrong:
// the tactics the games teach and what players write with them; `steps`, whole proofs of the
// game's first level with steps that do nothing or that Lean has a hint about; `aside`, what
// goes through the compiler and the interpreter, and tactics about other subjects), checked
// on both with the runtime this tree serves, messages compared. For a game with a file in
// wasm/trim, the cases aside are shown and do not count: what its players cannot meet may
// differ. What only a browser shows (its smaller stack, what the editor and the page ask
// Lean for) is scripts/e2e/compare-sites.mjs's.
//
//   node scripts/compare-snapshots.mjs <snapshot name> [--pub <dir>] [--baked <dir>] [--docs <file.lean>...] [--levels <levels.json>]
//
// It reads the trimmed .snapz the index names and the bake's own in --baked (default
// wasm/out/baked). --docs: Runner documents to compare too, such as the ones
// `scripts/sweep/sweep.mjs extract` writes, one per world, with every level's reference
// proof. --levels: the levels with a proof of each ([{ world, level, proof }], as that
// writes them): `tries` of the cases file, the tactics a player types, each on every
// level's goal and again half way through its proof; with these, the reference proofs too.
// Needs a Node the runtime runs on (24). Unpacked regions and the messages stay in
// wasm/out/compare. About two minutes for lag on four cores, 3 GB of memory per document,
// two at a time; with --levels five minutes more. The last line counts the proofs that
// passed as baked and do not now.
// Exit 0 the same messages, 1 some differ (each is shown: read them), 2 a bad argument.
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { RUNTIME_MANIFEST } from "../infra/site-objects.mjs";
import { assemble, eachChunk } from "./artifact-files.mjs";
import { assignMessages, buildDocument, controlFailed, parseMessages, verdictOf } from "./sweep/sweep-lib.mjs";

const die = (message, code) => { console.error(`compare-snapshots: ${message}`); process.exit(code); };
const root = fileURLToPath(new URL("..", import.meta.url)), work = path.join(root, "wasm/out/compare");
let pub = path.join(root, "client/public"), bakedDir = path.join(root, "wasm/out/baked");
const [name, ...args] = process.argv.slice(2), docs = [], maps = new Map();
let proofs = [];
const isValue = (a) => a !== undefined && !a.startsWith("--");
for (let i = 0; i < args.length; i++) {
  if (args[i] === "--pub" && isValue(args[i + 1])) pub = path.resolve(args[++i]);
  else if (args[i] === "--baked" && isValue(args[i + 1])) bakedDir = path.resolve(args[++i]);
  else if (args[i] === "--docs" && isValue(args[i + 1])) while (isValue(args[i + 1])) docs.push(path.resolve(args[++i]));
  else if (args[i] === "--levels" && isValue(args[i + 1])) proofs = JSON.parse(fs.readFileSync(path.resolve(args[++i]), "utf8")).filter((l) => l.proof);
  else die(`unknown argument ${args[i]}`, 2);
}
const e = JSON.parse(fs.readFileSync(path.join(pub, "snapshots/index.json"), "utf8")).snapshots.find((s) => s.name === name);
if (!e?.baked) die(`usage: node scripts/compare-snapshots.mjs <the name of a trimmed snapshot> [--pub <dir>] [--baked <dir>] [--docs <file.lean>...] [--levels <levels.json>]`, 2);
const game = JSON.parse(fs.readFileSync(path.join(root, "wasm/catalog.json"), "utf8")).games.find((g) => g.snapshot === name);
const data = path.join(root, "client/public/data/g", game.owner, game.game);

const at = (...p) => path.join(work, ...p);
fs.rmSync(work, { recursive: true, force: true });
for (const d of ["runtime/bin", "lib", "workspace"]) fs.mkdirSync(at(d), { recursive: true });
fs.cpSync(data, at("workspace/.lake/gamedata"), { recursive: true });
const manifest = JSON.parse(fs.readFileSync(path.join(pub, RUNTIME_MANIFEST), "utf8"));
for (const f of ["lean.js", "lean.wasm"]) fs.writeFileSync(at("runtime/bin", f), await assemble(manifest, f, (url) => fs.readFileSync(path.join(pub, url))));
const sides = { baked: [path.join(bakedDir, path.basename(e.baked.url)), e.baked], trimmed: [path.join(pub, e.url), e] };
await Promise.all(Object.entries(sides).map(async ([side, [file, entry]]) => {
  const fd = fs.openSync(at(`${side}.raw`), "w");
  await eachChunk(file, entry, (chunk) => { fs.writeSync(fd, chunk); });
  fs.closeSync(fd);
}));

// The cases, as proofs of the game's first level: each states its claim, proves it, and goes on.
const { cases, aside, steps, tries } = JSON.parse(fs.readFileSync(new URL("./trim-cases.json", import.meta.url), "utf8")), PER_DOC = 32;
const pruned = fs.existsSync(path.join(root, "wasm/trim", `${name}.json`)), isAside = (doc) => pruned && path.dirname(doc) === work && path.basename(doc).startsWith("aside-");
const asked = execFileSync(process.execPath, [path.join(root, "scripts/games-manifest.mjs"), "--probe", name], { encoding: "utf8" }); // as the browser asks: the options, then Runner "<game>"
const [, pre, gameName] = /^(.*)Runner "([^"]+)"/m.exec(asked);
const inCase = ([claim, proof]) => ({ ...game.probe, proof: `have t : ${claim} := by\n  ${proof}\n${game.probe.proof}` });
/** The first half of a proof, up to a line where a tactic can follow. */
function halfOf(proof) {
  const lines = proof.split("\n");
  let k = lines.length >> 1;
  while (k > 0 && (/^\s|^[·|]/.test(lines[k]) || /(by|=>|:=|,)\s*$/.test(lines[k - 1]))) k--;
  return lines.slice(0, k).join("\n");
}
const tried = proofs.flatMap((l) => tries.flatMap((t) => [{ ...l, proof: t }, ...(halfOf(l.proof) ? [{ ...l, proof: `${halfOf(l.proof)}\n${t}` }] : [])]));
for (const [kind, list, size] of [["cases", cases.map(inCase), PER_DOC], ["aside", aside.map(inCase), PER_DOC], ["steps", steps.map((proof) => ({ ...game.probe, proof })), 2 * PER_DOC], ["proofs", proofs, PER_DOC], ["tries", tried, 1000]]) for (let i = 0; i < list.length; i += size) {
  const file = at(`${kind}-${i / size + 1}.lean`), { text, map } = buildDocument({ header: "import Game import GameServer.Runner ", pre, gameName, levels: list.slice(i, i + size) });
  fs.writeFileSync(file, text);
  maps.set(file, map);
  docs.push(file);
}

const probe = path.join(root, "node_modules/qed64/pipeline/snapshot/snapshot-probe.mjs");
/** What Lean says to a document, less the numbers it gives to unknowns. */
async function messages(side, doc) {
  const file = at(`${path.basename(doc, ".lean")}.${side}.txt`), fd = fs.openSync(file, "w"); // a file, not a pipe: what it still had to say when it exits would be cut off
  await once(spawn(process.execPath, ["--stack-size=8192", probe, "--via-mem", "--dump-messages", "--artifact", at("runtime"), "--snap", at(`${side}.raw`), "--lib", at("lib"), "--workspace", at("workspace"), "--probe-file", doc, "--budget-ms", "600000", "--watchdog-ms", "900000"], { stdio: ["ignore", fd, fd] }), "close"); // it exits 1 when a proof is wrong, as some here are meant to be
  fs.closeSync(fd);
  const said = fs.readFileSync(file, "utf8").split("\n").filter((l) => l.startsWith("[lean:stdout] {")).map((l) => l.slice(14).replace(/\?m\.\d+/g, "?m").replace(/_uniq\.\d+/g, "_uniq"));
  if (!said.length) throw new Error(`${path.basename(doc)} on the ${side} snapshot: Lean said nothing (${file})`);
  if (maps.has(doc) && !controlFailed(assignMessages(parseMessages(said.join("\n")), maps.get(doc)).byEntry.at(-1))) throw new Error(`${path.basename(doc)} on the ${side} snapshot: Lean did not get to its end (${file})`);
  return said.sort();
}
const answers = new Map(), jobs = docs.flatMap((doc) => Object.keys(sides).map((side) => ({ side, doc })));
async function worker() { for (let j = jobs.shift(); j; j = jobs.shift()) answers.set(`${j.side} ${j.doc}`, await messages(j.side, j.doc)); }
await Promise.all([worker(), worker()]).catch((error) => die(error.message, 1));

/** Which entries of a document pass, by its messages. */
const passed = (doc, said) => assignMessages(parseMessages(said.join("\n")), maps.get(doc)).byEntry.map((m) => ["pass", "warning"].includes(verdictOf(m)));
let total = 0, differ = 0, differAside = 0, inputs = 0, lost = 0;
for (const doc of docs) {
  const [a, b] = Object.keys(sides).map((side) => answers.get(`${side} ${doc}`)), show = (sign, list, other) => { for (const m of list) if (!other.includes(m)) { if (isAside(doc)) differAside++; else differ++; const v = JSON.parse(m); console.log(`${path.basename(doc)}:${v.pos.line} ${sign} ${v.severity}: ${v.data.slice(0, 400)}`); } };
  total += a.length;
  if (maps.has(doc) && !isAside(doc)) { const now = passed(doc, b); passed(doc, a).forEach((was, i) => { inputs++; if (was && !now[i]) { lost++; const m = maps.get(doc)[i]; console.log(`${path.basename(doc)}:${m.start} passed as baked and does not now (${m.world} ${m.level})`); } }); }
  show("baked  ", a, b);
  show("trimmed", b, a);
}
console.log(`compare-snapshots: ${name}, ${cases.length + steps.length + aside.length} cases in ${docs.length} documents: ${total} messages on the baked snapshot, ${differ ? `${differ} on either side are not on the other` : "the same on the trimmed one"}${differAside ? `, but for ${differAside} of the cases aside` : ""}; ${lost} of ${inputs} proofs passed as baked and do not now`);
process.exit(differ ? 1 : 0);
