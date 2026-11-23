// Run: node --import ./client/src/wasm/ts-resolve-hook.mjs client/src/wasm/stack-limit-note.test.ts
// Lean's engine-stack guard errors (the command was not checked) carry QED64's note, STACK_LIMIT_NOTE unchanged
// (user, 2026-11-23: "keep the default stack-limit note for players"), wherever the page reads Lean's messages:
// a publishDiagnostics (editor markers, the InfoView's fallback, the typewriter's interim list), an array reply
// (Lean.Widget.getInteractiveDiagnostics: the InfoView's messages) and a Game.getProofState reply (each step's
// `diags` and `diagnostics`). Other diagnostics are untouched, and so is the verdict: severity, range, counts,
// `completed` and `completedWithWarnings` stay. The helpers are qed64/embed's own (EMBEDDING §7.10).
import assert from "node:assert";
import { STACK_LIMIT_NOTE, isStackLimitDiagnostic } from "qed64/embed";
import { GameTranslation, withStackLimitNotes } from "./game-translation.ts";

const NOTE = `\n\n${STACK_LIMIT_NOTE}`;
const range = (line: number) => ({ start: { line, character: 2 }, end: { line, character: 9 } });
// Lean's words (kernel patch 0036; the elaborator's and the kernel's guard), and the 0044 code.
const ELAB = "maximum recursion depth has been reached: the WebAssembly runtime's stack is exhausted (use a smaller proof)";
const KERNEL = "(kernel) the WebAssembly engine's stack is exhausted: deep recursion";
const CODE = "wasm.stackExhausted";
// Desktop Lean's own limit, with the same first words: not the guard.
const MAXREC = "maximum recursion depth has been reached\nuse `set_option maxRecDepth <num>` to increase limit";

const stackErr = { range: range(3), severity: 1, source: "Lean 4", message: ELAB };
const kernelErr = { range: range(4), severity: 1, message: `failed to synthesize\n  Decidable p\n${KERNEL}` };
const codeOnly = { range: range(5), severity: 1, code: CODE, message: "some reworded text" };
const maxRec = { range: range(6), severity: 1, message: MAXREC };
const plainErr = { range: range(7), severity: 1, message: "unsolved goals\nn : ℕ\n⊢ n + 0 = n" };
const quoting = { range: range(8), severity: 3, message: `"${ELAB}"` }; // an #eval printing the words: an info
// Lean.Widget.getInteractiveDiagnostics / getProofState: TaggedText, the words inside an expr embed.
const tagged = (words: string) => ({ tag: [{ expr: { text: words } }, { text: "" }] });
const iStack = { range: range(3), severity: 1, message: { append: [{ text: "Tactic `simp` failed with a nested error:\n" }, tagged(ELAB)] } };
const iPlain = { range: range(7), severity: 1, message: { append: [{ text: "unsolved goals" }, tagged("n + 0 = n")] } };
const iWarn = { range: range(2), severity: 2, message: { text: "declaration uses 'sorry'" } };
const iBare = { range: range(4), severity: 1, message: tagged(KERNEL) }; // no `append` of its own

const errors = (ds: { severity?: number }[]) => ds.filter((d) => d.severity === 1).length;
let n = 0;
const it = (name: string, fn: () => void | Promise<void>) => Promise.resolve(fn()).then(() => { n += 1; console.log(`ok - ${name}`); });

