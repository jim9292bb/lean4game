// Run: node scripts/bundle-levels.test.mjs
// A game's bundle has game.json and every level's file as they are, and a level's recorded
// first state only when it was recorded for that very file and this Lean release. The tracked
// record of the Linear Algebra Game is up to date, and what it holds needs no Lean to show.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { FIRST_STATES, bundleOf, gameDirs, leanRelease, levelDigest } from "./bundle-levels.mjs";

test("game.json and the levels as they are; a recorded state for that file and release alone", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bundle-"));
  t.after(() => fs.rmSync(dir, { recursive: true }));
  const put = (name, v) => { const text = JSON.stringify(v); fs.mkdirSync(path.join(dir, "g/o/G"), { recursive: true }); fs.writeFileSync(path.join(dir, "g/o/G", name), text); return levelDigest(text); };
  put("game.json", { worldSize: { W: 2, "A__1": 1 } });
  const one = put("level__W__1.json", { title: "one" }), two = put("level__W__2.json", { title: "two" });
  put("level__A__1__1.json", { title: "a" });
  put("doc__Tactic__rfl.json", {}); put("inventory.json", {});
  assert.deepEqual(gameDirs(dir), [path.join(dir, "g/o/G")]);
  const of = (release) => bundleOf(path.join(dir, "g/o/G"), release);
  const files = { "game.json": { worldSize: { W: 2, "A__1": 1 } }, "level__A__1__1.json": { title: "a" }, "level__W__1.json": { title: "one" }, "level__W__2.json": { title: "two" } };
  assert.deepEqual(of("r"), { bundle: files, stale: [] });
  put(FIRST_STATES, { release: "r", levels: { "level__W__1.json": { level: one, state: { steps: [1] } }, "level__W__2.json": { level: `${two.slice(1)}0`, state: { steps: [2] } } } });
  assert.deepEqual(of("r"), { bundle: { ...files, "level__W__1.json": { title: "one", firstState: { steps: [1] } } }, stale: ["level__W__2.json"] });
  assert.deepEqual(of("another"), { bundle: files, stale: ["level__W__1.json", "level__W__2.json"] });
});

test("the Linear Algebra Game's record: every level, this release, text alone", () => {
  const dir = new URL("../client/public/data/g/ZRTMRH/LinearAlgebraGame/", import.meta.url).pathname, { bundle, stale } = bundleOf(dir);
  assert.deepEqual(stale, [], "a level or the Lean release has changed: record them again, scripts/e2e/record-first-states.mjs");
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir, FIRST_STATES), "utf8")).release, leanRelease());
  const levels = Object.entries(bundle).filter(([name]) => name !== "game.json");
  assert.equal(levels.length, 43);
  for (const [name, { firstState: s }] of levels) {
    assert.equal(s?.steps.length, 1, name);
    assert.ok(s.steps[0].goals.length && !s.completed, name);
    assert.doesNotMatch(JSON.stringify(s), /"(tag|ctx|mvarId|fvarIds|p)":|_uniq|hygCtx/, name);
  }
});
