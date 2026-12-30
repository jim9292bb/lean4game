/* scripts/trim-region.mjs and scripts/trim-snapshots.mjs, what is taken out of a baked
 * snapshot: `node --test scripts/trim-region.test.mjs`.
 *
 * The region is a small one of the shape Lean's has where the rules look: an environment
 * with four module files, the map from names to modules, declarations with bodies. The
 * script runs for real on a tree under the OS temp dir. */
import test, { after, before } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import zlib from "node:zlib";
import { sha256 } from "./artifact-files.mjs";
import { decodeRegion, encodeRegion } from "./region-codec.mjs";
import { ctor, name, region, sampleRegion } from "./sample-region.mjs";
import { NotTrimmable, mangle, nativeNames, trimRegion } from "./trim-region.mjs";

const SCRIPT = fileURLToPath(new URL("./trim-snapshots.mjs", import.meta.url));

// ------------------------------------------------------------- a small runtime --

/** The bytes of the runtime's table of native functions (gen-exports.py's front coding). */
function table(names) {
  const out = [];
  let before = "";
  [...names].sort((a, b) => (a < b ? -1 : 1)).forEach((n, i) => {
    let shared = 0;
    while (i % 16 && shared < Math.min(before.length, n.length, 255) && before[shared] === n[shared]) shared++;
    out.push(...(i % 16 ? [Buffer.from([shared])] : []), Buffer.from(`${n.slice(i % 16 ? shared : 0)}\0`));
    before = n;
  });
  return Buffer.concat([Buffer.from("\0asm, code, initialize_Init\0 and other strings\0"), ...out, Buffer.from("\0\0after the table\0")]);
}
const INITS = ["initialize_Init", ...["BinderNameHint", "Core", "Data", "Prelude"].map((m) => `initialize_Init_${m}`)];
const NATIVE = ["l_Lean_add", "l_Lean_add___lam__0___boxed", "l_Lean_add___boxed", "l_Lean_used___lam__1", "l_Lean_helped", ...Array.from({ length: 40 }, (_, i) => `l_Lean_fn${i}`)];

// ------------------------------------------------------------- a small region --

const names = new Map(), strings = new Map();
const str = (s) => { if (!strings.has(s)) strings.set(s, { string: s }); return strings.get(s); };
/** The one object for a name, given with dots; a component of digits is a number. */
function n(dotted) {
  if (!names.has(dotted)) {
    const at = dotted.lastIndexOf("."), last = dotted.slice(at + 1);
    names.set(dotted, name(at < 0 ? 0 : n(dotted.slice(0, at)), /^\d+$/.test(last) ? Number(last) : str(last)));
  }
  return names.get(dotted);
}
const array = (...a) => ({ array: a });
const calls = (...fns) => ctor(0, [1, 0, ctor(6, [array(...fns.map(n))]), 25 >> 1]); // some code that names functions
const code = (f, body) => ctor(0, [n(f), array(), 7, body, ctor(0, [0, 1, 2])]);
const extern = (f) => ctor(1, [n(f), array(), 7, ctor(0, [array()])]);
const signature = (f) => ctor(0, [n(f), 0], Buffer.from([1]));
const EMPTY = array();

