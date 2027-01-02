// Run: node --import ./client/src/wasm/ts-resolve-hook.mjs client/src/store/world-tree-atoms.test.ts
// The world map's state, from the real atoms, for the Linear Algebra Game's
// five worlds. Measured on the live site 2027-01-02 with the default rules: the
// finished tutorial opened no world (the map asked whether the world itself was
// done, not the one before it), and a world turned green one level early (the
// introduction counted as a level and the last level did not).
import assert from "node:assert";
import { QueryClient } from "@tanstack/query-core";
import { createStore } from "jotai";
import type { GameProgress } from "./progress-types";

const GAME = "g/ZRTMRH/LinearAlgebraGame";
const worldSize: Record<string, number> = { TutorialWorld: 10, VectorSpaceWorld: 5, LinearIndependenceSpanWorld: 9, LinearMapsWorld: 11, InnerProductWorld: 8 };
const edges = [["TutorialWorld", "VectorSpaceWorld"], ["VectorSpaceWorld", "LinearIndependenceSpanWorld"], ["LinearIndependenceSpanWorld", "LinearMapsWorld"], ["LinearIndependenceSpanWorld", "InnerProductWorld"]];
const worlds = Object.keys(worldSize);

// What the atoms read: the page's address and the saved progress.
const saved = new Map<string, string>();
const g = globalThis as any;
g.localStorage = { getItem: (k: string) => saved.get(k) ?? null, setItem: (k: string, v: string) => void saved.set(k, v), removeItem: (k: string) => void saved.delete(k) };
g.window = Object.assign(new EventTarget(), { location: { origin: "http://localhost", pathname: "/", search: "", hash: `#/${GAME}` }, localStorage: g.localStorage });
g.fetch = () => new Promise(() => {}); // nothing is fetched here
console.debug = () => {};

const { progressAtom } = await import("./progress-atoms");
const { queryClientAtom } = await import("jotai-tanstack-query");
const map = await import("./world-tree-atoms");

/** The map once the levels `done(world, level)` are completed. */
function mapOf(done: (world: string, level: number) => boolean, info: unknown = { worldSize, worlds: { nodes: {}, edges } }) {
  const store = createStore();
  const client = new QueryClient({ defaultOptions: { queries: { staleTime: Infinity, retry: false } } });
  store.set(queryClientAtom, client);
  if (info) client.setQueryData(["gameInfo", GAME], info);
  const level = { code: "", selections: [], help: [] };
  const data = Object.fromEntries(worlds.map((w) => [w, { readIntro: false, ...Object.fromEntries(Array.from({ length: worldSize[w] }, (_, i) => [i + 1, { ...level, completed: done(w, i + 1) }])) }]));
  store.set(progressAtom, { inventory: [], difficulty: 2, readIntro: true, data } as unknown as GameProgress);
  const all = <T>(f: (w: string) => T) => Object.fromEntries(worlds.map((w) => [w, f(w)]));
  return {
    open: worlds.filter((w) => store.get(map.worldDependenciesCompletedAtomFamily(w))),
    green: worlds.filter((w) => store.get(map.worldCompletedAtom(w))),
    next: all((w) => store.get(map.firstIncompleteLevelAtomFamily(w))) as Record<string, number>,
  };
}
const before: Record<string, string[]> = Object.fromEntries(worlds.map((w) => [w, edges.filter((e) => e[1] === w).map((e) => e[0])]));

let n = 0;
const it = (name: string, fn: () => void) => { fn(); n += 1; console.log(`ok - ${name}`); };

it("the finished tutorial opens the next world, and only that one (the measured bug)", () => {
  const m = mapOf((w) => w === "TutorialWorld");
  assert.deepEqual(m.green, ["TutorialWorld"]);
  assert.deepEqual(m.open, ["TutorialWorld", "VectorSpaceWorld"]);
});
it("every level done but one: that world is not green, opens nothing, and its centre leads to that level", () => {
  for (const w of worlds) for (let l = 1; l <= worldSize[w]; l++) {
    const m = mapOf((w2, l2) => w2 !== w || l2 !== l);
    assert.deepEqual(m.green, worlds.filter((x) => x !== w), `${w} ${l}`);
    assert.deepEqual(m.open, worlds.filter((x) => !before[x].includes(w)), `${w} ${l}`);
    assert.equal(m.next[w], l === 1 ? 0 : l, `${w} ${l}`); // level 1 by way of the introduction
  }
});
it("the game played in order: a world opens with the last level of the one before it", () => {
  const order = worlds.flatMap((w) => Array.from({ length: worldSize[w] }, (_, i) => `${w}:${i + 1}`));
  for (let k = 0; k <= order.length; k++) {
    const done = new Set(order.slice(0, k));
    const m = mapOf((w, l) => done.has(`${w}:${l}`));
    const green = worlds.filter((w) => done.has(`${w}:${worldSize[w]}`));
    assert.deepEqual(m.green, green, `${k} levels`);
    assert.deepEqual(m.open, worlds.filter((w) => before[w].every((b) => green.includes(b))), `${k} levels`);
  }
});
it("nothing is green while the game's own data is not there", () => {
  assert.deepEqual(mapOf(() => true, null).green, []);
});
console.log(`world-tree-atoms: ${n}/${n} passed`);
