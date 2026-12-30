#!/usr/bin/env node
// Does a site play a game as another one does? What scripts/compare-snapshots.mjs cannot
// see, for it runs Lean alone in Node, with eight times a browser's stack: the page's and
// the editor's requests, the boot, the stack. After a change of what a snapshot holds
// (wasm/DEPLOY.md, "Pruned snapshots"), against the site as it was.
//
//   node scripts/e2e/compare-sites.mjs --origin <url> --against <url> --levels <levels.json> --out <dir> [--game lag] [--only editor|typed|cold]... [--jobs 2]
//
//   editor  What an editor asks at every word of some documents (hover, definition,
//           highlights, completion, goal, signature, code actions and what they resolve
//           to; tokens, symbols, folds, hints of the whole): first a level's proof of each
//           world, then `editor` of scripts/trim-cases.json. Of completions it says only
//           what each site alone offers: a pruned one has fewer names.
//   typed   Every level's proof, typed step by step into the page: its text after each
//           step. A step of several lines ends the level's.
//   cold    Every level's proof as the first document of a new browser: Lean's messages.
//           Code that V8 has not optimized yet takes more stack, so what is near a
//           browser's limit fails here first ("stack is exhausted").
//
// --levels: the levels with a proof of each ([{ world, level, proof }], as
// `scripts/sweep/sweep.mjs extract` writes them). It starts no server; both sites have to
// be up (scripts/serve-dist.mjs, one for each tree). Fresh profiles, --jobs browsers at a
// time; CHROMIUM=<path> for another one than Playwright's. For the 43 levels of lag on four cores: editor 2 minutes, typed 8, cold 10.
// <out>/<part>.<a|b>.json has all that was said, a the other site's. Exit 0 the same, 1
// something differs (each is shown: read them) or a proof ran out of stack, 2 a bad
// argument, 3 it could not measure.
import fs from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";
import { chromium } from "playwright";
import { execFileSync } from "node:child_process";

const PARTS = ["editor", "typed", "cold"], BOOT_MS = 120_000, ANSWER_MS = 60_000;
const usage = (why) => { if (why) console.error(`compare-sites: ${why}`); console.error("usage: compare-sites.mjs --origin <url> --against <url> --levels <levels.json> --out <dir> [--game lag] [--only editor|typed|cold]... [--jobs 2]"); process.exit(2); };
let opt;
try {
  ({ values: opt } = parseArgs({ options: { origin: { type: "string" }, against: { type: "string" }, levels: { type: "string" }, out: { type: "string" }, game: { type: "string", default: "lag" }, only: { type: "string", multiple: true, default: PARTS }, jobs: { type: "string", default: "2" } } }));
} catch (e) { usage(e.message); }
if (!opt.origin || !opt.against || !opt.levels || !opt.out) usage();
if (opt.only.some((p) => !PARTS.includes(p))) usage(`--only ${opt.only}`);
const JOBS = Number(opt.jobs);
if (!Number.isInteger(JOBS) || JOBS < 1) usage(`--jobs ${opt.jobs}`);
const root = new URL("../../", import.meta.url), readJson = (rel) => JSON.parse(fs.readFileSync(new URL(rel, root), "utf8"));
const game = readJson("wasm/catalog.json").games.find((g) => g.snapshot === opt.game);
if (!game) usage(`no catalog game ${opt.game}`);
const sites = { a: opt.against.replace(/\/+$/, ""), b: opt.origin.replace(/\/+$/, "") }, out = path.resolve(opt.out);
fs.mkdirSync(out, { recursive: true });
const keyOf = (l) => `${l.world}/${l.level}`, levels = [...new Map(JSON.parse(fs.readFileSync(opt.levels, "utf8")).filter((l) => l.proof?.trim()).map((l) => [keyOf(l), l])).values()];
const pathOf = ({ world, level }) => `#/g/${game.owner}/${game.game}/world/${world}/level/${level}`;
// The page's own document: the options, then Runner "<game>"; every tactic allowed.
const [, head, gameName] = /^(.*)Runner "([^"]+)"/m.exec(execFileSync(process.execPath, [new URL("scripts/games-manifest.mjs", root).pathname, "--probe", opt.game], { encoding: "utf8" }));
const documentOf = ({ world, level, proof }) => `import Game import GameServer.Runner \n${head}Runner ${JSON.stringify(gameName)} ${JSON.stringify(world)} ${level} (difficulty := 0) (inventory := []) := by\n${proof}`;

