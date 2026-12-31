#!/usr/bin/env node
// Lean's threads and their stack in a browser (scripts/lean-worker-stack.js): are that
// file's numbers still right, and does Lean still end well when a stack does? Run it after
// a new runtime (every Lean import), a change of that file, or a V8 that lays out its
// calls in another way.
//
//   node scripts/e2e/stack.mjs --origin <url> [--game lag] [--only numbers|deep]...
//
//   numbers  Documents that go deep in different ways, on the first stack, which can be
//            measured: at each of Lean's questions, what is used against what the guard would
//            take for it. A call may not need more than FRAME, nor all of them more than the
//            guard takes them for (by half of SPARE, which is there for that).
//   deep     As it is served, each in a new browser: proofs that need more than the first
//            stack pass, too deep ones end as an error after which Lean goes on, and one that
//            the guard is not asked about in time pauses the page's checker.
//
// The site has to be up (scripts/serve-dist.mjs) and have a Mathlib game. About a minute
// on four cores, two browsers at a time; CHROMIUM=<path> for another one than Playwright's.
// Exit 0 all is well, 1 something is not (said), 2 a bad argument, 3 it could not measure.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { parseArgs } from "node:util";
import { ANSWER_MS, gameOf, openLevel } from "./lean-page.mjs";

const PARTS = ["numbers", "deep"], KIB = 1024;
const usage = (why) => { if (why) console.error(`stack: ${why}`); console.error("usage: stack.mjs --origin <url> [--game lag] [--only numbers|deep]..."); process.exit(2); };
let opt;
try {
  ({ values: opt } = parseArgs({ options: { origin: { type: "string" }, game: { type: "string", default: "lag" }, only: { type: "string", multiple: true, default: PARTS } } }));
} catch (e) { usage(e.message); }
if (!opt.origin) usage();
if (opt.only.some((p) => !PARTS.includes(p))) usage(`--only ${opt.only}`);
const game = gameOf(opt.game);
if (!game) usage(`no catalog game ${opt.game}`);
const source = fs.readFileSync(new URL("../lean-worker-stack.js", import.meta.url), "utf8"), constant = (name) => eval(new RegExp(`\\b${name} = ([\\d *]+)`).exec(source)[1]);
const FRAME = constant("FRAME"), SPARE = constant("SPARE"), MOST = constant("MOST"), ASKED = 128 * KIB;

// ---------------------------------------------------------------- the proofs --

