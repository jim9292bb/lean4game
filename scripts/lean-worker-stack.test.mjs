/* scripts/lean-worker-stack.js, Lean's threads on a larger stack:
 * `node --test scripts/lean-worker-stack.test.mjs`.
 *
 * The file runs as it does at the end of lean.worker.js, and what it adds to a thread's script
 * as it does after the glue, over a fake of the glue. Whether its numbers are right only a browser
 * tells: scripts/e2e/stack.mjs.
 */
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import vm from "node:vm";

const SOURCE = fs.readFileSync(new URL("./lean-worker-stack.js", import.meta.url), "utf8"), KIB = 1024;
const FRAME = Number(/\bFRAME = (\d+)/.exec(SOURCE)[1]), SPARE = 64 * KIB, SLOTS = 16384;
const tick = () => new Promise((ok) => setImmediate(ok));

/** The worker's side: the scripts it gives a thread, in a browser with this WebAssembly. */
function worker(WebAssembly) {
  const self = { WebAssembly, atob, pthreadPrelude: (id, url) => `/* ${id} ${url} */\n` };
  self.self = self;
  vm.runInContext(SOURCE, vm.createContext(self));
  return self;
}
/** A WebAssembly whose second stack holds `times` the calls of the first: 1,000 of them. */
const engine = (times) => {
  let n = 0;
  return {
    Module: class {}, Instance: class { exports = { f() { n = 1000; throw new RangeError("deep"); }, n: () => n, z() { n = 0; } }; },
    promising: () => async () => { n = 1000 * times; throw new RangeError("deep"); },
  };
};
/** A thread's side: the glue's functions, then what the worker added. */
function thread(added, glue = {}) {
  const said = [], g = {
    Float64Array, BigInt, Number, Math, Reflect, said, linear: 1 << 20,
    WebAssembly: { promising: (f) => async (...a) => f(...a) },
    lean_wasm_engine_stack_has: (slots) => { said.push(["glue's guard", slots]); return 1; },
    invokeEntryPoint: () => said.push(["glue's start"]),
    getWasmTableEntry: (entry) => (arg) => { said.push(["runs", entry, arg]); return g.work?.() ?? 7n; },
    keepRuntimeAlive: () => false, runtimeKeepaliveCounter: 5, runtimeInitialized: true, EXITSTATUS: 0,
    _emscripten_stack_get_current: () => BigInt(g.linear),
    __emscripten_thread_exit: (r) => said.push(["exit", r]), __emscripten_thread_crashed: () => said.push(["crashed"]), reportError: (e) => said.push(["error", e.message ?? e]), ...glue,
  };
  g.globalThis = g;
  vm.runInContext(added, vm.createContext(g));
  // `calls` of them open in the thread's own context, then f().
  g.deep = vm.runInContext("(function deep(calls, f) { return calls > 0 ? deep(calls - 1, f) : f(); })", g);
  return g;
}
const added = (times = 2, other) => { const w = worker({ ...engine(times), ...other }); return w.pthreadPrelude("id", "blob:glue").slice(w.LeanStack.qed64("id", "blob:glue").length); };

