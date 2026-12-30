/* scripts/prune-region.mjs, what a game's players cannot meet:
 * `node --test scripts/prune-region.test.mjs`.
 *
 * The region is a small library: a game about spans of vectors, algebra it rests on, some
 * topology it does not, a tactic whose code names a lemma, a linter and commands no player
 * uses, the tables Lean keeps of simp lemmas, instances and the rest, and its state with
 * closures over the code. */
import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import zlib from "node:zlib";
import { sha256 } from "./artifact-files.mjs";
import { decodeRegion, encodeRegion } from "./region-codec.mjs";
import { aligned, array, ctor, n, read, region, runtimeTable, sampleRegion, str } from "./sample-region.mjs";
import { namesIn, pruneRegion, quotedNames } from "./prune-region.mjs";
import { NotTrimmable } from "./region.mjs";

// ------------------------------------------------- expressions and declarations --

const DATA = Buffer.alloc(8), PROP = ctor(3, [0], DATA), TYPE = ctor(3, [ctor(1, [0], DATA)], DATA);
const c = (s) => ctor(4, [n(s), 0], DATA), of = (f, ...args) => args.reduce((e, a) => ctor(5, [e, a], DATA), typeof f === "string" ? c(f) : f);
const all = (kind) => (type, body) => ctor(7, [n("x"), type, body], Buffer.concat([DATA, Buffer.from([kind])]));
const given = all(0), instance = all(3), v = ctor(0, [0], DATA);
const AXIOM = 0, DEFINITION = 1, THEOREM = 2, INDUCTIVE = 5;
const declare = (kind, name, type, ...rest) => ({ name, info: ctor(kind, [ctor(0, [ctor(0, [n(name), 0, type]), ...rest])]) });

const LIBRARY = {
  "Game.Levels": [declare(THEOREM, "Game.level1", given(c("Vec"), of("Mem", v, of("span", v))), of("span_mem", v))],
  "Mathlib.LinearAlgebra.Span": [
    declare(INDUCTIVE, "Vec", TYPE), declare(DEFINITION, "Mem", given(c("Vec"), given(c("Vec"), PROP)), v), declare(DEFINITION, "span", given(c("Vec"), c("Vec")), of("sumOf", v)),
    declare(THEOREM, "span_mem", given(c("Vec"), of("Mem", v, of("span", v))), of("helper", v)), declare(THEOREM, "span_unused", given(c("Vec"), of("Mem", v, of("span", v))), v)],
  "Mathlib.Algebra.Sum": [
    declare(DEFINITION, "sumOf", given(c("Vec"), c("Vec")), v), declare(THEOREM, "helper", given(c("Vec"), of("Secret", v)), v), declare(DEFINITION, "Secret", given(c("Vec"), PROP), v),
    declare(THEOREM, "sumOf_twice", given(c("Vec"), of("Mem", of("sumOf", v), of("double", v))), v), declare(DEFINITION, "double", given(c("Vec"), c("Vec")), v), // simp: brings double
    declare(THEOREM, "double_eq", given(c("Vec"), of("Mem", of("double", v), v)), v), // simp: once double is met
    declare(AXIOM, "about_span", given(c("Vec"), of("Mem", v, of("span", v)))), declare(DEFINITION, "unnamed", given(c("Vec"), c("Vec")), v),
    declare(THEOREM, "secret_iff", given(c("Vec"), of("Secret", v)), v), declare(THEOREM, "unnamed_eq", given(c("Vec"), of("Mem", of("unnamed", v), v)), v),
    declare(INDUCTIVE, "Zero", given(TYPE, TYPE)), declare(DEFINITION, "zeroVec", of("Zero", c("Vec")), v), declare(DEFINITION, "zeroSpace", of("Zero", c("Space")), v), declare(DEFINITION, "double.match_1", given(c("Vec"), c("Vec")), v)],
  "Mathlib.Topology.Compact": [
    declare(INDUCTIVE, "Space", TYPE), declare(DEFINITION, "Compact", given(c("Space"), PROP), v), declare(THEOREM, "sumOf_compact", given(c("Space"), of("Compact", of("sumOf", v))), v),
    declare(THEOREM, "Compact.mem", given(c("Vec"), of("Mem", v, v)), v), declare(DEFINITION, "Compact.named", given(c("Vec"), c("Vec")), v)],
  "Mathlib.Tactic.Spans": [declare(DEFINITION, "Mathlib.Tactic.spans", c("Lean.Syntax"), v), declare(DEFINITION, "Mathlib.Tactic.coherence", c("Lean.Syntax"), v), declare(THEOREM, "Mathlib.Tactic.spans_lemma", given(c("Vec"), of("Mem", v, v)), v)],
  "Mathlib.Tactic.Bench": ["bench", "benchHeld", "benchWanted", "benchFix", "benchExt"].map((s) => declare(DEFINITION, `Mathlib.Tactic.${s}`, c("Lean.Syntax"), v)),
  "Batteries.Tactic.Limits": [declare(DEFINITION, "Limits.steps._default", c("Vec"), c("manySteps")), declare(DEFINITION, "manySteps", c("Vec"), v), declare(DEFINITION, "fewSteps", c("Vec"), v)],
  "Lean.Syntax": [declare(INDUCTIVE, "Lean.Syntax", TYPE), declare(DEFINITION, "Lean.idle", c("Lean.Syntax"), v)],
};

