#!/usr/bin/env node
// The all-level sweep: every level's reference proof, checked as the browser checks a player's
// proof, natively and on the game's baked snapshot, and classified. Run at every Lean import or
// runtime release, on a lean4game checkout whose wasm/out holds the candidate's build (the
// release, trees, games and bake lanes of wasm/build-from-source.sh: `--lanes release,trees,games,bake`
// with RELEASE_FROM and the tracked record set to the candidate, wasm/PORTING.md §7).
//
//   node scripts/sweep/sweep.mjs <step> [--games a,b] [--out <dir>] [--baseline <sweep.json>]
//
// Steps (each for every catalog game, or the --games snapshot names):
//   extract  natively: every level's reference proof (scripts/sweep/Extract.lean, through
//            GameServer.RunnerCheck.referenceProof, the extraction the games lane's
//            reference-proof check runs), then one Runner document per world
//   native   each document with the release's native lean in the lane's Docker image, in the
//            game's directory, against the game's compile tree (fat: lib-tree-gamebase + the
//            game's own oleans, so every .olean.private body is there)
//   wasm     each document through QED64's snapshot-probe --via-mem (the browser worker's load
//            path) on the game's baked snapshot, after checking that snapshot is the one staged
//            for this runtime. On a shared host wrap the call in the host's browser lock, one
//            hold (with-browser-lock.sh <lane> node scripts/sweep/sweep.mjs wasm; the ten games took
//            about 3 minutes at v4.36).
//   report   classify every level, write <out>/sweep.json and <out>/SUMMARY.md; with --baseline,
//            list the levels whose class or messages differ from an earlier sweep.json.
//            Exit 1 when any level is in class a, c, d or x.
//   all      extract, native, wasm, report (wasm without a lock: for a host of its own)
//
// The document (the browser's, client/src/wasm/game-translation.ts wrapDocument): line 1
// `import Game import GameServer.Runner ` (the snapshot's own imports, so the wasm compile hits
// its environment; the browser names the level's module, which the snapshot covers), line 2
// RUNNER_PRELUDE and the game's runnerOptions (read through scripts/games-manifest.mjs
// --grouping-check) and `Runner "<game>" "<world>" <n> (difficulty := 0) (inventory := []) := by`,
// then the proof at column 0. Difficulty 0 is Runner's least restrictive: no locked-tactic
// messages, so the reference proof is checked for itself. One document holds a whole world: each
// further level starts its line with `Runner`, and Runner's theorem names are hygienic, so two
// levels (even one level twice) never clash. Each document ends with a control, its first level
// with the proof `exact this_is_not_a_proof_of_the_goal`, which must fail on both sides. A
// document that ends without a trustworthy result (a crash, an abort, the watchdog), with a
// message on no level's lines, or whose control did not fail, is rerun one level per document
// (solo/), so a crash is pinned to its level. Messages go to levels by line.
//
// Classes (sweep-lib.mjs classify): pass (completes on both), w (completes with warnings on
// both), a (passes natively, fails on wasm: e.g. a proof body only an .olean.private holds),
// b (fails on both: the solution, or no proof could be taken out, e.g. a level with no
// Statement), c (a runtime error on either side: crash, abort, stack exhausted), d (fails
// natively, passes on wasm), x (not checked). A pass here is not a browser verdict for levels
// near the stack limit: Node gives the wasm engine more stack than a browser's worker.
//
// Inputs (all read from this checkout): wasm/lean4-wasm64-release.json (the release id, runtime
// build id and native platform), wasm/out/release/<id>/{native64,artifact},
// wasm/out/trees/lib-tree-gamebase and lib-tree-<game>, wasm/out/pkgs/<game>,
// wasm/out/bake-work/<game>.snap with wasm/out/staging/<build id>/snapshots (index.json and the
// .snapz), the game sources (games-src/, cypress/TestGame) with their compiled .lake/gamedata,
// the lane's Docker image lean4game-native64:<sha256(wasm/docker/Dockerfile)[:12]> (built by
// the games lane), Node >= 24, and the qed64 package (QED64_DIR, else the installed one, as the
// lane resolves it). Output: wasm/out/sweep (or --out), per game levels.json, docs/, native/,
// wasm/ (each run's raw output and its parsed .json), solo/.
// Tests of the pure parts: node --test scripts/sweep/sweep-lib.test.mjs

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { pipeline } from "node:stream/promises";
import { fileURLToPath } from "node:url";
import {
  buildDocument, readDocument, readNativeRun, readProbeRun, verdictOf, classify, sameMessages, firstProblem, CLASSES,
} from "./sweep-lib.mjs";

