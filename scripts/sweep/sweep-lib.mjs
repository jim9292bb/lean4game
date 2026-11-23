// The pure parts of scripts/sweep/sweep.mjs (no file system, no processes), tested by
// sweep-lib.test.mjs: the Runner documents, reading Lean's messages back, mapping them to levels
// by line, and the verdicts and classes.

/** The mutation control each document ends with: its first level again, with a proof that must
 * fail. A document whose control shows no error on a side is not trusted on that side. */
export const CONTROL_PROOF = "exact this_is_not_a_proof_of_the_goal";
export const CONTROL_IDENT = "this_is_not_a_proof_of_the_goal";

/** A `Runner` command as the browser's worker document writes it (client/src/wasm/game-translation.ts,
 * wrapDocument), at the given difficulty with an empty inventory. */
export function runnerCommand(gameName, world, level, difficulty = 0) {
  return `Runner ${JSON.stringify(gameName)} ${JSON.stringify(world)} ${level} (difficulty := ${difficulty}) (inventory := []) := by`;
}

/** A Runner document for `levels` ([{world, level, proof}]), plus the control. Lines count from 1,
 * as Lean's message positions do. Line 1 is `header`; line 2 is `pre` (RUNNER_PRELUDE and the game's
 * runnerOptions, as the browser writes them) followed by the first `Runner`; each proof follows its
 * `Runner` at column 0, as the player's text follows it in the browser. Each later level starts its
 * own line with `Runner`, which is no tactic, so the proof before it ends there; `pre` is not
 * repeated, since `set_option` also starts a tactic (`set_option … in`) and would swallow the line.
 * Returns the text and the map: per entry its world, level, `control` and its lines [start, end]
 * (start = its `Runner` line). */
export function buildDocument({ header, pre, gameName, levels, difficulty = 0, control = true }) {
  if (!levels.length) throw new Error("buildDocument: no levels");
  const entries = levels.map((l) => ({ world: l.world, level: l.level, proof: l.proof, control: false }));
  if (control) entries.push({ world: levels[0].world, level: levels[0].level, proof: CONTROL_PROOF, control: true });
  const lines = [header];
  const map = [];
  entries.forEach((e, i) => {
    const start = lines.length + 1;
    lines.push((i === 0 ? pre : "") + runnerCommand(gameName, e.world, e.level, difficulty));
    lines.push(...String(e.proof).split("\n"));
    map.push({ world: e.world, level: e.level, control: e.control, start, end: lines.length });
  });
  return { text: lines.join("\n") + "\n", map };
}

/** Lean's messages in `text`, one JSON object per line (`lean --json`; the wasm runtime prints the
 * same objects, which snapshot-probe --dump-messages prefixes with `[lean:stdout] `). */
export function parseMessages(text, prefix = "") {
  const out = [];
  for (const raw of String(text).split("\n")) {
    let line = raw;
    if (prefix) {
      if (!line.startsWith(prefix)) continue;
      line = line.slice(prefix.length);
    }
    if (!line.startsWith("{")) continue;
    let v;
    try { v = JSON.parse(line); } catch { continue; }
    if (!v || typeof v.severity !== "string" || !v.pos) continue;
    out.push({ severity: v.severity, line: v.pos.line, column: v.pos.column, text: String(v.data ?? "") });
  }
  return out;
}

/** `messages` split over the document's entries by line: `byEntry[i]` holds entry i's messages,
 * their `line` made relative to its `Runner` line (1 = the proof's first line); `outside` the
 * messages on no entry's lines (the header, or past the end). */
export function assignMessages(messages, map) {
  const byEntry = map.map(() => []);
  const outside = [];
  for (const m of messages) {
    const i = map.findIndex((e) => m.line >= e.start && m.line <= e.end);
    if (i < 0) outside.push(m);
    else byEntry[i].push({ ...m, line: m.line - map[i].start });
  }
  return { byEntry, outside };
}

/** Words of an error that did not come from the proof but from the machine running it: the fork's
 * engine-stack guard (QED64 lib/stack-limit.ts GUARD_PHRASES), Lean's own stack guards, a panic,
 * running out of memory. Lean's maxRecDepth and maxHeartbeats are ordinary errors (desktop Lean has
 * them alike). */
export const RUNTIME_PATTERNS = [
  /the WebAssembly (runtime|engine)'s stack is exhausted/,
  /deep recursion/i,
  /stack overflow/i,
  /\bPANIC\b/,
  /out of memory/i,
];
export const isRuntimeText = (text) => RUNTIME_PATTERNS.some((re) => re.test(String(text)));
const SORRY = /declaration uses .?sorry/;

/** One side's verdict on one level from its messages: `runtime` (an error from RUNTIME_PATTERNS),
 * `error`, `sorry` (a "declaration uses sorry" warning, no error), `warning` (completed with
 * warnings, as the browser says) or `pass` (no error and no warning: "Level completed!";
 * information messages do not count). */
export function verdictOf(messages) {
  const errors = messages.filter((m) => m.severity === "error");
  if (errors.some((m) => isRuntimeText(m.text))) return "runtime";
  if (errors.length) return "error";
  const warnings = messages.filter((m) => m.severity === "warning");
  if (warnings.some((m) => SORRY.test(m.text))) return "sorry";
  if (warnings.length) return "warning";
  return "pass";
}