await it("publishDiagnostics: each guard error gains the note; others, severity, range and count stay", () => {
  const ds = [stackErr, kernelErr, codeOnly, maxRec, plainErr, quoting];
  const msg = { jsonrpc: "2.0" as const, method: "textDocument/publishDiagnostics", params: { uri: "file:///levels/W__1.lean", version: 4, diagnostics: ds } };
  const out = withStackLimitNotes(msg, false);
  const got = out.params.diagnostics;
  assert.equal(got.length, ds.length);
  assert.equal(got[0].message, ELAB + NOTE);
  assert.equal(got[1].message, kernelErr.message + NOTE, "nested in another error");
  assert.equal(got[2].message, "some reworded text" + NOTE, "the 0044 code decides without the words");
  for (const i of [3, 4, 5]) assert.equal(got[i], ds[i], "maxRecDepth, an ordinary error, an info quoting the words: the same objects");
  got.forEach((d: any, i: number) => { assert.equal(d.severity, ds[i].severity); assert.equal(d.range, ds[i].range); });
  assert.equal(got[2].code, CODE);
  assert.equal(errors(got), errors(ds));
  assert.equal(out.params.uri, msg.params.uri);
  assert.equal(out.params.version, 4);
  assert.equal(msg.params.diagnostics[0].message, ELAB, "the input is not mutated");
  assert.equal(withStackLimitNotes(out, false), out, "a second pass changes nothing");
  const clean = { ...msg, params: { ...msg.params, diagnostics: [maxRec, plainErr] } };
  assert.equal(withStackLimitNotes(clean, false), clean, "nothing to note: the message itself");
});

await it("an array reply (getInteractiveDiagnostics): the note is a text node after Lean's words", () => {
  const reply = { jsonrpc: "2.0" as const, id: 12, result: [iWarn, iStack, iPlain, iBare] };
  const out = withStackLimitNotes(reply, false);
  assert.deepEqual(out.result[1].message, { append: [...iStack.message.append, { text: NOTE }] });
  assert.deepEqual(out.result[3].message, { append: [iBare.message, { text: NOTE }] });
  assert.equal(out.result[0], iWarn);
  assert.equal(out.result[2], iPlain);
  assert.ok(isStackLimitDiagnostic(out.result[1]) && out.result[1].severity === 1, "still an error: the verdict counts it");
  assert.equal(errors(out.result), errors(reply.result));
  assert.equal(withStackLimitNotes(out, false), out);
  // Replies that hold no error (completion items, hints, a null): untouched.
  for (const r of [[{ label: ELAB }], { goals: [] }, null, []]) {
    const m = { jsonrpc: "2.0" as const, id: 13, result: r };
    assert.equal(withStackLimitNotes(m, false), m);
  }
  const err = { jsonrpc: "2.0" as const, id: 14, error: { code: -32603, message: ELAB } };
  assert.equal(withStackLimitNotes(err, true), err);
});

const proofState = () => ({
  steps: [
    { goals: [], command: "", diags: [], line: 0, character: 0 },
    { goals: [{ goal: { type: tagged("p"), mvarId: "m" }, hints: [] }], command: "intro h", diags: [iWarn], line: 1, character: 7 },
    { goals: [{ goal: { type: tagged("q"), mvarId: "m2" }, hints: [] }], command: "decide", diags: [iStack, iPlain], line: 2, character: 6 },
  ],
  diagnostics: [iBare],
  completed: false, completedWithWarnings: false, lastPos: 2,
});

await it("a Game.getProofState reply: each step's diags and the diagnostics; the verdict fields stay", () => {
  const state = proofState();
  const reply = { jsonrpc: "2.0" as const, id: 21, result: state };
  const out = withStackLimitNotes(reply, true);
  const r = out.result;
  assert.deepEqual(r.steps[2].diags[0].message, { append: [...iStack.message.append, { text: NOTE }] });
  assert.equal(r.steps[2].diags[1], iPlain);
  assert.deepEqual(r.diagnostics[0].message, { append: [iBare.message, { text: NOTE }] });
  assert.equal(r.steps[0], state.steps[0], "steps without a guard error are the same objects");
  assert.equal(r.steps[1], state.steps[1]);
  assert.equal(r.steps[2].goals, state.steps[2].goals, "the goals (and so their RPC references) are untouched");
  assert.deepEqual([r.completed, r.completedWithWarnings, r.lastPos], [false, false, 2]);
  r.steps.forEach((s: any, i: number) => {
    assert.equal(s.diags.length, state.steps[i].diags.length);
    assert.equal(errors(s.diags), errors(state.steps[i].diags), "the last step still has errors: lastStepHasErrors is unchanged");
    assert.equal(s.command, state.steps[i].command);
  });
  assert.equal(errors(r.diagnostics), 1);
  assert.equal(state.steps[2].diags[0], iStack, "the input is not mutated");
  assert.equal(withStackLimitNotes(out, true), out);
  assert.equal(withStackLimitNotes(reply, false), reply, "an object reply of any other method is left alone");
  const done = { jsonrpc: "2.0" as const, id: 22, result: { ...proofState(), steps: [proofState().steps[1]], diagnostics: [], completed: true } };
  assert.equal(withStackLimitNotes(done, true), done, "a proof state with no guard error is the reply itself");
});