/** An environment. `more`: names the code of a game's own function calls besides. */
function environment({ more = [], twice = false } = {}) {
  const lists = {
    core: array(code("Lean.add", calls("Lean.add._closed_0", "Lean.add._lam_0")), code("Lean.add._closed_0", calls()), code("Lean.add._lam_0", calls("Lean.add._closed_0")),
      code("Lean.helped", calls("Lean.used._lam_1")), code("Lean.slow", calls("Lean.slow._closed_1")), code("Lean.slow._closed_1", calls("Lean.slow._closed_2")), code("Lean.slow._closed_2", calls()),
      code("Lean.used._lam_1", calls("Lean.add._closed_0")), code("Array.map._at_.Lean.add.spec_0", calls())),
    coreOlean: array(extern("Lean.add"), extern("Lean.add._lam_0"), extern("Lean.helped")),
    game: array(code("Game.play", calls("Lean.add", "Lean.used._lam_1", ...more)), code("Game.play._lam_0", calls()), ...(twice ? [ctor(0, [name(n("Lean"), str("add")), array(), 7, calls(), 0])] : [])),
    signatures: array(signature("Lean.add"), signature("Lean.add._lam_0"), signature("Lean.used._lam_1")),
    base: array(ctor(0, [n("Lean.add"), 1]), ctor(0, [n("Lean.slow"), 2])),
    ranges: array(ctor(0, [n("Lean.add"), 3])), rangesInOlean: array(ctor(0, [n("Lean.add"), 4])),
    simp: array(n("Lean.add"), n("Lean.slow")),
  };
  const entry = (ext, list) => ctor(0, [n(ext), list]);
  const all = ["Lean.add", "Lean.add._closed_0", "Lean.add._lam_0", "Lean.helped", "Lean.slow", "Lean.slow._closed_1", "Lean.slow._closed_2", "Lean.used._lam_1", "Array.map._at_.Lean.add.spec_0", "Game.play", "Game.play._lam_0"];
  const file = (at, extra, ...entries) => ctor(0, [str(at), ctor(0, [array(), array(), array(), array(...extra.map(n)), array(...entries)], Buffer.from([1]))], Buffer.alloc(25));
  const files = array(
    file("/lib/lean/Lean/Add.olean", all.filter((f) => !f.startsWith("Game")), entry("Lean.IR.declMapExt", lists.coreOlean), entry("Lean.Compiler.LCNF.impureSigExt", lists.signatures), entry("Lean.Compiler.LCNF.baseExt", lists.base), entry("Lean.declRangeExt", lists.rangesInOlean), entry("simp", lists.simp)),
    file("/lib/lean/Lean/Add.olean.server", [], entry("Lean.declRangeExt", lists.ranges), entry("Lean.docStringExt", array(str("adds")))),
    file("/lib/lean/Lean/Add.ir", [], entry("Lean.IR.declMapExt", lists.core)),
    file("/lib/lean/Game.ir", ["Game.play._lam_0"], entry("Lean.IR.declMapExt", lists.game), entry("empty", EMPTY)),
  );
  const buckets = [0, 0, 0, 0];
  all.forEach((f, i) => { buckets[i % 4] = ctor(1, [n(f), i % 3, buckets[i % 4]]); });
  const map = ctor(0, [all.length, array(...buckets)]);
  const header = ctor(0, [0, array(), files, array(), 0, 0, 0, 0], Buffer.from([0, 0, 0, 0, 1]));
  // what Lean's state holds of the imported entries: the same arrays
  const state = array(ctor(0, [array(lists.base, lists.core, lists.signatures), 5]), { closure: [lists.simp] });
  const env = ctor(0, [ctor(0, [0, 0], Buffer.from([1])), 0, map, state, EMPTY, 0, 0, header], Buffer.from([1]));
  return ctor(0, [env, { digits: [1, 2, 3] }, { ref: env }]);
}

const native = new Set([...INITS, ...NATIVE]);
const aligned = (b) => { const a = Buffer.from(new ArrayBuffer(b.length)); b.copy(a); return a; };
const trim = (raw, fns = native) => trimRegion(aligned(raw), fns);
/** What a region holds, read back from its bytes: each object as text, from the root. */
function read(raw) {
  const base = raw.readBigUInt64LE(0x50), seen = new Map();
  const at = (p) => Number(p - base), word = (o) => raw.readBigUInt64LE(o);
  const show = (p) => {
    if (p & 1n) return Number(p >> 1n);
    const o = at(p);
    if (seen.has(o)) return seen.get(o);
    const tag = raw[o + 7], fields = raw[o + 6], list = (from, k) => Array.from({ length: k }, (_, i) => show(word(o + from + 8 * i)));
    let v;
    if (tag === 249) v = raw.toString("utf8", o + 32, o + 31 + Number(word(o + 8)));
    else if (tag === 246) v = list(24, Number(word(o + 8)));
    else if (tag === 245) v = { closure: list(24, (raw.readUInt16LE(o + 4) - 24) / 8) };
    else if (tag === 253) v = { ref: list(8, 1) };
    else if (tag === 250) v = { digits: raw.toString("hex", at(word(o + 24)), at(word(o + 24)) + 12) };
    else {
      const [a, b] = fields === 2 ? list(8, 2) : [];
      const isName = fields === 2 && raw.readUInt16LE(o + 4) === 32 && (tag === 1 || tag === 2) && (typeof b === "string" || tag === 2);
      v = isName ? `${a === 0 ? "" : `${a}.`}${b}` : { tag, fields: list(8, fields) };
    }
    seen.set(o, v);
    return v;
  };
  return show(word(0x60));
}
const parts = (raw) => {
  const [env] = read(raw).fields, [, , map, state, , , , header] = env.fields, files = Object.fromEntries(header.fields[2].map((f) => [f.fields[0], { extra: f.fields[1].fields[3], ...Object.fromEntries(f.fields[1].fields[4].map((e) => e.fields)) }]));
  const links = []; for (let l of map.fields[1]) for (; l !== 0; l = l.fields[2]) links.push([l.fields[0], l.fields[1]]);
  return { files, size: map.fields[0], links: Object.fromEntries(links), state };
};