// ------------------------------------------------------------- tables and code --

const key = (s) => ctor(4, [n(s), 1]), anything = 0, entry = (o) => ctor(0, [o]); // as Lean's global entries are
const simp = (lemma, ...keys) => entry(ctor(0, [ctor(0, [array(...keys), 0, c(lemma), n(lemma)])]));
const inst = (name, ...keys) => entry(ctor(0, [array(...keys), c(name), n(name)]));
const fn = (f, body) => ctor(0, [n(f), array(), 7, body, 0]);
// code: `let x_i := value; …; ret x_last`
const let_ = (i, value, rest) => ctor(0, [i, 7, value, rest]), text = (s) => ctor(11, [ctor(1, [str(s)])]), call = (f, ...xs) => ctor(6, [n(f), array(...xs.map((x) => ctor(0, [x])))]), ret = (i) => ctor(10, [ctor(0, [i])]);

function library({ grind = true } = {}) {
  const files = [], links = [];
  const lemma = (name, about) => ctor(0, [array(), 0, c(name), array(c(about)), 0, 0, 0, 0]), grinds = [lemma("sumOf_twice", "sumOf"), lemma("sumOf_compact", "Compact"), lemma("double_eq", "double")];
  const copies = grinds.map((g) => ctor(0, [...g.slots])), chain = copies.reduceRight((rest, g) => ctor(1, [g, rest]), 0); // the index: copies, in a linked list
  const fixes = array(n("Mathlib.Tactic.benchFix"));
  const extra = {
    "Mathlib.Algebra.Sum": [
      ["Lean.Meta.simpExtension", array(simp("sumOf_twice", key("sumOf"), anything), simp("double_eq", key("double")), simp("secret_iff", key("Secret")), simp("sumOf_compact", key("sumOf")))],
      ["Lean.Meta.instanceExtension", array(inst("zeroVec", key("Zero"), key("Vec")), inst("zeroSpace", key("Zero"), key("Space")))],
      ["Lean.classExtension", array(ctor(0, [n("Zero"), array()]))],
      ["Lean.privateConstKindsExt", array(ctor(0, [n("about_span"), 1]))],
      ["Lean.docStringExt", array(ctor(0, [n("double"), str("twice")]), ctor(0, [n("unnamed"), str("no one's")]))],
      ["Mathlib.Tactic.simpsStructure.translations", array(ctor(0, [n("sumOf"), n("unnamed")]))],
      ...(grind ? [["Lean.Meta.Grind.grindExt", array(...grinds.map((g) => entry(ctor(0, [g]))))]] : []),
    ],
    "Mathlib.Tactic.Bench": [
      ["Lean.regularInitAttr", array(...[["bench.linter", 0], ["bench.state", 0], ["benchExt", n("Mathlib.Tactic.benchExt.init")]].map(([s, by]) => ctor(0, [n(`Mathlib.Tactic.${s}`), by])))],
      ["Lean.Elab.recommendedSpellingExt", fixes], ["Lean.Server.codeActionProviderExt", fixes]], // one list
    "Mathlib.Tactic.Spans": [["Lean.Parser.parserExtension", array(ctor(0, [n("Mathlib.Tactic.spans")]), ctor(0, [n("Mathlib.Tactic.coherence")]))]],
  };
  const code = {
    "Mathlib.Tactic.Spans": array(
      fn("Mathlib.Tactic.spans", let_(1, call("Mathlib.Tactic.spans._closed_1"), let_(2, text("spans_lemma"), let_(3, call("Lean.Name.mkStr3", 4, 1, 2), let_(5, text("Mathlib"), let_(6, text("Tactic"), let_(7, call("Lean.Name.mkStr3", 5, 6, 2), ret(7)))))))),
      fn("Mathlib.Tactic.spans._closed_1", let_(1, text("Tactic"), ret(1))), fn("Mathlib.Tactic.coherence", call("Lean.idle"))),
    "Mathlib.Tactic.Bench": array(
      ...["bench", "benchHeld", "benchWanted", "benchFix"].map((s) => fn(`Mathlib.Tactic.${s}`, let_(1, call(`${s}.helper`), ret(1)))), fn("bench.helper", ret(0)), fn("benchHeld.helper", ret(0)),
      fn("Mathlib.Tactic.bench.linter", let_(1, call("bench.lint"), let_(2, call("Lean.Elab.Command.addLinter", 1), ret(2)))), fn("bench.lint", ret(0)),
      fn("Mathlib.Tactic.bench.state", let_(1, call("Lean.registerBuiltinAttribute"), let_(2, call("IO.mkRef", 1), ret(2)))), fn("Mathlib.Tactic.benchExt.init", let_(1, call("Lean.registerTraceClass"), ret(1)))),
    "Mathlib.LinearAlgebra.Span": array(fn("span", ret(0)), fn("Vec.mk", ret(0))), "Batteries.Tactic.Limits": array(fn("manySteps", ret(0)), fn("fewSteps", ret(0))),
    "Mathlib.Topology.Compact": array(fn("Compact.named", let_(1, text("unnamed"), let_(2, call("Lean.Name.mkStr1", 1), ret(2)))), fn("Compact.named._boxed", ret(0))),
  };
  for (const [module, declarations] of Object.entries(LIBRARY)) {
    const names = declarations.map((d) => n(d.name)), at = `/lib/lean/${module.replaceAll(".", "/")}`, list = (l = []) => array(...l.map(([ext, entries]) => ctor(0, [n(ext), entries])));
    files.push(ctor(0, [str(`${at}.olean`), ctor(0, [array(), array(...names), array(...declarations.map((d) => d.info)), array(), list(extra[module])], Buffer.from([1]))], Buffer.alloc(25)));
    if (code[module]) files.push(ctor(0, [str(`${at}.ir`), ctor(0, [array(), array(), array(), array(), list([["Lean.IR.declMapExt", code[module]]])], Buffer.from([1]))], Buffer.alloc(25)));
    declarations.forEach((d) => links.push([n(d.name), d.info]));
  }
  const map = (value) => { const b = [0, 0, 0, 0, 0]; links.forEach(([name, info], i) => { b[i % 5] = ctor(1, [name, value(info, i), b[i % 5]]); }); return ctor(0, [links.length, array(...b)]); };
  const header = ctor(0, [0, array(), array(...files), array(), 0, 0, 0, 0], Buffer.from([0, 0, 0, 0, 1]));
  const over = (s) => ({ closure: [code[/bench/.test(s) ? "Mathlib.Tactic.Bench" : "Mathlib.Tactic.Spans"].array.find((f) => f.slots[0] === n(`Mathlib.Tactic.${s}`)), 0] }), of3 = ["bench", "spans", "benchWanted"];
  const elaborators = of3.reduceRight((rest, s) => ctor(1, [ctor(0, [ctor(0, [n(s), n(s)]), over(s)]), rest]), 0), attributes = of3.reduceRight((rest, s) => ctor(1, [n(s), over(s), rest]), 0);
  const state = array(chain, { ref: extra["Mathlib.Algebra.Sum"][0][1] }, elaborators, attributes, array(...of3.map(over)), array(ctor(0, [n("benchHeld"), over("benchHeld")]), ...Array(31).fill(0))); // the last: a node of a persistent map
  return ctor(0, [ctor(0, [ctor(0, [map((info) => info), 0], Buffer.from([1])), 0, map((_, i) => i), state, array(), 0, 0, header], Buffer.from([1]))]);
}

