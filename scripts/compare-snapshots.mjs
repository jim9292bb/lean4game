#!/usr/bin/env node
// Does Lean answer the same on a trimmed snapshot as on the bake it was made from? Every
// tactic case of scripts/trim-cases.json (a statement and a proof of it, right or wrong:
// the tactics the games teach, and what goes through the compiler and the interpreter),
// checked on both with the runtime this tree serves, messages compared.
//
//   node scripts/compare-snapshots.mjs <snapshot name> [--pub <dir>] [--baked <dir>] [--docs <file.lean>...]
//
// It reads the trimmed .snapz the index names and the bake's own in --baked (default
// wasm/out/baked). --docs: Runner documents to compare too, such as the ones
// `scripts/sweep/sweep.mjs extract` writes, one per world, with every level's reference
// proof. Needs a Node the runtime runs on (24). Unpacked regions and the messages stay in
// wasm/out/compare. About a minute for lag on four cores, 3 GB of memory per document,
// two at a time.
// Exit 0 the same messages, 1 some differ (each is shown: read them), 2 a bad argument.
import { execFile, execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { RUNTIME_MANIFEST } from "../infra/site-objects.mjs";
import { assemble, eachChunk } from "./artifact-files.mjs";
import { buildDocument } from "./sweep/sweep-lib.mjs";

const die = (message, code) => { console.error(`compare-snapshots: ${message}`); process.exit(code); };
const root = fileURLToPath(new URL("..", import.meta.url)), work = path.join(root, "wasm/out/compare");
let pub = path.join(root, "client/public"), bakedDir = path.join(root, "wasm/out/baked");
const [name, ...args] = process.argv.slice(2), docs = [];
const isValue = (a) => a !== undefined && !a.startsWith("--");
for (let i = 0; i < args.length; i++) {
  if (args[i] === "--pub" && isValue(args[i + 1])) pub = path.resolve(args[++i]);
  else if (args[i] === "--baked" && isValue(args[i + 1])) bakedDir = path.resolve(args[++i]);
  else if (args[i] === "--docs" && isValue(args[i + 1])) while (isValue(args[i + 1])) docs.push(path.resolve(args[++i]));
  else die(`unknown argument ${args[i]}`, 2);
}
const e = JSON.parse(fs.readFileSync(path.join(pub, "snapshots/index.json"), "utf8")).snapshots.find((s) => s.name === name);
if (!e?.baked) die(`usage: node scripts/compare-snapshots.mjs <the name of a trimmed snapshot> [--pub <dir>] [--baked <dir>] [--docs <file.lean>...]`, 2);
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
const cases = JSON.parse(fs.readFileSync(new URL("./trim-cases.json", import.meta.url), "utf8")), PER_DOC = 32;
const asked = execFileSync(process.execPath, [path.join(root, "scripts/games-manifest.mjs"), "--probe", name], { encoding: "utf8" }); // as the browser asks: the options, then Runner "<game>"
const [, pre, gameName] = /^(.*)Runner "([^"]+)"/m.exec(asked);
for (let i = 0; i < cases.length; i += PER_DOC) {
  const levels = cases.slice(i, i + PER_DOC).map(([claim, proof]) => ({ ...game.probe, proof: `have t : ${claim} := by\n  ${proof}\n${game.probe.proof}` }));
  const file = at(`cases-${i / PER_DOC + 1}.lean`);
  fs.writeFileSync(file, buildDocument({ header: "import Game import GameServer.Runner ", pre, gameName, levels }).text);
  docs.push(file);
}

const run = promisify(execFile), probe = path.join(root, "node_modules/qed64/pipeline/snapshot/snapshot-probe.mjs");
/** What Lean says to a document, less the numbers it gives to unknowns. */
async function messages(side, doc) {
  const out = await run(process.execPath, ["--stack-size=8192", probe, "--via-mem", "--dump-messages", "--artifact", at("runtime"), "--snap", at(`${side}.raw`), "--lib", at("lib"), "--workspace", at("workspace"), "--probe-file", doc, "--budget-ms", "600000", "--watchdog-ms", "900000"], { maxBuffer: 1 << 28 })
    .catch((error) => error); // it exits 1 when a proof is wrong, as some here are meant to be
  fs.writeFileSync(at(`${path.basename(doc, ".lean")}.${side}.txt`), `${out.stdout}${out.stderr}`);
  const said = out.stdout.split("\n").filter((l) => l.startsWith("[lean:stdout] {")).map((l) => l.slice(14).replace(/\?m\.\d+/g, "?m").replace(/_uniq\.\d+/g, "_uniq"));
  if (!said.length) throw new Error(`${path.basename(doc)} on the ${side} snapshot: Lean said nothing (${at(`${path.basename(doc, ".lean")}.${side}.txt`)})`);
  return said.sort();
}
const answers = new Map(), jobs = docs.flatMap((doc) => Object.keys(sides).map((side) => ({ side, doc })));
async function worker() { for (let j = jobs.shift(); j; j = jobs.shift()) answers.set(`${j.side} ${j.doc}`, await messages(j.side, j.doc)); }
await Promise.all([worker(), worker()]).catch((error) => die(error.message, 1));

let total = 0, differ = 0;
for (const doc of docs) {
  const [a, b] = Object.keys(sides).map((side) => answers.get(`${side} ${doc}`)), show = (sign, list, other) => { for (const m of list) if (!other.includes(m)) { differ++; const v = JSON.parse(m); console.log(`${path.basename(doc)}:${v.pos.line} ${sign} ${v.severity}: ${v.data.slice(0, 400)}`); } };
  total += a.length;
  show("baked  ", a, b);
  show("trimmed", b, a);
}
console.log(`compare-snapshots: ${name}, ${cases.length} cases in ${docs.length} documents: ${total} messages on the baked snapshot, ${differ ? `${differ} on either side are not on the other` : "the same on the trimmed one"}`);
process.exit(differ ? 1 : 0);