// ------------------------------------------------------------ inside the page --

/** Reads along on the page's connection to Lean, and gives the page `compareSites`: Lean's
 * messages about a text, and its answer to a request. */
function listen() {
  const answers = new Map(), post = Worker.prototype.postMessage;
  let worker, protocol, asText, opened = "", version = 0, diagnostics = [], n = 0;
  const heard = (x) => {
    if (typeof x === "string") { if (!x.includes("jsonrpc")) return; try { x = JSON.parse(x); } catch { return; } }
    if (!x || typeof x !== "object") return;
    if (!x.jsonrpc) { heard(x.msg); (x.messages ?? []).forEach(heard); return; }
    if (x.id !== undefined && !x.method && String(x.id).startsWith("compare")) answers.set(x.id, x.error ? { error: x.error } : { result: x.result });
    if (x.method === "textDocument/publishDiagnostics") diagnostics = x.params.diagnostics;
  };
  Worker.prototype.postMessage = function (m, ...rest) {
    if (m?.type === "lsp") {
      if (this !== worker) this.addEventListener("message", (e) => heard(e.data));
      worker = this; protocol = m.protocol; asText = typeof m.msg === "string";
      const text = asText ? m.msg : JSON.stringify(m.msg);
      if (/didOpen|didChange/.test(text)) version = Math.max(version, Number(/"version":(\d+)/.exec(text)?.[1] ?? 0));
      if (/didOpen/.test(text)) opened = /"uri":"([^"]+)"/.exec(text)[1];
    }
    return post.call(this, m, ...rest);
  };
  const say = (m) => post.call(worker, { protocol, type: "lsp", msg: asText ? JSON.stringify(m) : m });
  const ask = async (method, params, ms) => {
    const id = `compare${n++}`, until = performance.now() + ms;
    say({ jsonrpc: "2.0", id, method, params });
    while (!answers.has(id) && performance.now() < until) await new Promise((r) => setTimeout(r, 5));
    const answer = answers.get(id) ?? { error: "no answer" };
    answers.delete(id);
    return answer;
  };
  globalThis.compareSites = {
    get uri() { return opened; }, ask,
    async messages(text, ms) {
      version += 1000;
      say({ jsonrpc: "2.0", method: "textDocument/didChange", params: { textDocument: { uri: opened, version }, contentChanges: [{ text }] } });
      const done = await ask("textDocument/waitForDiagnostics", { uri: opened, version }, ms);
      return done.error ? [["", 1, `no end: ${JSON.stringify(done.error)}`]] : diagnostics.map((d) => [`${d.range.start.line}:${d.range.start.character}`, d.severity, d.message]);
    },
  };
}