const RULES = { own: ["Game"], subject: ["Mathlib.LinearAlgebra"], other: { modules: ["Mathlib.Topology"], except: [] }, far: { names: ["Coh"], words: ["coherence"], macros: [] }, tools: { modules: ["Mathlib.Tactic.Bench"], except: [], keep: ["benchWanted"] }, names: [] };
const prune = (rules = {}, options = {}) => { const raw = region(library()); return pruneRegion(aligned(raw), { ...RULES, ...rules }, quotedNames(aligned(raw)), options); };
/** What a pruned region holds, by table. */
function parts(raw) {
  const [env] = read(raw).fields, [byName, , toModule, state, , , , header] = env.fields, modules = {}, tables = {}, keys = (m) => { const out = []; for (let l of m.fields[1]) for (; l !== 0; l = l.fields[2]) out.push(l.fields[0]); assert.equal(m.fields[0], out.length, "a map says how many it has"); return out.sort(); };
  for (const f of header.fields[2]) {
    const [, names, infos, , entries] = f.fields[1].fields, module = f.fields[0].replace("/lib/lean/", "");
    if (module.endsWith(".olean")) modules[module.slice(0, -6).replaceAll("/", ".")] = names;
    assert.deepEqual(infos.map((i) => i.fields[0].fields[0].fields[0]), names, "each name beside its declaration");
    for (const e of entries) tables[e.fields[0]] = [...(tables[e.fields[0]] ?? []), ...e.fields[1]];
  }
  return { modules, tables, state, byName: keys(byName.fields[0]), toModule: keys(toModule), declarations: Object.values(modules).flat() };
}
const codeOf = (tables) => tables["Lean.IR.declMapExt"].map((d) => d.fields[0]);
const proofOf = (e) => { const o = JSON.stringify(e); return ["sumOf_twice", "double_eq", "secret_iff", "sumOf_compact"].find((s) => o.includes(`"${s}"`)); };