test("the native functions come out of the runtime's table, and a file without one is refused", () => {
  assert.deepEqual(nativeNames(table(native), { atLeast: 1 }), native);
  assert.throws(() => nativeNames(table(native)), NotTrimmable, "far fewer than Lean has");
  assert.throws(() => nativeNames(Buffer.alloc(1000)), NotTrimmable);
});

test("a name's symbol is the one Lean's compiler gives it", () => {
  for (const [parts, symbol] of [
    [["Lean", "Meta", "whnf"], "Lean_Meta_whnf"], [["Lean", "add", "_lam_0"], "Lean_add___lam__0"], [["a", "b'"], "a_b_x27"], [["term_→_"], "term___u2192__"], [["𝔸"], "00_U0001d538"],
    [["_private", "Init", 0, "f"], "__private_Init_0__f"], [["f", "_at_", "g", "spec_3"], "f___at___00g_spec__3"], [["f_", "g"], "f___00g"], [["f", "x27"], "f_00x27"], [["f", "xyz"], "f_xyz"], [["f", "1x"], "f_001x"], [["f", "_"], "f_00__"],
  ]) assert.equal(mangle(parts), symbol, parts.join("."));
});

test("bodies of native functions go, and helpers no one names, with every trace of them", () => {
  const raw = region(environment()), before = parts(raw), { region: out, dropped } = trim(raw), after = parts(out);
  const core = after.files["/lib/lean/Lean/Add.ir"]["Lean.IR.declMapExt"], heads = (l) => l.map((d) => d.fields[0]), body = (f) => core.find((d) => d.fields[0] === f).fields[3];
  // Lean.add's own helper is named by nothing left; Lean.slow is not native: it keeps its code, and that keeps _closed_1, and that _closed_2;
  // the game's code names Lean.used._lam_1.
  assert.deepEqual(heads(core), ["Lean.add", "Lean.helped", "Lean.slow", "Lean.slow._closed_1", "Lean.slow._closed_2", "Lean.used._lam_1"]);
  assert.equal(body("Lean.add"), 12, "FnBody.unreachable");
  assert.equal(body("Lean.used._lam_1"), 12, "a helper that stays is native too");
  assert.deepEqual(body("Lean.slow"), before.files["/lib/lean/Lean/Add.ir"]["Lean.IR.declMapExt"][4].fields[3]);
  assert.deepEqual(core[0].fields.toSpliced(3, 1), before.files["/lib/lean/Lean/Add.ir"]["Lean.IR.declMapExt"][0].fields.toSpliced(3, 1), "the head stays");
  assert.deepEqual(after.files["/lib/lean/Game.ir"], before.files["/lib/lean/Game.ir"], "a game's own code, helpers too");
  assert.deepEqual(heads(after.files["/lib/lean/Lean/Add.olean"]["Lean.IR.declMapExt"]), ["Lean.add", "Lean.helped"]);
  assert.deepEqual(heads(after.files["/lib/lean/Lean/Add.olean"]["Lean.Compiler.LCNF.impureSigExt"]), ["Lean.add", "Lean.used._lam_1"]);
  const gone = ["Lean.add._closed_0", "Lean.add._lam_0", "Array.map._at_.Lean.add.spec_0"];
  assert.deepEqual(after.files["/lib/lean/Lean/Add.olean"].extra, before.files["/lib/lean/Lean/Add.olean"].extra.filter((f) => !gone.includes(f)));
  assert.equal(after.size, before.size - gone.length);
  assert.deepEqual(after.links, Object.fromEntries(Object.entries(before.links).filter(([f]) => !gone.includes(f))), "each other name still leads to its module");
  assert.ok(raw.includes("spec_0\0") && !out.includes("spec_0\0"), "nor is the text of a name left that only they had");
  assert.deepEqual(dropped, { bodies: 4, helpers: 3, compilerCode: 1, sourceRanges: 1 }, "the bodies of helpers that go count too");
});