/** All that an editor asks about a document, by request and place. */
async function askEverywhere([text, ms]) {
  const L = globalThis.compareSites, textDocument = { uri: L.uri }, got = { messages: await L.messages(text, ms) }, lines = text.split("\n");
  const put = async (key, method, params) => (got[key] = await L.ask(method, { textDocument, ...params }, ms));
  for (const what of ["semanticTokens/full", "documentSymbol", "foldingRange"]) await put(what, `textDocument/${what}`);
  await put("inlayHint", "textDocument/inlayHint", { range: { start: { line: 0, character: 0 }, end: { line: lines.length - 1, character: lines.at(-1).length } } });
  for (const [line, l] of lines.entries()) {
    if (/^(import|set_option|Runner)/.test(l)) continue;
    for (const { index: character, 0: word } of [...l.matchAll(/[^\s()[\],⟨⟩]+/g), { index: l.length, 0: "" }]) {
      const position = { line, character }, at = `${line}:${character} ${word}`;
      if (word) for (const what of ["hover", "definition", "documentHighlight"]) await put(`${what} ${at}`, `textDocument/${what}`, { position });
      if (word.length > 2) { const { result } = await put(`completion ${at}`, "textDocument/completion", { position: { line, character: character + Math.min(word.length, 6) } }); got[`completion ${at}`] = result ? (result.items ?? result).map((i) => i.label).sort() : got[`completion ${at}`]; }
      await put(`goal ${at}`, "$/lean/plainGoal", { position });
      await put(`signatureHelp ${at}`, "textDocument/signatureHelp", { position });
      const { result } = await put(`codeAction ${at}`, "textDocument/codeAction", { range: { start: position, end: position }, context: { diagnostics: [] } });
      for (const action of result ?? []) if (!action.edit && action.data) action.resolved = await L.ask("codeAction/resolve", { ...action }, ms);
    }
  }
  return got;
}

// ---------------------------------------------------------------- the browser --

const interfaceText = () => [...document.querySelectorAll(".typewriter-interface")].map((e) => e.innerText).join("\n");
const goalShown = (page, timeout) => page.waitForFunction(`/Active Goal|Objects:|Assumptions:|Crashed/i.test((${interfaceText})())`, null, { timeout, polling: 50 });

/** A new browser on a level of the site, its goal shown. */
async function visit(site, level, use) {
  const profile = fs.mkdtempSync(path.join(out, "profile-"));
  let context;
  try {
    context = await chromium.launchPersistentContext(profile, { viewport: { width: 1400, height: 1000 }, executablePath: process.env.CHROMIUM });
    const page = context.pages()[0], errors = new Set();
    page.on("pageerror", (e) => errors.add(e.message.split("\n")[0]));
    await context.addInitScript(listen);
    await page.goto(`${sites[site]}/${pathOf(level)}`);
    await goalShown(page, BOOT_MS);
    return await use(page, errors);
  } finally { await context?.close(); fs.rmSync(profile, { recursive: true, force: true }); }
}

/** The steps of a proof that are one line each, up to the first that is not. */
function stepsOf(proof) {
  const blocks = [];
  for (const l of proof.split("\n")) if (l.trim() && !/^\s*--/.test(l)) { if (/^[\s·|]/.test(l) && blocks.length) blocks.at(-1).push(l); else blocks.push([l]); }
  const end = blocks.findIndex((b) => b.length > 1 || /(by|=>|:=|,|<;>)\s*$/.test(b[0]));
  return blocks.slice(0, end < 0 ? undefined : end).map(([l]) => l.replace(/\s+--.*$/, ""));
}
/** The page's text once it has stood still, and nothing is being checked. */
async function settled(page, still, longest) {
  const shown = () => page.evaluate(() => [".chat-panel", ".exercise-panel", ".typewriter-interface"].map((s) => document.querySelector(s)?.innerText ?? "").join("\n=====\n"));
  let text = "", since = Date.now();
  for (const start = since; Date.now() - start < longest; await page.waitForTimeout(80)) {
    const now = await shown();
    if (now !== text) { text = now; since = Date.now(); } else if (Date.now() - since > still && !/Checking|Loading goal|⏳/.test(text)) break;
  }
  return text;
}