// ----------------------------------------------------------------------- tests --

test("a goal's words bring the lemmas about them, and these their own words, until nothing is added", () => {
  const { tables, declarations } = parts(prune().region);
  assert.deepEqual(tables["Lean.Meta.simpExtension"].map(proofOf), ["sumOf_twice", "double_eq"], "the game says span, that is a sumOf, whose lemma says double");
  assert.ok(declarations.includes("double.match_1"), "what Lean generates for a declaration stays with it");
});

test("what only a proof names exists, but nothing about it is looked for", () => {
  const { tables, declarations } = parts(prune().region);
  assert.ok(declarations.includes("helper") && declarations.includes("Secret"));
  assert.ok(!tables["Lean.Meta.simpExtension"].map(proofOf).includes("secret_iff"));
});

test("an instance stays when the class and the type it is for are met", () => {
  const { tables, declarations } = parts(prune({ names: ["Zero"] }).region), names = JSON.stringify(tables["Lean.Meta.instanceExtension"]);
  assert.ok(names.includes("zeroVec") && declarations.includes("zeroVec"));
  assert.ok(!names.includes("zeroSpace") && !declarations.includes("zeroSpace"));
});

test("the subject stays whole; of the rest each theorem about nothing but what stays; of another subject nothing", () => {
  const { modules, declarations } = parts(prune().region);
  assert.deepEqual(modules["Mathlib.LinearAlgebra.Span"], ["Vec", "Mem", "span", "span_mem", "span_unused"]);
  assert.ok(declarations.includes("about_span"), "an axiom that was a theorem before the bake left its proof out");
  assert.ok(!declarations.includes("unnamed") && !declarations.includes("unnamed_eq"), "no one names it, so no theorem about it stays");
  assert.deepEqual(modules["Mathlib.Topology.Compact"], [], "Compact.mem is about vectors only, but it is topology");
});