test("the compiler's intermediate code and the source ranges go wherever Lean's state holds them, and nothing else does", () => {
  const raw = region(environment()), before = parts(raw), after = parts(trim(raw).region), olean = "/lib/lean/Lean/Add.olean";
  assert.deepEqual(after.files[olean]["Lean.Compiler.LCNF.baseExt"], []);
  assert.deepEqual(after.files[`${olean}.server`]["Lean.declRangeExt"], []);
  assert.deepEqual(after.files[olean]["Lean.declRangeExt"], before.files[olean]["Lean.declRangeExt"], "only what the .olean.server adds");
  assert.deepEqual(after.files[`${olean}.server`]["Lean.docStringExt"], ["adds"]);
  assert.deepEqual(after.files[olean].simp, before.files[olean].simp);
  const [held] = after.state[0].fields;
  assert.deepEqual(held[0], []);
  assert.deepEqual(held[1], after.files["/lib/lean/Lean/Add.ir"]["Lean.IR.declMapExt"], "the same array, seen from Lean's state");
});

test("a helper that anything at all names stays, with its declaration", () => {
  const after = parts(trim(region(environment({ more: ["Lean.add._lam_0"] }))).region), core = after.files["/lib/lean/Lean/Add.ir"]["Lean.IR.declMapExt"].map((d) => d.fields[0]);
  assert.ok(core.includes("Lean.add._lam_0") && !core.includes("Lean.add._closed_0"), "native: what its body names does not matter");
  assert.ok("Lean.add._lam_0" in after.links);
  const slow = parts(trim(region(environment({ more: ["Lean.add._lam_0"] })), new Set(INITS)).region).files["/lib/lean/Lean/Add.ir"]["Lean.IR.declMapExt"].map((d) => d.fields[0]);
  assert.ok(slow.includes("Lean.add._lam_0") && slow.includes("Lean.add._closed_0"), "without native code its body stays, and what that names");
});

test("the trimmed region is one the codec takes, and one with nothing to drop comes out as it was", async () => {
  const once = Buffer.from(trim(region(environment())).region);
  const encoded = await encodeRegion(once.length, (v) => { v.set(once); }, { slice: 1 << 16, threads: 1 });
  const { region: back } = await decodeRegion(encoded, { threads: 1 });
  assert.ok(Buffer.from(back).equals(once));
  const again = trim(once);
  assert.deepEqual({ ...again.dropped, bodies: 0 }, { bodies: 0, helpers: 0, compilerCode: 0, sourceRanges: 0 });
  assert.ok(again.region.equals(once));
});

test("what these rules do not know is refused", () => {
  assert.throws(() => trim(sampleRegion()), /no environment with its module files/);
  assert.throws(() => trim(Buffer.from("olean, but no more")), NotTrimmable);
  assert.throws(() => trim(region(environment({ twice: true }))), /holds the name Lean\.add twice/);
});

// ------------------------------------------------------------------ the script --

let tmp, pub, baked;
const at = (rel) => path.join(pub, rel), INDEX = "snapshots/index.json";
const json = (rel) => JSON.parse(fs.readFileSync(at(rel), "utf8"));
const lag = () => json(INDEX).snapshots.find((s) => s.name === "lag");
const run = (...args) => spawnSync(process.execPath, [SCRIPT, "--pub", pub, "--baked", baked, ...args], { encoding: "utf8" });
before(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), "l4g-trim-"));
  pub = path.join(tmp, "public"); baked = path.join(tmp, "baked");
  for (const d of ["runtime/chunks", "snapshots"]) fs.mkdirSync(at(d), { recursive: true });
  const wasm = table([...native, ...Array.from({ length: 100_000 }, (_, i) => `l_Std_fn${i}`)]), chunk = `/runtime/chunks/lean.wasm.${sha256(wasm).slice(0, 20)}.part-000`;
  fs.writeFileSync(at(chunk), wasm);
  fs.writeFileSync(at("runtime/runtime-manifest.json"), JSON.stringify({ buildId: "wasm64-0123456789abcdef", files: { "lean.wasm": { bytes: wasm.length, sha256: sha256(wasm), chunks: [{ url: chunk, bytes: wasm.length, sha256: sha256(wasm) }] } } }));
  const snap = (name, bytes) => { const gz = zlib.gzipSync(bytes), digest = sha256(gz), url = `/snapshots/${name}.${digest.slice(0, 16)}.snapz`; fs.writeFileSync(at(url), gz); return { name, url, digest: `sha256:${digest}`, bytes: bytes.length, transfer: gz.length, imports: [], runtime: "wasm64-0123456789abcdef", graphParts: [1, 2], graphText: { bytes: 3, br: 1, gz: 2 } }; };
  fs.writeFileSync(at(INDEX), JSON.stringify({ schema: "qed64.snapshot-index/v1", snapshots: [snap("nng4", sampleRegion()), snap("lag", region(environment()))] }));
  fs.writeFileSync(at(lag().url.replace(/snapz$/, "g3-000.snapz")), "a part of the bake's");
});
after(() => fs.rmSync(tmp, { recursive: true, force: true }));

