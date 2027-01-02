#!/usr/bin/env node
// What Lean says of every level of a game before the first step, as the page gets it, for
// scripts/bundle-levels.mjs: client/public/data/<id>/first-states.json.
//   node scripts/e2e/record-first-states.mjs <site> <snapshot> [--check]
// <site>: this tree's build, served (scripts/serve-dist.mjs); <snapshot>: the game's, as in
// wasm/catalog.json. --check writes nothing and says which levels differ from the file.
import { readFileSync, writeFileSync } from "node:fs";
import os from "node:os";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { FIRST_STATES, leanRelease, levelDigest } from "../bundle-levels.mjs";
import { ANSWER_MS, gameOf, openLevel } from "./lean-page.mjs";

/** Text alone: what a tag refers to lives in the Lean that made it. */
const plain = (t) => ("text" in t ? t.text : "append" in t ? t.append.map(plain).join("") : plain(t.tag[1]));
const code = (t) => t && { text: plain(t) };
const hypothesis = ({ fvarIds, type, val, ...h }) => ({ ...h, type: code(type), ...(val ? { val: code(val) } : {}) });
/** Of a hint's variables, those its text names. */
const hint = (h) => ({ ...h, varNames: h.varNames.filter(([name]) => h.rawText.includes(`«{${name}}»`)) });
const goal = ({ ctx, mvarId, hyps, type, ...g }) => ({ ...g, hyps: hyps.map(hypothesis), type: code(type) });
/** A proof state before the first step as a page without that Lean can show it. */
export const shown = (state) => ({
  steps: state.steps.map((s) => ({ command: s.command, diags: s.diags, goals: s.goals.map((g) => ({ goal: goal(g.goal), hints: g.hints.map(hint) })) })),
  diagnostics: state.diagnostics, completed: state.completed, completedWithWarnings: state.completedWithWarnings,
});

/** Each level's state: the last the page is given once it is quiet, in one visit. */
export async function firstStates(site, game, levels) {
  const url = (l) => `${site.replace(/\/$/, "")}/${game.pathOf(l)}`, states = {};
  let last = null, n = 0;
  const heard = async (m) => {
    const args = m.args();
    if (m.type() !== "log" || args.length !== 1) return;
    const v = await args[0].jsonValue().catch(() => null);
    if (Array.isArray(v?.steps)) { last = v; n++; }
  };
  await openLevel(url(levels[0]), os.tmpdir(), async (page) => {
    for (const l of levels) {
      if (l !== levels[0]) { last = null; await page.goto(url(l)); }
      for (const since = Date.now(); !last; await page.waitForTimeout(20)) if (Date.now() - since > ANSWER_MS) throw new Error(`${l.world}/${l.level}: no state`);
      for (let k = -1; k !== n;) { k = n; await page.waitForTimeout(350); }
      states[`level__${l.world}__${l.level}.json`] = shown(last);
    }
  }, async (context) => { context.on("console", heard); });
  return states;
}

if (process.argv[1]?.endsWith("record-first-states.mjs")) {
  const [site, snapshot] = process.argv.slice(2), game = gameOf(snapshot), check = process.argv.includes("--check");
  if (!site || !game) { console.error("usage: record-first-states.mjs <site> <snapshot> [--check]"); process.exit(2); }
  const dir = new URL(`../../client/public/data/${game.id}/`, import.meta.url).pathname, file = join(dir, FIRST_STATES);
  const { worldSize } = JSON.parse(readFileSync(join(dir, "game.json"), "utf8"));
  const levels = Object.entries(worldSize).flatMap(([world, size]) => Array.from({ length: size }, (_, i) => ({ world, level: i + 1 })));
  const states = await firstStates(site, game, levels);
  // Nothing to show before a first step but one plain state: no step taken, nothing wrong.
  const plainStart = (s) => s.steps.length === 1 && !s.steps[0].command && !s.steps[0].diags.length && !s.diagnostics.length && !s.completed && s.steps[0].goals.length > 0;
  const record = { release: leanRelease(), levels: Object.fromEntries(Object.entries(states).filter(([, s]) => plainStart(s)).map(([name, state]) => [name, { level: levelDigest(readFileSync(join(dir, name), "utf8")), state }])) };
  if (check) {
    const old = JSON.parse(readFileSync(file, "utf8")), names = [...new Set([...Object.keys(old.levels), ...Object.keys(record.levels)])];
    const other = names.filter((name) => !isDeepStrictEqual(old.levels[name], record.levels[name]));
    console.log(`${names.length - other.length} of ${names.length} levels as recorded${other.length ? `; not: ${other.join(", ")}` : ""}${old.release === record.release ? "" : `; the Lean release was ${old.release}`}`);
    process.exit(other.length || old.release !== record.release ? 1 : 0);
  }
  const lines = Object.entries(record.levels).map(([name, l]) => `${JSON.stringify(name)}: ${JSON.stringify(l)}`); // a line for each, for a diff to read
  writeFileSync(file, `{"release": ${JSON.stringify(record.release)}, "levels": {\n${lines.join(",\n")}\n}}\n`);
  console.log(`${Object.keys(record.levels).length} of ${levels.length} levels recorded in ${file}`);
}