test("another subject's word that the game's source names is met like any other", () => {
  const { modules, tables } = parts(prune({ names: ["Compact", "Space"] }).region);
  assert.ok(modules["Mathlib.Topology.Compact"].includes("Compact") && modules["Mathlib.Topology.Compact"].includes("sumOf_compact"));
  assert.ok(tables["Lean.Meta.simpExtension"].map(proofOf).includes("sumOf_compact"));
  const out = prune({}, { source: "theorem x : Compact s := by\n  simp [double_eq, nothing.like_it]" });
  assert.deepEqual(out.names, ["Compact", "double_eq"], "names can be taken from the source itself");
  assert.deepEqual(namesIn("b.c? a a (x₁)", (s) => s !== "a"), ["b.c?", "x₁"]);
});

test("the names that code builds are read, and stay; syntax far from the subject goes", () => {
  const { core, other } = quotedNames(aligned(region(library())));
  assert.deepEqual([core.size, Object.fromEntries(other)], [0, { "Mathlib.Tactic.spans": ["Mathlib.Tactic.spans_lemma"], "Compact.named": ["unnamed"] }], "from the strings, also one that another function returns; not where a part is unknown");
  const { declarations, tables } = parts(prune().region);
  assert.ok(declarations.includes("Mathlib.Tactic.spans") && declarations.includes("Mathlib.Tactic.spans_lemma"));
  assert.ok(!declarations.includes("Mathlib.Tactic.coherence"));
  assert.deepEqual(codeOf(tables).filter((f) => /spans|coherence/.test(f)), ["Mathlib.Tactic.spans", "Mathlib.Tactic.spans._closed_1"], "with their code");
});

test("code stays when something can run it: not because its declaration does", () => {
  const { tables, declarations } = parts(prune().region), code = codeOf(tables);
  assert.ok(declarations.includes("span") && !code.includes("span"));
  assert.ok(code.includes("Vec.mk"), "what Lean made for a type is read when a term is elaborated");
  assert.ok(code.includes("manySteps") && declarations.includes("fewSteps") && !code.includes("fewSteps"), "a configuration is compiled in a proof, with the values of the fields it leaves out");
});

test("a tool's code goes, with its closures and the entries that hold them", () => {
  const { tables, state: [, , elaborators, attributes, some, node] } = parts(prune().region), code = codeOf(tables), kept = [[], []];
  for (let l = elaborators; l !== 0; l = l.fields[1]) kept[0].push(l.fields[0].fields[0].fields[0]);
  for (let l = attributes; l !== 0; l = l.fields[2]) kept[1].push(l.fields[0]);
  assert.deepEqual(kept, [["spans", "benchWanted"], ["spans", "benchWanted"]], "from linked lists and tables of names");
  assert.equal(some.length, 2, "and from arrays");
  assert.ok(!code.includes("Mathlib.Tactic.bench") && !code.includes("bench.helper"));
  assert.ok(code.includes("Mathlib.Tactic.benchWanted"), "but not what `keep` names");
  assert.equal(node.length, 32);
  assert.ok(code.includes("Mathlib.Tactic.benchHeld") && code.includes("benchHeld.helper"), "in a search tree the place of an entry says its key: it stays, and can run");
  assert.ok(codeOf(parts(prune({ tools: undefined }).region).tables).includes("Mathlib.Tactic.bench"), "without `tools` nothing is one");
});