test("the script puts the trimmed .snapz in the bake's place, and says in the index what it is made from", () => {
  const was = lag(), others = json(INDEX).snapshots.slice(0, 1), r = run("--only", "lag");
  assert.equal(r.status, 0, r.stderr);
  const e = lag(), gz = fs.readFileSync(at(e.url)), whole = zlib.gunzipSync(gz);
  assert.deepEqual(e.baked, { url: was.url, digest: was.digest, bytes: was.bytes, transfer: was.transfer });
  assert.deepEqual([e.digest, e.transfer, e.bytes, e.region], [`sha256:${sha256(gz)}`, gz.length, whole.length, `sha256:${sha256(whole)}`]);
  assert.equal(e.url, `/snapshots/lag.${sha256(gz).slice(0, 16)}.snapz`);
  assert.ok(whole.equals(trim(region(environment())).region));
  assert.deepEqual([e.graphParts, e.graphText], [undefined, undefined], "the bake's parts are not this region's");
  assert.deepEqual(json(INDEX).snapshots.slice(0, 1), others);
  assert.deepEqual(fs.readdirSync(baked), [path.basename(was.url)]);
  assert.deepEqual(fs.readdirSync(at("snapshots")).filter((f) => f.startsWith("lag")), [path.basename(e.url)]);
});

test("a rerun keeps it, a checkout without the file makes the same one, and the parts of the same file stay listed", () => {
  const index = json(INDEX);
  Object.assign(index.snapshots[1], { graphParts: [3, 4], graphText: { bytes: 5, br: 2, gz: 3 } });
  fs.writeFileSync(at(INDEX), `${JSON.stringify(index, null, 1)}\n`);
  const text = fs.readFileSync(at(INDEX), "utf8");
  assert.match(run("--only", "lag").stdout, /^lag: already trimmed/);
  fs.rmSync(at(lag().url));
  const r = run("--only", "lag");
  assert.equal(r.status, 0, r.stderr);
  assert.equal(fs.readFileSync(at(INDEX), "utf8"), text);
  assert.ok(fs.existsSync(at(lag().url)));
});

test("another region than the index names stops it, until --renew", () => {
  const index = json(INDEX), right = index.snapshots[1].region;
  index.snapshots[1].region = `sha256:${"0".repeat(64)}`;
  fs.writeFileSync(at(INDEX), JSON.stringify(index));
  fs.rmSync(at(lag().url));
  const text = fs.readFileSync(at(INDEX), "utf8"), r = run("--only", "lag");
  assert.equal(r.status, 1);
  assert.match(r.stderr, /another region .* --renew/);
  assert.equal(fs.readFileSync(at(INDEX), "utf8"), text);
  assert.equal(run("--renew", "--only", "lag").status, 0);
  assert.equal(lag().region, right);
});

test("a missing bake, another runtime, a region it does not know and a wrong name each fail with the reason", () => {
  const index = json(INDEX), put = (change) => { const now = structuredClone(index); change(now.snapshots); fs.writeFileSync(at(INDEX), JSON.stringify(now)); };
  const file = at(index.snapshots[1].url), kept = path.join(baked, path.basename(index.snapshots[1].baked.url));
  fs.rmSync(file);
  put((s) => { s[1].runtime = "wasm64-ffffffffffffffff"; });
  assert.match(run("--only", "lag").stderr, /baked with runtime wasm64-ffffffffffffffff/);
  put(() => {});
  fs.renameSync(kept, `${kept}.away`);
  assert.match(run("--only", "lag").stderr, /fetch-artifacts\.mjs gets it/);
  fs.renameSync(`${kept}.away`, kept);
  const nng4 = run("--only", "nng4");
  assert.equal(nng4.status, 1);
  assert.match(nng4.stderr, /^nng4: no environment/m);
  assert.ok(fs.existsSync(at(index.snapshots[0].url)), "and stays as it was baked");
  assert.equal(run("--only", "nope").status, 2);
  assert.equal(run("--frobnicate").status, 2);
});
