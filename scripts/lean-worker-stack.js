"use strict";
/* Lean's threads on a larger stack, staged at the end of qed64's lean.worker.js
 * (scripts/stage-workers.sh).
 *
 * WebAssembly runs on the engine's stack, and Chrome gives a Worker 500 KiB of it. Before Lean
 * recurses it asks the runtime's glue whether enough is left (`lean_wasm_engine_stack_has`, for
 * 128 KiB, since it does not ask again at every call), and reports "the WebAssembly runtime's
 * stack is exhausted" when not. So a proof had 370 KiB, and V8's first, unoptimized version of
 * a function takes more than the later one: what passed in a page that had been open for a while
 * could fail in a new one.
 *
 * A function called through WebAssembly.promising (JavaScript Promise Integration, in Chrome
 * and Edge from 137 on) runs on a stack of its own, of 945 KiB. It is called and ends as any other
 * function: the only difference is that the caller hears of the end in a promise. Here that
 * function is a thread's whole work. A browser without it runs the threads as before.
 *
 * That stack cannot be measured. JavaScript that WebAssembly calls runs on the first one, and
 * nothing in WebAssembly tells or survives its end. What JavaScript does see is the calls
 * that are open: `stackUse` counts them, and takes the most that one was seen to need. The
 * numbers are measurements of a runtime in V8: scripts/e2e/stack.mjs makes them again. */
{
  const qed64 = self.pthreadPrelude;

  /** In a thread's worker: the most that Lean can be using of its stack, in bytes. */
  function stackUse() {
    const FRAME = 272; // bytes a call takes, the mean of all open ones: 130 to 275 were seen
    // To count the calls takes a microsecond for each. In between, the use is estimated by what
    // Lean's other stack, the one in its own memory, has grown since: RATIO bytes for one there.
    // Each level of that stack keeps its estimate for when the calls above it have returned;
    // what a count finds more than estimated may be below any of them.
    // What leaves no trace there is allowed for: FIRST from the start and after each count, about
    // the most that one question found, and STEP at each, what the longest such recursion added.
    // Over 39,000 recorded questions and limits from 150 to 750 KiB it was never less than the use.
    const RATIO = 16, STEP = 4 * 1024, FIRST = 40 * 1024, LEVELS = 4096;
    const level = new Float64Array(LEVELS), used = new Float64Array(LEVELS);
    let base = 0, top = 0, unseen = 0;
    const count = () => {
      const { stackTraceLimit, prepareStackTrace } = Error;
      try {
        Error.stackTraceLimit = 1e5;
        Error.prepareStackTrace = (_, calls) => calls.length;
        return new Error().stack;
      } finally { Error.stackTraceLimit = stackTraceLimit; Error.prepareStackTrace = prepareStackTrace; }
    };
    return {
      count,
      /** A thread begins: nothing is in use. */
      start() { base = Number(_emscripten_stack_get_current()); top = 0; unseen = FIRST; },
      /** The use at most; not above `limit` unless the calls, counted, say so. */
      atMost(limit) {
        const now = base - Number(_emscripten_stack_get_current());
        while (top && level[top - 1] > now) top--;
        let use = top ? used[top - 1] + RATIO * (now - level[top - 1]) : RATIO * now, most = use + (unseen += STEP);
        if (most > limit) {
          most = count() * FRAME;
          const more = Math.max(0, most - use);
          for (let i = 0; i < top; i++) used[i] = Math.min(used[i] + more, most);
          use = most;
          unseen = FIRST;
        }
        if (top === LEVELS || (top && level[top - 1] === now)) top--;
        level[top] = now;
        used[top++] = use;
        return most;
      },
    };
  }

  /** In a thread's worker, after the glue, whose functions these are: threads begin on the
   * second stack, of `size` bytes, and the glue's guard answers for that one. */
  function onSecondStack(size, use) {
    const SPARE = 64 * 1024; // for what the estimates may lack
    const glue = globalThis, guard = glue.lean_wasm_engine_stack_has;
    if ([guard, glue.invokeEntryPoint, glue.getWasmTableEntry, glue.keepRuntimeAlive, glue.reportError].some((f) => typeof f !== "function") || typeof use.count() !== "number") return;
    let on = false;
    glue.lean_wasm_engine_stack_has = (slots) => {
      if (!on) return guard(slots);
      const limit = size - SPARE - 8 * slots;
      return use.atMost(limit) <= limit ? 1 : 0;
    };
    glue.invokeEntryPoint = (entry, arg) => {
      runtimeKeepaliveCounter = 0;
      use.start();
      on = true;
      WebAssembly.promising(getWasmTableEntry(entry))(BigInt(arg)).then((result) => {
        on = false;
        if (keepRuntimeAlive()) EXITSTATUS = Number(result);
        else __emscripten_thread_exit(Number(result));
      }).catch((error) => {
        on = false;
        if (error == "unwind") return;
        if (runtimeInitialized) __emscripten_thread_crashed();
        reportError(error); // an overflow too: qed64's worker hears of it as of any thread's error
      });
    };
  }

  /** How large the second stack is, 0 when there is none worth having: how deep a function
   * can call itself on it, against how deep on this one, which a call's arguments measure. */
  function secondStack() {
    const MOST = 945 * 1024, LEAST = 700 * 1024;
    if (typeof WebAssembly.promising !== "function") return 0;
    // (global $n (mut i32) (i32.const 0))
    // (func $f (export "f") (global.set $n (i32.add (global.get $n) (i32.const 1))) (call $f) (global.set $n (global.get $n)))
    // (func (export "n") (result i32) (global.get $n)) (func (export "z") (global.set $n (i32.const 0)))
    const { f, n, z } = new WebAssembly.Instance(new WebAssembly.Module(Uint8Array.from(atob("AGFzbQEAAAABCAJgAABgAAF/AwQDAAEABgYBfwFBAAsHDQMBZgAAAW4AAQF6AAIKHQMPACMAQQFqJAAQACMAJAALBAAjAAsGAEEAJAAL"), (c) => c.charCodeAt(0)))).exports;
    WebAssembly.promising(f)().catch(() => {});
    const there = n();
    z();
    try { f(); } catch { /* the end of this one */ }
    const nothing = () => {};
    let fits = 0, not = 1 << 18;
    while (not - fits > 64) {
      const slots = (fits + not) >> 1;
      try { Reflect.apply(nothing, null, new Array(slots).fill(0)); fits = slots; } catch { not = slots; }
    }
    const size = Math.min(MOST, Math.round((there / n()) * fits * 8));
    return size >= LEAST ? size : 0;
  }

  self.pthreadPrelude = (id, glueUrl) => {
    let size = 0;
    try { size = secondStack(); } catch { /* as in a browser that has none */ }
    return qed64(id, glueUrl) + (size ? `(${onSecondStack})(${size},(${stackUse})());\n` : "");
  };
  self.LeanStack = { qed64, stackUse, onSecondStack, secondStack };
}
