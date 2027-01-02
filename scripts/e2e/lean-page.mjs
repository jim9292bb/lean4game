// A game's page in a new browser, and Lean behind it: what the scripts here share.
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { chromium } from "playwright";

export const BOOT_MS = 120_000, ANSWER_MS = 60_000;
const root = new URL("../../", import.meta.url);

/** A game of the catalog by its snapshot's name: a level's address, and the document the
 * page itself makes of a proof (the options, then Runner "<game>"; every tactic allowed). */
export function gameOf(snapshot) {
  const game = JSON.parse(fs.readFileSync(new URL("wasm/catalog.json", root), "utf8")).games.find((g) => g.snapshot === snapshot);
  if (!game) return null;
  const [, head, name] = /^(.*)Runner "([^"]+)"/m.exec(execFileSync(process.execPath, [new URL("scripts/games-manifest.mjs", root).pathname, "--probe", snapshot], { encoding: "utf8" }));
  return {
    id: `g/${game.owner}/${game.game}`,
    probe: game.probe,
    pathOf: ({ world, level }) => `#/g/${game.owner}/${game.game}/world/${world}/level/${level}`,
    documentOf: ({ world, level, proof }) => `import Game import GameServer.Runner \n${head}Runner ${JSON.stringify(name)} ${JSON.stringify(world)} ${level} (difficulty := 0) (inventory := []) := by\n${proof}`,
  };
}

/** Reads along on the page's connection to Lean, and gives the page `leanPage`: Lean's
 * messages about a text, and its answer to a request. */
function listen() {
  const answers = new Map(), post = Worker.prototype.postMessage;
  let worker, protocol, asText, opened = "", version = 0, diagnostics = [], n = 0;
  const heard = (x) => {
    if (typeof x === "string") { if (!x.includes("jsonrpc")) return; try { x = JSON.parse(x); } catch { return; } }
    if (!x || typeof x !== "object") return;
    if (!x.jsonrpc) { heard(x.msg); (x.messages ?? []).forEach(heard); return; }
    if (x.id !== undefined && !x.method && String(x.id).startsWith("ours")) answers.set(x.id, x.error ? { error: x.error } : { result: x.result });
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
    const id = `ours${n++}`, until = performance.now() + ms;
    say({ jsonrpc: "2.0", id, method, params });
    while (!answers.has(id) && performance.now() < until) await new Promise((r) => setTimeout(r, 5));
    const answer = answers.get(id) ?? { error: "no answer" };
    answers.delete(id);
    return answer;
  };
  globalThis.leanPage = {
    get uri() { return opened; }, ask,
    async messages(text, ms) {
      version += 1000;
      say({ jsonrpc: "2.0", method: "textDocument/didChange", params: { textDocument: { uri: opened, version }, contentChanges: [{ text }] } });
      const done = await ask("textDocument/waitForDiagnostics", { uri: opened, version }, ms);
      return done.error ? [["", 1, `no end: ${JSON.stringify(done.error)}`]] : diagnostics.map((d) => [`${d.range.start.line}:${d.range.start.character}`, d.severity, d.message]);
    },
  };
}

// Lean's own goal, not the recorded one the page shows until it has that (`.before-lean`).
const interfaceText = () => [...document.querySelectorAll(".typewriter-interface:not(:has(.before-lean))")].map((e) => e.innerText).join("\n");
export const goalShown = (page, timeout) => page.waitForFunction(`/Active Goal|Objects:|Assumptions:|Crashed/i.test((${interfaceText})())`, null, { timeout, polling: 50 });

/** A new browser at a level's address, its goal shown: what `use(page, errors)` gives.
 * `profiles`: a directory for its profile, which goes with it. `before(context)`: once it is
 * there and has asked for nothing. CHROMIUM=<path> for another browser than Playwright's. */
export async function openLevel(url, profiles, use, before = async () => {}) {
  const profile = fs.mkdtempSync(path.join(profiles, "profile-"));
  let context;
  try {
    context = await chromium.launchPersistentContext(profile, { viewport: { width: 1400, height: 1000 }, executablePath: process.env.CHROMIUM });
    const page = context.pages()[0], errors = new Set();
    page.on("pageerror", (e) => errors.add(e.message.split("\n")[0]));
    await context.addInitScript(listen);
    await before(context);
    await page.goto(url);
    await goalShown(page, BOOT_MS);
    return await use(page, errors);
  } finally { await context?.close(); fs.rmSync(profile, { recursive: true, force: true }); }
}
