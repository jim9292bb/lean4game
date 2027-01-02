// Run: node --import ./client/src/wasm/ts-resolve-hook.mjs client/src/components/infoview/proof-requests.test.ts
// Which replies to proof-state requests the pane shows. Measured 2027-01-02: LinearIndependenceSpanWorld 9 of the Linear
// Algebra Game, opened with its whole proof saved, took 44 s on the live site and did not show within 100 s on a slower
// machine: the pane asked again every 4 s, each answer took longer, and each was dropped for the question after it.
import assert from "node:assert";
import { readFileSync } from "node:fs";
import { ProofRequests } from "./proof-requests";

let n = 0;
const it = (name: string, fn: () => void) => { fn(); n += 1; console.log(`ok - ${name}`); };

it("asked again every 4 s with answers that take 6 s: the first answer is shown (the measured bug)", () => {
  const r = new ProofRequests();
  const first = r.ask(false), second = r.ask(true);
  assert.equal(r.show(first), true);
  assert.equal(r.show(second), true, "and the newer one replaces it");
});
it("an older answer never replaces a newer one", () => {
  const r = new ProofRequests();
  const a = r.ask(false), b = r.ask(true), c = r.ask(true);
  assert.equal(r.show(b), true);
  assert.equal(r.show(a), false);
  assert.equal(r.show(c), true);
});
it("a request for a changed text makes every earlier answer useless, before and after its own", () => {
  const r = new ProofRequests();
  const a = r.ask(false), b = r.ask(true), c = r.ask(false);
  assert.equal(r.show(b), false);
  assert.equal(r.show(c), true);
  assert.equal(r.show(a), false);
});
it("the answer to the newest request is always shown (game-translation.ts noteProofState releases the others then)", () => {
  const r = new ProofRequests();
  for (const again of [false, true, false, true, true, false]) { const k = r.ask(again); assert.equal(r.show(k), true); }
});
it("only the panes' own retries ask again, and only while the session is the same", () => {
  const main = readFileSync(new URL("./main.tsx", import.meta.url), "utf8");
  assert.equal(main.match(/const again = asked\.current\?\.rpcSess === rpcSess && asked\.current\.tick !== retryTick/g)?.length, 2);
  assert.equal(main.match(/loadGoals\([^\n]*, again\)/g)?.length, 2);
});
console.log(`proof-requests: ${n}/${n} passed`);