await it("wired into GameTranslation: publish, getInteractiveDiagnostics and getProofState reach the client noted and shifted", async () => {
  const upstream = new MessageChannel();
  const gt = new GameTranslation({ gameName: "G", levelData: () => ({ module: "Game.Levels.W.L1" }) });
  gt.attachServer(upstream.port1);
  const toWorker: any[] = [], toClient: any[] = [];
  upstream.port2.onmessage = (e) => toWorker.push(e.data);
  gt.clientPort.onmessage = (e) => toClient.push(e.data);
  upstream.port2.start?.(); gt.clientPort.start?.();
  const until = async (what: string, ready: () => boolean) => {
    const deadline = Date.now() + 30_000;
    while (!ready()) { if (Date.now() > deadline) throw new Error(`30 s waiting for ${what}`); await new Promise((r) => setTimeout(r, 2)); }
  };
  const uri = "file:///levels/W__1.lean";
  gt.clientPort.postMessage({ jsonrpc: "2.0", method: "textDocument/didOpen", params: { textDocument: { uri, languageId: "lean4", version: 1, text: "decide" } } });
  const call = (id: number, method: string) => gt.clientPort.postMessage({ jsonrpc: "2.0", id, method: "$/lean/rpc/call", params: { method, sessionId: "s", textDocument: { uri }, position: { line: 0, character: 0 }, params: {} } });
  call(31, "Game.getProofState"); call(32, "Lean.Widget.getInteractiveDiagnostics"); call(33, "Game.getInteractiveGoals");
  await until("the three calls", () => toWorker.filter((m) => m.id !== undefined).length === 3);
  const worker = (line: number) => ({ start: { line: line + 2, character: 0 }, end: { line: line + 2, character: 4 } });
  upstream.port2.postMessage({ jsonrpc: "2.0", method: "textDocument/publishDiagnostics", params: { uri: "file:///game/Metadata.lean", diagnostics: [{ range: worker(0), severity: 1, message: ELAB }, { range: worker(1), severity: 1, message: MAXREC }] } });
  upstream.port2.postMessage({ jsonrpc: "2.0", id: 31, result: { ...proofState(), steps: proofState().steps.map((s) => ({ ...s, diags: s.diags.map((d) => ({ ...d, range: worker(d.range.start.line) })) })) } });
  upstream.port2.postMessage({ jsonrpc: "2.0", id: 32, result: [{ ...iStack, range: worker(0) }] });
  upstream.port2.postMessage({ jsonrpc: "2.0", id: 33, result: { goals: [{ type: tagged(ELAB) }] } });
  await until("four messages", () => toClient.length === 4);
  const [pub, ps, ids, goals] = [toClient.find((m) => m.method), ...[31, 32, 33].map((id) => toClient.find((m) => m.id === id))];
  assert.equal(pub.params.uri, uri);
  assert.equal(pub.params.diagnostics[0].message, ELAB + NOTE);
  assert.equal(pub.params.diagnostics[0].range.start.line, 0, "shifted back to the player's lines");
  assert.equal(pub.params.diagnostics[1].message, MAXREC);
  assert.deepEqual(ps.result.steps[2].diags[0].message.append.at(-1), { text: NOTE });
  assert.equal(ps.result.steps[2].diags[0].range.start.line, 3);
  assert.equal(ps.result.steps[2].diags[0].severity, 1);
  assert.deepEqual(ids.result[0].message.append.at(-1), { text: NOTE });
  assert.deepEqual(goals.result, { goals: [{ type: tagged(ELAB) }] }, "goals are no diagnostics, whatever their words");
  upstream.port1.close(); upstream.port2.close(); gt.clientPort.close();
});

console.log(`stack-limit-note: ${n}/${n} passed`);