const G = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const argv = process.argv.slice(2);
const step = argv[0];
const opt = (name) => { const i = argv.indexOf(`--${name}`); return i > 0 ? argv[i + 1] : undefined; };
const STEPS = ["extract", "native", "wasm", "report", "all"];
if (!STEPS.includes(step)) {
  console.error(`usage: sweep.mjs ${STEPS.join("|")} [--games a,b] [--out <dir>] [--baseline <sweep.json>]  (header of ${path.relative(process.cwd(), fileURLToPath(import.meta.url))})`);
  process.exit(2);
}
const OUT = path.resolve(opt("out") ?? path.join(G, "wasm/out/sweep"));
const NATIVE_TIMEOUT_S = 3600;      // per document
const WASM_BUDGET_MS = 1800000;     // snapshot-probe --budget-ms; its watchdog adds 120 s
const HEADER = "import Game import GameServer.Runner ";

// ---------------------------------------------------------------- inputs --
const rec = JSON.parse(fs.readFileSync(path.join(G, "wasm/lean4-wasm64-release.json"), "utf8"));
const RID = rec.id, BUILD_ID = rec.runtime.buildId;
const REL = path.join(G, "wasm/out/release", RID);
const LEAN = path.join(REL, "native64/bin/lean"), ART = path.join(REL, "artifact");
const TREES = path.join(G, "wasm/out/trees"), PKGS = path.join(G, "wasm/out/pkgs"), BAKE_WORK = path.join(G, "wasm/out/bake-work");
const STG = path.join(G, "wasm/out/staging", BUILD_ID, "snapshots");
const IMAGE = `lean4game-native64:${crypto.createHash("sha256").update(fs.readFileSync(path.join(G, "wasm/docker/Dockerfile"))).digest("hex").slice(0, 12)}`;
const PLATFORM = { "linux/aarch64": "linux/arm64", "linux/arm64": "linux/arm64", "linux/x86_64": "linux/amd64", "linux/amd64": "linux/amd64" }[`${rec.native64.os}/${rec.native64.arch}`];
const qed64Dir = () => process.env.QED64_DIR || path.dirname(createRequire(path.join(G, "client/package.json")).resolve("qed64/package.json"));

const manifest = (...args) => {
  const r = spawnSync("node", [path.join(G, "scripts/games-manifest.mjs"), ...args], { encoding: "utf8" });
  if (r.status !== 0) throw new Error(`games-manifest.mjs ${args.join(" ")}: ${r.stderr.trim()}`);
  return r.stdout;
};
// Catalog rows (games-manifest.mjs --list; its COLUMNS: snapshot owner game id listed src …).
const rows = manifest("--list").trim().split("\n").map((l) => { const [snap, , , id, , src] = l.split("\t"); return { snap, id, src }; });
const wanted = opt("games") ? opt("games").split(",") : rows.map((r) => r.snap);
for (const w of wanted) if (!rows.some((r) => r.snap === w)) { console.error(`no catalog game '${w}' (snapshots: ${rows.map((r) => r.snap).join(", ")})`); process.exit(2); }
const games = rows.filter((r) => wanted.includes(r.snap));
/** What the browser writes before `Runner` for this game (RUNNER_PRELUDE + its runnerOptions):
 * the string the games lane's reference-proof check passes, read from games-manifest.mjs. */
function preOf(snap) {
  const m = /compareReferenceProofs ("(?:[^"\\]|\\.)*")/.exec(manifest("--grouping-check", snap));
  if (!m) throw new Error(`games-manifest.mjs --grouping-check ${snap}: no compareReferenceProofs "<pre>" line`);
  return JSON.parse(m[1]);
}

const need = (p, what) => { if (!fs.existsSync(p)) { console.error(`missing ${what}: ${p}`); process.exit(2); } };
const gdir = (g, ...p) => path.join(OUT, g.snap, ...p);
const writeJson = (p, v) => { fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, JSON.stringify(v, null, 1) + "\n"); };
const readJson = (p) => JSON.parse(fs.readFileSync(p, "utf8"));
const log = (s) => console.log(`[sweep] ${s}`);