test("a browser without a second stack, or with one hardly larger, gets qed64's own script", () => {
  assert.equal(worker({}).pthreadPrelude("id", "blob:glue"), "/* id blob:glue */\n");
  assert.equal(added(0.5), "");
  assert.equal(added(2, { Module: class { constructor() { throw new Error("refused"); } } }), "");
  assert.match(added(2), /^\(function onSecondStack/);
});

test("the second stack is taken for no larger than was measured, however deep the calls went", () => {
  const size = (times) => Number(/\)\((\d+),\(function stackUse/.exec(added(times))[1]);
  assert.ok(size(100) === 945 * KIB && size(1.9) <= size(100));
});

test("a thread's work runs through WebAssembly.promising at once, and its end ends the thread", async () => {
  const g = thread(added());
  g.invokeEntryPoint(3, 4);
  assert.deepEqual(g.said, [["runs", 3, 4n]], "before the call returns");
  assert.equal(g.runtimeKeepaliveCounter, 0);
  await tick();
  assert.deepEqual(g.said.slice(1), [["exit", 7]]);
});

test("one that keeps its worker does not end, and one that leaves by \"unwind\" is no error", async () => {
  const kept = thread(added(), { keepRuntimeAlive: () => true });
  kept.invokeEntryPoint(3, 4);
  await tick();
  assert.deepEqual([kept.said.length, kept.EXITSTATUS], [1, 7]);
  const left = thread(added(), { work: () => { throw "unwind"; } });
  left.invokeEntryPoint(3, 4);
  await tick();
  assert.equal(left.said.length, 1);
});

test("an overflow is a crash of the thread, reported once, in the engine's words", async () => {
  const g = thread(added(), { work: () => { throw new RangeError("Maximum call stack size exceeded"); } });
  g.invokeEntryPoint(3, 4);
  await tick();
  assert.deepEqual(g.said.slice(1), [["crashed"], ["error", "Maximum call stack size exceeded"]]);
});

test("a glue without one of the functions, or an engine that does not count calls, is left as it is", () => {
  for (const missing of ["invokeEntryPoint", "lean_wasm_engine_stack_has", "getWasmTableEntry", "keepRuntimeAlive", "reportError"]) {
    const g = thread(added(), { [missing]: undefined });
    if (missing !== "invokeEntryPoint") g.invokeEntryPoint(3, 4), assert.deepEqual(g.said, [["glue's start"]], missing);
  }
  const other = thread(added().replaceAll("Error.prepareStackTrace", "Error.other"));
  other.invokeEntryPoint(3, 4);
  assert.deepEqual(other.said, [["glue's start"]]);
});

test("the glue's guard answers outside a thread's work; in it, the calls that are open do", () => {
  const before = thread(added());
  assert.equal(before.lean_wasm_engine_stack_has(SLOTS), 1);
  assert.deepEqual(before.said, [["glue's guard", SLOTS]]);
  const size = Number(/\)\((\d+),\(function stackUse/.exec(added())[1]), most = Math.floor((size - SPARE - 8 * SLOTS) / FRAME);
  for (const [calls, answer] of [[100, 1], [most - 40, 1], [most + 5, 0]]) {
    const g = thread(added()), work = () => {
      g.linear -= 200 * KIB; // as much of the other stack as makes the estimate more than there is
      g.said.push(["answers", g.deep(calls, () => g.lean_wasm_engine_stack_has(SLOTS))]);
      return 0n;
    };
    g.work = work;
    g.invokeEntryPoint(3, 4);
    assert.deepEqual(g.said.slice(1), [["answers", answer]], `${calls} calls; the glue's own is not asked`);
  }
});

/** `stackUse` alone, in a thread that has begun; `g.counts`: how often it counted. */
const use = () => { const g = thread("", { counts: 0 }), u = vm.runInContext(`(${worker({}).LeanStack.stackUse})()`.replace("const count = () => {", "$& counts++;"), g); u.start(); return { g, u, at: (kib) => { g.linear = (1 << 20) - kib * KIB; } }; };

test("the calls are counted only when the estimate is more than the limit", () => {
  const { g, u, at } = use();
  at(5);
  for (let i = 0; i < 10; i++) assert.ok(u.atMost(600 * KIB) <= 600 * KIB);
  assert.equal(g.counts, 0);
  at(100);
  const said = g.deep(500, () => u.atMost(600 * KIB));
  assert.equal(g.counts, 1);
  assert.ok(said >= 500 * FRAME && said < 520 * FRAME, String(said));
});

test("each question adds to the estimate: calls that leave the other stack as it is are found", () => {
  const { g, u } = use();
  for (let i = 0; i < 150; i++) u.atMost(600 * KIB);
  assert.equal(g.counts, 1);
});

test("a level keeps its estimate for when what is above it has returned", () => {
  const { g, u, at } = use();
  at(5); u.atMost(600 * KIB);
  at(100); g.deep(2000, () => u.atMost(600 * KIB));
  at(5);
  const said = u.atMost(600 * KIB);
  assert.ok(said >= 100 * KIB && said < 200 * KIB, String(said));
  assert.equal(g.counts, 1);
});

test("a count that finds more than was estimated holds for the levels below too", () => {
  const { g, u, at } = use(), calls = 1400, limit = 420 * KIB;
  at(10); u.atMost(limit);
  at(11); while (g.counts === 0) g.deep(calls + 100, () => u.atMost(limit));
  at(10);
  assert.ok(g.deep(calls, () => u.atMost(limit)) >= calls * FRAME);
});

test("and one that finds fewer: a level below cannot use more than all of them", () => {
  const { g, u, at } = use();
  at(25); u.atMost(600 * KIB);
  at(40); g.deep(100, () => u.atMost(600 * KIB));
  at(25);
  assert.ok(u.atMost(600 * KIB) < 100 * KIB);
  assert.equal(g.counts, 1);
});

const manifest = new URL("../client/public/runtime/runtime-manifest.json", import.meta.url), glue = fs.existsSync(manifest) && new URL(`../client/public${JSON.parse(fs.readFileSync(manifest, "utf8")).files["lean.js"].chunks[0].url}`, import.meta.url);
test("the runtime's glue has these functions, for all to see, and starts a thread as is done here", { skip: glue && fs.existsSync(glue) ? false : "no runtime in client/public" }, () => {
  const text = fs.readFileSync(glue, "utf8");
  for (const name of ["lean_wasm_engine_stack_has", "invokeEntryPoint", "getWasmTableEntry", "keepRuntimeAlive"]) assert.match(text, new RegExp(`(var |function )${name}\\b`), name);
  assert.ok(text.includes("var invokeEntryPoint=(ptr,arg)=>{runtimeKeepaliveCounter=0;var result=(a1=>Number(getWasmTableEntry(ptr).call(null,BigInt(a1))))(arg);(function(result){if(keepRuntimeAlive()){EXITSTATUS=result;return}__emscripten_thread_exit(result)})(result)};"), "invokeEntryPoint is another: read it, and scripts/lean-worker-stack.js");
  assert.ok(text.includes("}catch(ex){if(runtimeInitialized)__emscripten_thread_crashed();throw ex}"), "a thread's error is handled in another way");
  for (const name of ["__emscripten_thread_exit", "__emscripten_thread_crashed", "_emscripten_stack_get_current", "EXITSTATUS", "runtimeInitialized", "runtimeKeepaliveCounter"]) assert.match(text, new RegExp(`(var |,)${name}\\b`), name);
});
