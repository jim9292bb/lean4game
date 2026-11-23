// node --test scripts/sweep/sweep-lib.test.mjs — the pure parts of the sweep (sweep-lib.mjs).
import test from "node:test";
import assert from "node:assert/strict";
import {
  buildDocument, parseMessages, assignMessages, verdictOf, classify, sameMessages, readProbeRun, readNativeRun,
  readDocument, firstProblem, CONTROL_PROOF,
} from "./sweep-lib.mjs";

const PRE = "set_option Elab.async true ";
const doc = () => buildDocument({ header: "import Game import GameServer.Runner ", pre: PRE, gameName: "MyGame", levels: [
  { world: "W", level: 1, proof: "rw [h]\nrw [g]" },
  { world: "W", level: 2, proof: "intro x\napply x" },
] });
const msg = (severity, line, text, column = 0) => JSON.stringify({ severity, pos: { line, column }, endPos: { line, column: column + 1 }, data: text, fileName: "f.lean" });

test("the document is the browser's shape: header, prelude + Runner on line 2, the proof at column 0, then the control", () => {
  const { text, map } = doc();
  assert.equal(text, [
    "import Game import GameServer.Runner ",
    `${PRE}Runner "MyGame" "W" 1 (difficulty := 0) (inventory := []) := by`,
    "rw [h]", "rw [g]",
    `Runner "MyGame" "W" 2 (difficulty := 0) (inventory := []) := by`,
    "intro x", "apply x",
    `Runner "MyGame" "W" 1 (difficulty := 0) (inventory := []) := by`,
    CONTROL_PROOF, "",
  ].join("\n"));
  assert.deepEqual(map, [
    { world: "W", level: 1, control: false, start: 2, end: 4 },
    { world: "W", level: 2, control: false, start: 5, end: 7 },
    { world: "W", level: 1, control: true, start: 8, end: 9 },
  ]);
});

test("messages are read from either side's output and go to levels by line", () => {
  const native = [msg("error", 6, "unsolved goals"), "not json", msg("information", 1, "header info"), msg("error", 9, "Unknown identifier `this_is_not_a_proof_of_the_goal`", 6)].join("\n");
  const wasm = native.split("\n").map((l) => `[lean:stdout] ${l}`).join("\n") + "\ncompile: tag=0 elapsed=12ms errors=2";
  const a = parseMessages(native), b = parseMessages(wasm, "[lean:stdout] ");
  assert.deepEqual(a, b);
  assert.equal(a.length, 3);
  const { byEntry, outside } = assignMessages(a, doc().map);
  assert.deepEqual(byEntry[0], []);
  assert.deepEqual(byEntry[1], [{ severity: "error", line: 1, column: 0, text: "unsolved goals" }]);
  assert.equal(byEntry[2][0].line, 1);
  assert.deepEqual(outside.map((m) => m.text), ["header info"]);
});

test("verdicts: runtime > error > sorry > warning > pass; information messages do not count", () => {
  const m = (severity, text) => ({ severity, line: 1, column: 0, text });
  assert.equal(verdictOf([]), "pass");
  assert.equal(verdictOf([m("information", "x")]), "pass");
  assert.equal(verdictOf([m("warning", "this tactic is never executed")]), "warning");
  assert.equal(verdictOf([m("warning", "declaration uses `sorry`"), m("warning", "x")]), "sorry");
  assert.equal(verdictOf([m("warning", "declaration uses 'sorry'")]), "sorry");
  assert.equal(verdictOf([m("error", "unsolved goals"), m("warning", "declaration uses `sorry`")]), "error");
  assert.equal(verdictOf([m("error", "maximum recursion depth has been reached")]), "error");
  assert.equal(verdictOf([m("error", "unsolved goals"), m("error", "the WebAssembly engine's stack is exhausted")]), "runtime");
  assert.equal(verdictOf([m("error", "(kernel) deep recursion detected")]), "runtime");
  // a warning that quotes the words is no runtime error
  assert.equal(verdictOf([m("warning", "the WebAssembly runtime's stack is exhausted")]), "warning");
});

