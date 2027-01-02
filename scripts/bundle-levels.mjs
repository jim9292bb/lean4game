#!/usr/bin/env node
// A game's page needs game.json and every level file before Lean starts, 44 files for the
// Linear Algebra Game: over HTTP/1.1 they hold the browser's six connections while the
// runtime and the snapshot wait, and they repeat one another (the inventory), so that one
// file is an eighth of their size. This writes that file, data/<id>/bundle.json, by name:
//   { "game.json": …, "level__<World>__<n>.json": … }
// The files themselves stay, for a page that has no bundle and for the offline cache.
//
// A level also gets `firstState` where there is one: what Lean says of it before the first
// step (client/public/data/<id>/first-states.json, recorded from the site itself by
// scripts/e2e/record-first-states.mjs), which the page shows until Lean has said it there.
// It is left out when the level's file is not the one it was recorded for, or the Lean
// release is not.
//
// Runs on the built tree: node scripts/bundle-levels.mjs [client/dist]
import { createHash } from "node:crypto";
import { existsSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(fileURLToPath(new URL("..", import.meta.url)));
export const FIRST_STATES = "first-states.json";
export const leanRelease = () => JSON.parse(readFileSync(join(root, "wasm/lean4-wasm64-release.json"), "utf8")).id;
export const levelDigest = (text) => createHash("sha256").update(text).digest("hex").slice(0, 16);

/** The bundle of the game in `dir`, and the levels whose recorded state is out of date. */
export function bundleOf(dir, release = leanRelease()) {
  const read = (name) => readFileSync(join(dir, name), "utf8"), file = join(dir, FIRST_STATES);
  const recorded = existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : null, stale = [];
  const bundle = { "game.json": JSON.parse(read("game.json")) };
  for (const name of readdirSync(dir).filter((f) => /^level__.+__\d+\.json$/.test(f)).sort()) {
    const text = read(name), first = recorded?.levels[name];
    bundle[name] = JSON.parse(text);
    if (!first) continue;
    if (recorded.release === release && first.level === levelDigest(text)) bundle[name].firstState = first.state;
    else stale.push(name);
  }
  return { bundle, stale };
}

/** The directories of games below `dir`: those with a game.json. */
export const gameDirs = (dir) => (existsSync(join(dir, "game.json")) ? [dir]
  : readdirSync(dir, { withFileTypes: true }).filter((e) => e.isDirectory()).flatMap((e) => gameDirs(join(dir, e.name))));

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const dist = resolve(process.argv[2] ?? join(root, "client/dist"));
  for (const dir of gameDirs(join(dist, "data"))) {
    const { bundle, stale } = bundleOf(dir), names = Object.keys(bundle), out = join(dir, "bundle.json");
    writeFileSync(out, JSON.stringify(bundle));
    const first = names.filter((n) => bundle[n].firstState).length;
    console.log(`bundle-levels: ${out.slice(dirname(dist).length + 1)}: ${names.length - 1} levels${first ? `, ${first} with the state Lean starts from` : ""}`);
    if (stale.length) console.warn(`bundle-levels: ${stale.length} recorded states are of another level file or Lean release and are left out (scripts/e2e/record-first-states.mjs records them): ${stale.slice(0, 5).join(", ")}${stale.length > 5 ? ", …" : ""}`);
  }
}