// ---------------------------------------------------------------- docker --
function docker(g, env, cmd) {
  const mounts = ["-v", `${G}:${G}`];
  if (path.relative(G, OUT).startsWith("..")) mounts.push("-v", `${OUT}:${OUT}`);
  const e = Object.entries(env).flatMap(([k, v]) => ["-e", `${k}=${v}`]);
  return spawnSync("docker", ["run", "--rm", "--pull=never", "--platform", PLATFORM, ...mounts, "-w", path.join(G, g.src), ...e, IMAGE,
    "timeout", "-s", "KILL", String(NATIVE_TIMEOUT_S), ...cmd], { encoding: "utf8", maxBuffer: 1 << 28 });
}
const fatTree = (g) => `${path.join(TREES, "lib-tree-gamebase")}:${path.join(PKGS, g.snap)}`;
function needImage() {
  if (spawnSync("docker", ["image", "inspect", IMAGE], { encoding: "utf8" }).status !== 0) {
    console.error(`missing the lane's Docker image ${IMAGE} (Docker not running, or the games lane has not built it from wasm/docker/Dockerfile)`);
    process.exit(2);
  }
}

// --------------------------------------------------------------- extract --
function extract(g) {
  need(LEAN, "the release's native lean (release lane)");
  need(path.join(TREES, "lib-tree-gamebase/GameServer/RunnerCheck.olean"), "the game base tree (trees lane)");
  need(path.join(PKGS, g.snap, "Game.olean"), `${g.snap}'s compiled oleans (games lane)`);
  const levelsFile = gdir(g, "levels.json");
  fs.rmSync(gdir(g), { recursive: true, force: true });
  fs.mkdirSync(gdir(g), { recursive: true });
  const t0 = Date.now();
  const r = docker(g, { LEAN_PATH: fatTree(g), SWEEP_LEVELS: levelsFile }, [LEAN, path.join(G, "scripts/sweep/Extract.lean")]);
  if (r.status !== 0 || !fs.existsSync(levelsFile)) throw new Error(`extract ${g.snap}: exit ${r.status}\n${r.stdout}${r.stderr}`);
  const levels = readJson(levelsFile);
  const gameJson = readJson(path.join(G, g.src, ".lake/gamedata/game.json"));
  const names = [...new Set(levels.map((l) => l.game))];
  if (names.length !== 1 || names[0] !== gameJson.name) throw new Error(`extract ${g.snap}: game ${JSON.stringify(names)} in the environment, ${JSON.stringify(gameJson.name)} in game.json (the browser's Runner name)`);
  const pre = preOf(g.snap);
  const worlds = [...new Set(levels.map((l) => l.world))];
  const docs = [];
  worlds.forEach((w, i) => {
    const ls = levels.filter((l) => l.world === w && l.proof !== undefined);
    if (!ls.length) return;
    const name = `w${String(i).padStart(2, "0")}-${w.replace(/[^A-Za-z0-9_-]/g, "_")}`;
    const { text, map } = buildDocument({ header: HEADER, pre, gameName: names[0], levels: ls });
    fs.mkdirSync(gdir(g, "docs"), { recursive: true });
    fs.writeFileSync(gdir(g, "docs", `${name}.lean`), text);
    docs.push({ name, map });
  });
  writeJson(gdir(g, "docs.json"), { game: names[0], pre, header: HEADER, docs });
  const skipped = levels.filter((l) => l.proof === undefined);
  log(`extract ${g.snap}: ${levels.length} levels in ${worlds.length} worlds, ${docs.length} documents, ${skipped.length} without a proof${skipped.length ? ` (${skipped.map((l) => `${l.world}/${l.level}: ${l.error}`).join("; ")})` : ""} (${((Date.now() - t0) / 1000).toFixed(0)} s)`);
}