test("an initializer of a tool goes when all it does is to register something", () => {
  const { tables } = parts(prune().region), code = codeOf(tables);
  assert.deepEqual(tables["Lean.regularInitAttr"].map((e) => e.fields[0]), ["Mathlib.Tactic.bench.state", "Mathlib.Tactic.benchExt"]);
  assert.ok(!code.includes("bench.lint") && code.includes("Mathlib.Tactic.bench.state") && code.includes("Mathlib.Tactic.benchExt.init"));
});

test("a list that is two tables keeps what either needs, and what the editor asks for has its code", () => {
  const { tables, declarations } = parts(prune().region);
  assert.deepEqual([tables["Lean.Server.codeActionProviderExt"], tables["Lean.Elab.recommendedSpellingExt"]], [["Mathlib.Tactic.benchFix"], ["Mathlib.Tactic.benchFix"]]);
  assert.ok(declarations.includes("Mathlib.Tactic.benchFix") && codeOf(tables).includes("Mathlib.Tactic.benchFix"));
});

test("each table keeps what is about a declaration that stays, and the maps have the same names", () => {
  const { declarations, tables, byName, toModule } = parts(prune().region);
  assert.deepEqual(tables["Lean.docStringExt"].map((e) => e.fields[0]), ["double"]);
  assert.deepEqual(tables["Mathlib.Tactic.simpsStructure.translations"], []);
  assert.deepEqual(byName, [...declarations].sort());
  assert.deepEqual(toModule, [...new Set([...byName, ...codeOf(tables).filter((f) => Object.values(LIBRARY).flat().some((d) => d.name === f))])].sort(), "the module also of what only has code: the interpreter asks for it");
});

test("a lemma of grind's goes from the list, from the index's linked list and from its copies", () => {
  const { tables, state } = parts(prune().region), chain = [];
  assert.deepEqual(tables["Lean.Meta.Grind.grindExt"].map(proofOf), ["sumOf_twice", "double_eq"]);
  for (let l = state[0]; l !== 0; l = l.fields[1]) chain.push(proofOf(l.fields[0]));
  assert.deepEqual(chain, ["sumOf_twice", "double_eq"]);
  assert.deepEqual(state[1].ref[0].map(proofOf), ["sumOf_twice", "double_eq"], "Lean's state holds the same list");
});

test("nothing left points at what is gone, the codec takes it, and the numbers are right", async () => {
  const { region: out, dropped } = prune(), { declarations } = parts(out), once = Buffer.from(out);
  for (const s of ["Compact", "zeroSpace", "unnamed_eq", "no one's"]) assert.ok(!once.includes(`${s}\0`), s);
  assert.equal(dropped.of, Object.values(LIBRARY).flat().length);
  assert.equal(dropped.declarations, dropped.of - declarations.length);
  const encoded = await encodeRegion(once.length, (to) => { to.set(once); }, { slice: 1 << 16, threads: 1 });
  assert.ok(Buffer.from((await decodeRegion(encoded, { threads: 1 })).region).equals(once));
});

test("rules that do not fit the region are refused", () => {
  assert.throws(() => prune({ own: ["OtherGame"] }), /no declaration of the modules/);
  assert.throws(() => prune({ names: ["Vec", "gone.a", "gone.b"] }), (e) => e instanceof NotTrimmable && /1 of the 3 names .* --names/.test(e.message));
  assert.throws(() => pruneRegion(aligned(sampleRegion()), RULES, { core: new Set(), other: new Map() }), NotTrimmable);
});