test("classes", () => {
  assert.equal(classify("pass", "pass"), "pass");
  assert.equal(classify("warning", "warning"), "w");
  assert.equal(classify("pass", "error"), "a");
  assert.equal(classify("pass", "warning"), "a");
  assert.equal(classify("warning", "sorry"), "a");
  assert.equal(classify("error", "error"), "b");
  assert.equal(classify("sorry", "error"), "b");
  assert.equal(classify("pass", "runtime"), "c");
  assert.equal(classify("runtime", "harness"), "c");
  assert.equal(classify("error", "pass"), "d");
  assert.equal(classify("warning", "pass"), "d");
  assert.equal(classify("pass", "harness"), "x");
  assert.equal(classify("pass", null), "x");
});

test("same messages ignores order, not text or place", () => {
  const a = [{ severity: "error", line: 1, column: 2, text: "x" }, { severity: "warning", line: 3, column: 0, text: "y" }];
  assert.ok(sameMessages(a, [a[1], a[0]]));
  assert.ok(!sameMessages(a, [a[0]]));
  assert.ok(!sameMessages(a, [a[0], { ...a[1], column: 1 }]));
});

test("a snapshot-probe run: a finished compile is a result, FAIL or not; an abort is runtime; no compile is harness", () => {
  const head = "== load snapshot: x.snap ==\nload: tag=0\n== compile the probe against the seeded environment ==\n";
  const done = readProbeRun(`${head}[lean:stdout] ${msg("error", 3, "e")}\ncompile: tag=0 elapsed=900ms errors=1\n`, "SNAPSHOT PROBE FAIL: probe compile failed", 1);
  assert.equal(done.runtime, null); assert.equal(done.harness, null); assert.equal(done.ms, 900); assert.equal(done.messages.length, 1);
  const over = readProbeRun(`${head}compile: tag=0 elapsed=9000ms errors=0\n`, "SNAPSHOT PROBE FAIL: probe compiled in 9000ms > 10ms budget", 1);
  assert.equal(over.runtime, null);
  const abort = readProbeRun(head, "ABORT: RuntimeError: unreachable", 3);
  assert.match(abort.runtime, /exit 3: ABORT/);
  const watchdog = readProbeRun(head, "SNAPSHOT PROBE FAIL: watchdog: no verdict within 1 ms", null);
  assert.match(watchdog.runtime, /watchdog/);
  const noLoad = readProbeRun("== load snapshot: x.snap ==\n", "SNAPSHOT PROBE FAIL: snapshot load reported failure", 1);
  assert.equal(noLoad.runtime, null); assert.match(noLoad.harness, /load reported failure/);
});

test("a native run: exit 0/1 is a result, 125-127 harness, a signal runtime", () => {
  assert.equal(readNativeRun(msg("error", 3, "e"), "", 1).runtime, null);
  assert.match(readNativeRun("", "Stack overflow detected. Aborting.", 134).runtime, /134: Stack overflow/);
  assert.match(readNativeRun("", "", 137).runtime, /killed/);
  assert.match(readNativeRun("", "Unable to find image", 125).harness, /125/);
});

test("a document: problems send its levels to solo runs", () => {
  const { map } = doc();
  const control = { severity: "error", line: 9, column: 6, text: "Unknown identifier `this_is_not_a_proof_of_the_goal`" };
  assert.equal(readDocument({ messages: [control] }, map).problem, null);
  assert.equal(readDocument({ messages: [] }, map).problem, "the control did not fail");
  assert.match(readDocument({ messages: [control, { severity: "error", line: 1, column: 0, text: "unknown module" }] }, map).problem, /outside/);
  assert.equal(readDocument({ messages: [control, { severity: "information", line: 1, column: 0, text: "fine" }] }, map).problem, null);
  assert.match(readDocument({ messages: [control], runtime: "exit 3" }, map).problem, /^runtime/);
});

test("the first problem names its proof line", () => {
  const { text, map } = doc();
  const lines = text.split("\n");
  const p = firstProblem([{ severity: "warning", line: 2, column: 0, text: "w" }, { severity: "error", line: 1, column: 0, text: "e" }], lines, map[1].start);
  assert.deepEqual(p, { severity: "error", line: 1, column: 0, text: "e", source: "intro x" });
  assert.equal(firstProblem([{ severity: "information", line: 1, column: 0, text: "i" }], lines, 2), null);
});