// ------------------------------------------------------------ native/wasm --
function runNative(g, file) {
  const r = docker(g, { LEAN_PATH: fatTree(g) }, [LEAN, "--json", file]);
  return { raw: { stdout: r.stdout, stderr: r.stderr, status: r.status }, ...readNativeRun(r.stdout ?? "", r.stderr ?? "", r.status) };
}
function runWasm(g, file) {
  const q = qed64Dir();
  const r = spawnSync("node", ["--stack-size=8192", path.join(q, "pipeline/snapshot/snapshot-probe.mjs"), "--via-mem", "--dump-messages",
    "--artifact", ART, "--snap", path.join(BAKE_WORK, `${g.snap}.snap`), "--lib", path.join(TREES, `lib-tree-${g.snap}`),
    "--workspace", path.join(G, g.src), "--probe-file", file, "--budget-ms", String(WASM_BUDGET_MS)],
  { cwd: q, encoding: "utf8", maxBuffer: 1 << 28, timeout: WASM_BUDGET_MS + 300000, killSignal: "SIGKILL" });
  return { raw: { stdout: r.stdout, stderr: r.stderr, status: r.status }, ...readProbeRun(r.stdout ?? "", r.stderr ?? "", r.status) };
}
/** The game's baked snapshot (bake-work/<game>.snap) must be the one staged for this runtime:
 * its index entry pairs with BUILD_ID and the .snapz it names unpacks to exactly these bytes. */
async function checkSnapshot(g) {
  const snap = path.join(BAKE_WORK, `${g.snap}.snap`);
  need(snap, `${g.snap}'s baked snapshot (bake lane)`);
  const e = readJson(path.join(STG, "index.json")).snapshots.find((x) => x.name === g.snap);
  if (!e) throw new Error(`${g.snap}: no entry in ${STG}/index.json`);
  if (e.runtime !== BUILD_ID) throw new Error(`${g.snap}: the staged entry pairs with ${e.runtime}, not ${BUILD_ID}`);
  if (fs.statSync(snap).size !== e.bytes) throw new Error(`${g.snap}: ${snap} has ${fs.statSync(snap).size} bytes, the staged entry ${e.bytes}: rebake`);
  const sha = async (stream, ...through) => { const h = crypto.createHash("sha256"); await pipeline(stream, ...through, h); return h.digest("hex"); };
  const [a, b] = await Promise.all([sha(fs.createReadStream(snap)), sha(fs.createReadStream(path.join(STG, path.basename(e.url))), zlib.createGunzip())]);
  if (a !== b) throw new Error(`${g.snap}: ${snap} is not what ${path.basename(e.url)} holds: rebake`);
  return e;
}

function runSide(g, side) {
  const docsInfo = readJson(gdir(g, "docs.json"));
  const run = side === "native" ? runNative : runWasm;
  const dir = gdir(g, side);
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(dir, { recursive: true });
  const levels = readJson(gdir(g, "levels.json"));
  const t0 = Date.now();
  let solos = 0;
  const once = (name, file, map) => {
    const t = Date.now();
    const r = run(g, file);
    fs.writeFileSync(path.join(dir, `${name}.out`), `${r.raw.stdout ?? ""}\n--- stderr ---\n${r.raw.stderr ?? ""}\n--- status ${r.raw.status} ---\n`);
    const d = readDocument(r, map);
    const res = { name, file, status: r.raw.status, seconds: (Date.now() - t) / 1000, ms: r.ms ?? null, problem: d.problem, harness: r.harness, runtime: r.runtime, byEntry: d.byEntry, outside: d.outside };
    writeJson(path.join(dir, `${name}.json`), res);
    return res;
  };
  for (const doc of docsInfo.docs) {
    const res = once(doc.name, gdir(g, "docs", `${doc.name}.lean`), doc.map);
    log(`${side} ${g.snap} ${doc.name}: ${doc.map.length - 1} levels, ${res.seconds.toFixed(0)} s${res.problem ? ` — ${res.problem.slice(0, 200)}; rerunning its levels one per document` : ""}`);
    if (!res.problem) continue;
    for (const e of doc.map.filter((x) => !x.control)) {
      const l = levels.find((x) => x.world === e.world && x.level === e.level);
      const name = `${doc.name}-L${e.level}`;
      const file = gdir(g, "solo", `${name}.lean`);
      const built = buildDocument({ header: docsInfo.header, pre: docsInfo.pre, gameName: docsInfo.game, levels: [l] });
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, built.text);
      writeJson(gdir(g, "solo", `${name}.map.json`), built.map);
      const s = once(`solo-${name}`, file, built.map);
      solos++;
      log(`${side} ${g.snap} solo ${e.world}/${e.level}: ${s.seconds.toFixed(0)} s${s.problem ? ` — ${s.problem.slice(0, 200)}` : ""}`);
    }
  }
  log(`${side} ${g.snap}: ${docsInfo.docs.length} documents, ${solos} solo reruns, ${((Date.now() - t0) / 1000).toFixed(0)} s`);
}