const worlds = [...new Map(levels.map((l) => [l.world, l])).values()];
const jobs = {
  editor: (site) => [() => visit(site, game.probe, async (page) => {
    const got = {};
    await page.evaluate(([text, ms]) => globalThis.compareSites.messages(text, ms), [documentOf(game.probe), ANSWER_MS]);
    for (const [name, l] of [...worlds.map((l) => [keyOf(l), l]), ["editor", { ...game.probe, proof: readJson("scripts/trim-cases.json").editor }]]) for (const [k, v] of Object.entries(await page.evaluate(askEverywhere, [documentOf(l), ANSWER_MS]))) got[`${name} ${k}`] = v;
    return got;
  })],
  typed: (site) => Array.from({ length: Math.min(3, levels.length) }, (_, k) => () => { // a third of the levels in one browser
    const mine = levels.filter((_, i) => i % 3 === k);
    return visit(site, mine[0], async (page, errors) => {
      const got = {};
      for (const l of mine) {
        await page.evaluate((h) => { location.hash = h; }, pathOf(l));
        await goalShown(page, 30_000).catch(() => {});
        got[`${keyOf(l)} 0`] = await settled(page, 700, 10_000);
        for (const [i, step] of stepsOf(l.proof).entries()) {
          const input = page.locator(".typewriter-input").first();
          if (!(await input.isVisible())) break;
          await input.click();
          await page.keyboard.insertText(step);
          await page.keyboard.press("Enter");
          got[`${keyOf(l)} ${i + 1} ${step}`] = await settled(page, 1500, 30_000);
        }
      }
      got[`errors on the page, part ${k + 1}`] = [...errors];
      return got;
    });
  }),
  cold: (site) => levels.map((l) => () => visit(site, game.probe, async (page) => ({ [keyOf(l)]: await page.evaluate(([text, ms]) => globalThis.compareSites.messages(text, ms), [documentOf(l), ANSWER_MS]) }))),
};

// -------------------------------------------------------------- the comparison --

/** An answer as text, without the numbers Lean gives anew each time. */
const plain = (v) => (typeof v === "string" ? v : JSON.stringify(v, (k, x) => (["version", "p", "__rpcref", "sessionId"].includes(k) ? 0 : x))).replace(/\?m\.\d+/g, "?m").replace(/_uniq\.\d+/g, "_uniq");
let differ = 0;
for (const part of PARTS.filter((p) => opt.only.includes(p))) {
  const said = { a: {}, b: {} }, todo = ["a", "b"].flatMap((site) => jobs[part](site).map((run) => ({ site, run }))), started = Date.now();
  const worker = async () => { for (let j = todo.shift(); j; j = todo.shift()) Object.assign(said[j.site], await j.run()); };
  await Promise.all(Array.from({ length: JOBS }, worker)).catch((e) => { console.error(`compare-sites: ${part}: ${e.message}`); process.exit(3); });
  for (const site of ["a", "b"]) fs.writeFileSync(path.join(out, `${part}.${site}.json`), JSON.stringify(said[site], null, 1));
  let here = 0, exhausted = 0;
  const fewer = new Set(), more = new Set(), keys = [...new Set([...Object.keys(said.a), ...Object.keys(said.b)])];
  for (const k of keys) {
    const [a, b] = [said.a[k], said.b[k]];
    if (part !== "typed" || !k.startsWith("errors")) exhausted += /stack is exhausted/.test(plain(b ?? "")) ? 1 : 0;
    if (/ completion \d/.test(k) && Array.isArray(a) && Array.isArray(b)) { a.forEach((s) => b.includes(s) || fewer.add(s)); b.forEach((s) => a.includes(s) || more.add(s)); continue; }
    const [x, y] = [plain(a ?? "nothing"), plain(b ?? "nothing")];
    if (x === y) continue;
    here++;
    let i = 0;
    while (x[i] === y[i]) i++;
    console.log(`${part}: ${k}\n  against …${JSON.stringify(x.slice(Math.max(0, i - 60), i + 160))}\n  origin  …${JSON.stringify(y.slice(Math.max(0, i - 60), i + 160))}`);
  }
  differ += here + exhausted;
  console.log(`compare-sites: ${opt.game}, ${part}: ${keys.length} answers, ${here ? `${here} differ` : "the same"}${fewer.size + more.size ? `; completions lack ${fewer.size} names and have ${more.size} others` : ""}; ${exhausted} ran out of stack (${Math.round((Date.now() - started) / 1000)} s)`);
}
process.exit(differ ? 1 : 0);