const nested = (n, open, core, close) => open.repeat(n) + core + close.repeat(n), upTo = (n, f) => Array.from({ length: n }, (_, i) => f(i));
const have = (statement, ...proof) => [`have : ${statement} := by`, ...proof.map((l) => `  ${l}`), "trivial"].join("\n");
const searched = ["have h1 : ∀ a b : ℝ, a + b = b + a := by", "  exact?", "have h2 : ∀ a : ℝ, a + 0 = a := by", "  simp?", "have h3 : ∀ a b : ℝ, a = b → b = a := by", "  intro a b h", "  rw [h]", "have h4 : ∀ a b c : ℝ, a = b → b = c → a = c := by", "  intro a b c h k", "  rw [h]", "  exact k", "trivial"].join("\n");
const list = have(`([${upTo(120, String)}] : List ℕ).length = 120`, "rfl"), sum = have(`∀ x : ℝ, ${nested(60, "(", "x", " + 0)")} = x`, "intro x", "simp");
const pairs = have("∀ n : Fin 40, ∀ m : Fin 40, n * m = m * n", "decide"), witnesses = have(`${upTo(37, (i) => `∃ a${i} : ℕ, `).join("")}True`, "simp");
const either = "∀ p q r s : Prop, (p ∨ q) ∧ (r ∨ s) → (p ∧ r) ∨ (p ∧ s) ∨ (q ∧ r) ∨ (q ∧ s)";
const NUMBERS = [
  [searched, have("∀ a b c d : ℝ, a = b → b = c → c = d → a * a = d * d", "grind"), list, sum, pairs, witnesses, have(either, "aesop"),
    have(`∀ p : Prop, ${nested(60, "(", "p", " ∧ True)")} ↔ p`, "intro p", "simp"), have("∀ f : ℕ → ℕ, (∀ n, f (n + 1) = f n + 1) → f 60 = f 0 + 60", "intro f h", "simp [h]")],
  [have("∀ a b c d : ℝ, (a + b + c + d) ^ 5 = (d + c + b + a) ^ 5", "intros", "ring"), have("∀ a b : ℝ, 0 < a → a < b → a * a < b * b", "intros", "nlinarith"), have("∀ a b : ℝ, 0 ≤ a → 0 ≤ b → 0 ≤ a * b + a + b", "intros", "positivity"),
    have("∀ a b c d e : ℕ, a < b → b < c → c < d → d < e → a + 3 < e", "intros", "omega"), have("∀ a b c d e : ℝ, a < b → b < c → c < d → d < e → a < e", "intros", "linarith"), have("∀ a b : ℝ, 0 ≤ a → a ≤ b → a ^ 3 + 2 * a ≤ b ^ 3 + 2 * b", "intros", "gcongr"),
    have(either, "tauto"), have("True", `${"skip <;> ".repeat(150)}trivial`), have(`(${upTo(50, () => 1).join(" + ")} : ℝ) = 50`, "norm_num"), have("∀ n < 200, n * n < 40000", "decide"), have("Module ℝ (Fin 3 → Fin 3 → Fin 3 → ℝ)", "infer_instance")],
];
const PASS = { "exact?, simp? and rw, before V8 has optimized any": searched, "a list of 120": list, "a sum of 60": sum }, FAIL = { "decide, 40 by 40": pairs, "37 witnesses": witnesses };
const PAUSE = `exact ${nested(80, "(id ", "trivial", ")")}`;

// ------------------------------------------------------------ inside a thread --

/** After the glue, in place of `onSecondStack`: the first stack and its guard, watched. What
 * is used is estimated for a limit it never gets to, and for one where it counts often. */
function watch(stackUse, limits) {
  const glue = globalThis, guard = glue.lean_wasm_engine_stack_has, begin = glue.invokeEntryPoint, heard = new BroadcastChannel("stack"), id = crypto.randomUUID();
  const nothing = () => {}, left = () => { let fits = 0, not = 1 << 17; while (not - fits > 64) { const n = (fits + not) >> 1; try { Reflect.apply(nothing, null, new Array(n).fill(0)); fits = n; } catch { not = n; } } return fits * 8; };
  const seen = { asked: 0, used: 0, frame: 0, less: 0, between: 0 };
  let whole = 0, last = 0;
  const uses = limits.map(() => stackUse()), { count } = uses[0];
  glue.invokeEntryPoint = (entry, arg) => { whole = left(); last = 0; for (const use of uses) use.start(); return begin(entry, arg); };
  glue.lean_wasm_engine_stack_has = (slots) => {
    const used = whole - left(), calls = count(), taken = Math.min(...uses.map((use, i) => use.atMost(limits[i]))), before = JSON.stringify([seen.used, seen.frame, seen.less, seen.between]);
    seen.asked++;
    seen.used = Math.max(seen.used, used);
    if (calls > 300) seen.frame = Math.max(seen.frame, used / calls);
    seen.less = Math.max(seen.less, used - taken);
    seen.between = Math.max(seen.between, used - last);
    last = used;
    if (seen.asked % 100 === 0 || before !== JSON.stringify([seen.used, seen.frame, seen.less, seen.between])) heard.postMessage([id, seen]);
    return guard(slots);
  };
}

// ------------------------------------------------------------------ the parts --

const profiles = fs.mkdtempSync(path.join(os.tmpdir(), "l4g-stack-")), url = `${opt.origin.replace(/\/+$/, "")}/${game.pathOf(game.probe)}`;
const messages = (page, proof) => page.evaluate(([text, ms]) => globalThis.leanPage.messages(text, ms), [game.documentOf({ ...game.probe, proof }), ANSWER_MS]);
const errorsOf = (said) => said.filter(([, severity]) => severity === 1).map(([at, , text]) => `${at} ${text.split("\n")[0].slice(0, 110)}`);
let wrong = 0;
const say = (well, what) => { if (!well) wrong++; console.log(`stack: ${well ? "ok  " : "NOT "} ${what}`); };
/** `jobs`, two at a time. */
const all = async (jobs) => { const todo = [...jobs]; await Promise.all([0, 1].map(async () => { for (let j = todo.shift(); j; j = todo.shift()) await j(); })); };