// ---------------------------------------------------------------- report --
/** A level's result on one side: from its world document, or from its solo document when the
 * world document had a problem. `harness` when neither gives one. */
function sideResult(g, side, doc, entryIndex, e) {
  if (!fs.existsSync(gdir(g, side, `${doc.name}.json`))) return { verdict: null, messages: [], note: `${side} not run` };
  const dres = readJson(gdir(g, side, `${doc.name}.json`));
  let res = dres, idx = entryIndex, start = e.start, file = dres.file;
  if (dres.problem) {
    const sp = gdir(g, side, `solo-${doc.name}-L${e.level}.json`);
    if (!fs.existsSync(sp)) return { verdict: "harness", messages: [], note: `${dres.problem} (no solo run)` };
    res = readJson(sp); idx = 0; file = res.file;
    start = readJson(gdir(g, "solo", `${doc.name}-L${e.level}.map.json`))[0].start;
    if (res.runtime) return { verdict: "runtime", messages: res.byEntry[0] ?? [], note: res.runtime, file, start };
    if (res.problem) return { verdict: "harness", messages: res.byEntry[0] ?? [], note: res.problem, file, start };
  }
  const messages = res.byEntry[idx];
  return { verdict: verdictOf(messages), messages, note: dres.problem ? `solo (world document: ${dres.problem.slice(0, 200)})` : null, file, start };
}