/** A level's class from its two verdicts (`harness`: the side has no trustworthy result for it):
 *  - pass: completes on both;           w: completes with warnings on both;
 *  - a: passes natively, fails on wasm (or completes there only with warnings);
 *  - b: fails on both (error or sorry); c: a runtime error on either side (crash, abort, stack);
 *  - d: fails natively, passes on wasm; x: not checked (no trustworthy run on a side). */
export function classify(native, wasm) {
  if (native === "runtime" || wasm === "runtime") return "c";
  if (native === "harness" || wasm === "harness" || !native || !wasm) return "x";
  if (native === "pass" && wasm === "pass") return "pass";
  if (native === "warning" && wasm === "warning") return "w";
  const ok = (v) => v === "pass" || v === "warning";
  if (ok(native) && (!ok(wasm) || native === "pass")) return "a";
  if (!ok(native) && !ok(wasm)) return "b";
  return "d";
}
export const CLASSES = ["pass", "w", "a", "b", "c", "d", "x"];

/** Both sides showed the same messages (severity, line, column, text), in any order. */
export function sameMessages(a, b) {
  const key = (m) => JSON.stringify([m.severity, m.line, m.column, m.text]);
  const ka = a.map(key).sort(), kb = b.map(key).sort();
  return ka.length === kb.length && ka.every((k, i) => k === kb[i]);
}

/** Did a document's control fail as it must (an error naming CONTROL_IDENT)? */
export const controlFailed = (messages) =>
  messages.some((m) => m.severity === "error" && m.text.includes(CONTROL_IDENT));

/** A snapshot-probe run (`--dump-messages`): its messages, how long the compile took, and why it
 * gives no trustworthy result, if it does not: `harness` (it never reached the compile: the
 * snapshot did not load, a flag was refused) or `runtime` (the compile started and the process
 * ended without its result: an abort, a crash, the watchdog). A compile that finished is a result
 * even when the tool calls it a FAIL (errors, or over its time budget). */
export function readProbeRun(stdout, stderr, status) {
  const messages = parseMessages(stdout, "[lean:stdout] ");
  const done = /^compile: tag=(\d+) elapsed=(\d+)ms errors=(\d+)/m.exec(stdout);
  const tail = (s) => String(s).trim().split("\n").filter(Boolean).slice(-3).join(" | ").slice(0, 600);
  if (done && done[1] === "0") return { messages, ms: Number(done[2]), harness: null, runtime: null };
  const why = `exit ${status}: ${tail(stderr) || tail(stdout)}`;
  if (done) return { messages, ms: Number(done[2]), harness: null, runtime: `the compile returned tag ${done[1]} (${why})` };
  if (/^== compile the probe/m.test(stdout)) return { messages, ms: null, harness: null, runtime: why };
  return { messages, ms: null, harness: why, runtime: null };
}

/** A native `lean --json` run (in Docker, under coreutils `timeout -s KILL`): exit 0 or 1 is a
 * result (1: some error); 125-127 is Docker or the binary refusing to start (`harness`); anything
 * else ended the process (`runtime`: an abort, a signal, the timeout's KILL = 137, the OOM killer). */
export function readNativeRun(stdout, stderr, status) {
  const messages = parseMessages(stdout);
  const tail = String(stderr).trim().split("\n").filter(Boolean).slice(-3).join(" | ").slice(0, 600);
  if (status === 0 || status === 1) return { messages, harness: null, runtime: null };
  const why = `exit ${status}${status === 137 ? " (killed: the timeout or the OOM killer)" : ""}: ${tail}`;
  if (status === null || (status >= 125 && status <= 127)) return { messages, harness: why, runtime: null };
  return { messages, harness: null, runtime: why };
}

/** A document run's per-entry results, or why its entries must be rerun one by one: the run had
 * no trustworthy result, a message fell outside every entry (an error there could belong to any),
 * or the control did not fail. */
export function readDocument(run, map) {
  const { byEntry, outside } = assignMessages(run.messages, map);
  let problem = run.harness ? `harness: ${run.harness}` : run.runtime ? `runtime: ${run.runtime}` : null;
  if (!problem && outside.some((m) => m.severity !== "information"))
    problem = `message outside every level: ${outside.find((m) => m.severity !== "information").text.slice(0, 300)}`;
  const ci = map.findIndex((e) => e.control);
  if (!problem && ci >= 0 && !controlFailed(byEntry[ci])) problem = "the control did not fail";
  return { problem, byEntry, outside };
}

/** The first problem a player would read for a level (an error, else a warning), with the proof
 * line it sits on (`source`: the document's line; `line` 1 = the proof's first line). */
export function firstProblem(messages, docLines, start) {
  const m = messages.find((x) => x.severity === "error") ?? messages.find((x) => x.severity === "warning");
  if (!m) return null;
  return { severity: m.severity, line: m.line, column: m.column, text: m.text, source: (docLines[start - 1 + m.line] ?? "").trim() };
}