test("each rules file is for a game that is trimmed, and says what the script reads", () => {
  const { games } = JSON.parse(fs.readFileSync(new URL("../wasm/catalog.json", import.meta.url), "utf8")), dir = new URL("../wasm/trim/", import.meta.url);
  for (const f of fs.readdirSync(dir)) {
    const rules = JSON.parse(fs.readFileSync(new URL(f, dir), "utf8")), lists = [rules.own, rules.subject, rules.other.modules, rules.other.except, rules.far.names, rules.far.words, rules.far.macros, rules.tools.modules, rules.tools.except, rules.tools.keep, rules.names];
    assert.ok(games.some((g) => `${g.snapshot}.json` === f && g.trim), f);
    assert.deepEqual([Object.keys(rules), Object.keys(rules.other), Object.keys(rules.far), Object.keys(rules.tools)], [["about", "own", "subject", "other", "far", "tools", "names"], ["modules", "except"], ["names", "words", "macros"], ["modules", "except", "keep"]]);
    for (const l of lists) assert.ok(l.every((s) => typeof s === "string" && s) && new Set(l).size === l.length, f);
  }
});

test("scripts/trim-snapshots.mjs prunes a snapshot that has a rules file, and --names writes the names in it", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "l4g-prune-")), at = (...p) => path.join(tmp, ...p), json = (...p) => JSON.parse(fs.readFileSync(at(...p), "utf8"));
  const run = (...args) => spawnSync(process.execPath, [fileURLToPath(new URL("./trim-snapshots.mjs", import.meta.url)), "--pub", at("public"), "--baked", at("baked"), "--rules", at("rules"), "--only", "lag", ...args], { encoding: "utf8" });
  try {
    for (const d of ["public/runtime/chunks", "public/snapshots", "rules", "source/Levels"]) fs.mkdirSync(at(d), { recursive: true });
    const wasm = runtimeTable(["initialize_Init", ...["BinderNameHint", "Core", "Data", "Prelude"].map((m) => `initialize_Init_${m}`), ...Array.from({ length: 100_000 }, (_, i) => `l_Std_fn${i}`)]), part = { url: "/runtime/chunks/lean.wasm.part-000", bytes: wasm.length, sha256: sha256(wasm) };
    fs.writeFileSync(at("public", part.url), wasm);
    fs.writeFileSync(at("public/runtime/runtime-manifest.json"), JSON.stringify({ buildId: "wasm64-0", files: { "lean.wasm": { bytes: wasm.length, sha256: part.sha256, chunks: [part] } } }));
    const raw = region(library()), gz = zlib.gzipSync(raw), url = `/snapshots/lag.${sha256(gz).slice(0, 16)}.snapz`;
    fs.writeFileSync(at("public", url), gz);
    fs.writeFileSync(at("public/snapshots/index.json"), JSON.stringify({ snapshots: [{ name: "lag", url, digest: `sha256:${sha256(gz)}`, bytes: raw.length, transfer: gz.length, runtime: "wasm64-0" }] }));
    fs.writeFileSync(at("rules/lag.json"), `${JSON.stringify(RULES, null, 2)}\n`);
    fs.writeFileSync(at("source/Levels/One.lean"), "theorem x : Mem v := by simp [double_eq]\n");
    const made = () => zlib.gunzipSync(fs.readFileSync(at("public", json("public/snapshots/index.json").snapshots[0].url)));

    assert.match(run().stdout, /and what its players cannot meet: \d+ of 38 declarations/);
    assert.ok(made().equals(prune().region));
    const text = fs.readFileSync(at("rules/lag.json"), "utf8"), wanted = ["Mem", "Zero", "double_eq"];
    assert.equal(run("--names", at("source")).status, 2, "only with --renew");
    fs.appendFileSync(at("source/Levels/One.lean"), "instance : Zero Vec' := y\n");
    assert.equal(run("--renew", "--names", at("source")).status, 0);
    assert.deepEqual(json("rules/lag.json"), { ...RULES, names: wanted });
    const now = fs.readFileSync(at("rules/lag.json"), "utf8"), upTo = (s) => s.slice(0, s.lastIndexOf('"names"'));
    assert.equal(upTo(now), upTo(text), "the rest as it was");
    assert.ok(made().equals(prune({ names: wanted }).region));
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
});