function report() {
  const levelsOut = [];
  const perGame = {};
  for (const g of games) {
    const counts = Object.fromEntries(CLASSES.map((c) => [c, 0]));
    const levels = readJson(gdir(g, "levels.json"));
    const docsInfo = readJson(gdir(g, "docs.json"));
    for (const l of levels) {
      const id = `${g.snap} ${l.world}/${l.level}`;
      let row;
      if (l.proof === undefined) {
        row = { id, game: g.snap, world: l.world, level: l.level, class: "b", extracted: false, native: null, wasm: null, same: null,
          problem: { text: `no reference proof: ${l.error}` } };
      } else {
        const doc = docsInfo.docs.find((d) => d.map.some((e) => !e.control && e.world === l.world && e.level === l.level));
        const i = doc.map.findIndex((e) => !e.control && e.world === l.world && e.level === l.level);
        const n = sideResult(g, "native", doc, i, doc.map[i]);
        const w = sideResult(g, "wasm", doc, i, doc.map[i]);
        const cls = classify(n.verdict, w.verdict);
        // the side whose words explain the class: the failing one for a and d, the one without a
        // result for x, the one that hit the runtime error for c, else native
        const bad = (s) => s.verdict === "harness" || !s.verdict;
        const pick = cls === "a" ? w : cls === "d" ? n : cls === "x" ? (bad(n) ? n : w) : cls === "c" ? (n.verdict === "runtime" ? n : w) : n;
        const lines = pick.file && fs.existsSync(pick.file) ? fs.readFileSync(pick.file, "utf8").split("\n") : [];
        row = { id, game: g.snap, world: l.world, level: l.level, class: cls, extracted: true,
          native: { verdict: n.verdict, note: n.note ?? null, messages: n.messages },
          wasm: { verdict: w.verdict, note: w.note ?? null, messages: w.messages },
          same: w.verdict ? sameMessages(n.messages, w.messages) : null,
          problem: firstProblem(pick.messages, lines, pick.start ?? 0) ?? (pick.note ? { text: pick.note } : null) };
      }
      counts[row.class]++;
      levelsOut.push(row);
    }
    perGame[g.snap] = { levels: levels.length, ...counts, differ: levelsOut.filter((r) => r.game === g.snap && r.same === false).length };
  }
  const total = Object.fromEntries(CLASSES.map((c) => [c, levelsOut.filter((r) => r.class === c).length]));
  const out = { schema: "lean4game.sweep/v1", release: RID, runtime: BUILD_ID, lean: rec.lean?.version, date: new Date().toISOString(),
    method: { header: HEADER, difficulty: 0, nativeTree: "lib-tree-gamebase + pkgs/<game> (fat)", wasm: "snapshot-probe --via-mem on bake-work/<game>.snap" },
    total: { levels: levelsOut.length, ...total, differ: levelsOut.filter((r) => r.same === false).length }, games: perGame, levels: levelsOut };
  writeJson(path.join(OUT, "sweep.json"), out);

  const md = [`# Sweep: ${RID} (runtime ${BUILD_ID}, Lean ${rec.lean?.version})`, "",
    `${levelsOut.length} levels. pass ${total.pass}, w ${total.w}, a ${total.a}, b ${total.b}, c ${total.c}, d ${total.d}, x ${total.x}; native and wasm messages differ on ${out.total.differ}.`, "",
    "| game | levels | pass | w | a | b | c | d | x | differ |", "|---|---|---|---|---|---|---|---|---|---|",
    ...Object.entries(perGame).map(([k, v]) => `| ${k} | ${v.levels} | ${v.pass} | ${v.w} | ${v.a} | ${v.b} | ${v.c} | ${v.d} | ${v.x} | ${v.differ} |`), ""];
  for (const c of ["a", "c", "d", "x", "b", "w"]) {
    const rs = levelsOut.filter((r) => r.class === c);
    if (!rs.length) continue;
    md.push(`## ${c} (${rs.length})`, "");
    for (const r of rs) md.push(`- ${r.id}: native ${r.native?.verdict ?? "-"}, wasm ${r.wasm?.verdict ?? "-"}${r.problem ? ` — ${r.problem.source ? `\`${r.problem.source}\` (proof line ${r.problem.line}): ` : ""}${r.problem.text.replace(/\s+/g, " ").slice(0, 240)}` : ""}`);
    md.push("");
  }
  const diffs = levelsOut.filter((r) => r.same === false && r.class !== "a" && r.class !== "d");
  if (diffs.length) { md.push(`## Same class, different messages (${diffs.length})`, "", ...diffs.map((r) => `- ${r.id} (${r.class})`), ""); }
  const base = opt("baseline");
  if (base) {
    const old = new Map(readJson(base).levels.map((r) => [r.id, r]));
    const key = (r) => JSON.stringify([r.class, (r.native?.messages ?? []).map((m) => [m.severity, m.line, m.column, m.text])]);
    const changed = levelsOut.filter((r) => !old.has(r.id) || key(old.get(r.id)) !== key(r));
    const gone = [...old.keys()].filter((k) => !levelsOut.some((r) => r.id === k));
    md.push(`## Against ${base}`, "", `${changed.length} levels changed class or native messages, ${gone.length} levels gone.`, "",
      ...changed.map((r) => `- ${r.id}: ${old.get(r.id)?.class ?? "new"} → ${r.class}`), ...gone.map((k) => `- ${k}: gone`), "");
  }
  fs.writeFileSync(path.join(OUT, "SUMMARY.md"), md.join("\n"));
  log(md[2]);
  log(`wrote ${path.join(OUT, "sweep.json")} and SUMMARY.md`);
  return total.a + total.c + total.d + total.x === 0;
}

// ------------------------------------------------------------------ main --
const t0 = Date.now();
fs.mkdirSync(OUT, { recursive: true });
let ok = true;
if (step === "extract" || step === "native" || step === "all") needImage();
if (step === "extract" || step === "all") for (const g of games) extract(g);
if (step === "native" || step === "all") { need(LEAN, "the release's native lean"); for (const g of games) runSide(g, "native"); }
if (step === "wasm" || step === "all") {
  need(path.join(ART, "bin/lean.js"), "the release's runtime (release lane)");
  for (const g of games) { const e = await checkSnapshot(g); log(`wasm ${g.snap}: snapshot ${path.basename(e.url)} (${e.bytes} bytes raw) is the staged one`); runSide(g, "wasm"); }
}
if (step === "report" || step === "all") ok = report();
log(`${step}: ${((Date.now() - t0) / 1000).toFixed(0)} s`);
process.exit(ok ? 0 : 1);