async function numbers() {
  const threads = new Map();
  await all(NUMBERS.map((proofs) => () => openLevel(url, profiles, async (page) => {
    for (const proof of proofs) { const said = await messages(page, proof); if (said.some(([, , text]) => text.startsWith("no end:"))) throw new Error(`no answer to ${proof.slice(0, 80)}`); }
    for (const [id, seen] of await page.evaluate(() => [...globalThis.stackSeen])) threads.set(id, seen);
  }, async (context) => {
    await context.addInitScript(() => { globalThis.stackSeen = new Map(); new BroadcastChannel("stack").onmessage = ({ data: [id, seen] }) => globalThis.stackSeen.set(id, seen); });
    await context.route("**/workers/lean.worker.js", async (route) => {
      const response = await route.fetch();
      await route.fulfill({ response, body: `${await response.text()}\n;self.pthreadPrelude = (id, url) => \`\${LeanStack.qed64(id, url)}(${watch.toString().replace(/[\\`$]/g, "\\$&")})(\${LeanStack.stackUse}, ${JSON.stringify([MOST - SPARE - ASKED, 300 * KIB])});\n\`;` });
    });
  })));
  const seen = [...threads.values()], most = (key) => Math.max(0, ...seen.map((s) => s[key])), asked = seen.reduce((n, s) => n + s.asked, 0);
  if (asked < 1000 || most("used") < 300 * KIB) throw new Error(`Lean asked ${asked} times and used ${Math.round(most("used") / KIB)} KiB at most: too little to tell`);
  console.log(`stack: ${asked} questions in ${seen.length} threads; at most ${Math.round(most("used") / KIB)} KiB in use, ${Math.round(most("between") / KIB)} more than at the question before`);
  say(most("frame") <= FRAME * 1.05, `a call takes ${most("frame").toFixed(0)} bytes at most, the mean of all open ones (FRAME ${FRAME})`);
  say(most("less") <= SPARE / 2, `the guard takes it for ${Math.round(most("less") / KIB)} KiB less at most (SPARE ${SPARE / KIB} KiB)`);
}

async function deep() {
  const went = (well, name, said) => say(well, `${name}: ${said.length ? said.join(" / ") : "passes"}`);
  await all([
    ...Object.entries(PASS).map(([name, proof]) => () => openLevel(url, profiles, async (page) => { const said = errorsOf(await messages(page, proof)); went(!said.length, name, said); })),
    ...Object.entries(FAIL).map(([name, proof]) => () => openLevel(url, profiles, async (page) => {
      const said = errorsOf(await messages(page, proof)), after = errorsOf(await messages(page, "trivial"));
      went(said.length && said.every((e) => /stack is exhausted|maximum recursion depth/.test(e)) && !after.some((e) => /no end:/.test(e)), name, said);
    })),
    () => openLevel(url, profiles, async (page) => {
      const input = page.locator(".typewriter-input").first();
      await input.click();
      await page.keyboard.insertText(PAUSE);
      await page.keyboard.press("Enter");
      const paused = await page.waitForFunction(() => document.body.innerText.includes("ran out of the browser's stack"), null, { timeout: 30_000 }).then(() => true, () => false);
      say(paused, `80 calls in each other: the page ${paused ? "says that the stack ran out, and pauses" : "says nothing"}`);
    }),
  ]);
}

try {
  if (opt.only.includes("numbers")) await numbers();
  if (opt.only.includes("deep")) await deep();
} catch (e) { console.error(`stack: ${e.message}`); process.exitCode = 3; } finally { fs.rmSync(profiles, { recursive: true, force: true }); }
process.exitCode ||= wrong ? 1 : 0;
