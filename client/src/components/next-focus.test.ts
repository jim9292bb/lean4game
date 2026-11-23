// Run: node --import ./client/src/wasm/ts-resolve-hook.mjs client/src/components/next-focus.test.ts
// The Next button's autofocus on completion (level.tsx ChatPanel): measured on
// the live site 2026-11-16 (Chromium 151, Firefox 153 and 158), every
// false->true change of proof.completed in editor mode moved the keyboard from
// the proof editor to Next, and the next Enter opened the next level.
import assert from "node:assert";
import { readFileSync } from "node:fs";
import { shouldFocusNext } from "./next-focus.ts";

/** A stand-in for a DOM element: its classes and parent, with Element.closest for a `.class` selector. */
type Fake = { className: string; parent: Fake | null; closest(sel: string): Fake | null };
function el(className: string, parent: Fake | null = null): Fake {
  const e: Fake = {
    className, parent,
    closest(sel) {
      for (let x: Fake | null = e; x; x = x.parent) if (sel.startsWith(".") && x.className.split(" ").includes(sel.slice(1))) return x;
      return null;
    },
  };
  return e;
}
const focusNext = (active: Fake | null, typewriterMode: boolean) => shouldFocusNext(active as unknown as Element | null, typewriterMode);

const body = el("monaco-workbench");
// editor mode's proof editor: DualEditor's div.codeview holds lean4monaco's Monaco
const codeview = el("codeview", el("", el("exercise", body)));
const monaco = el("monaco-editor", codeview);
const inputarea = el("inputarea monaco-mouse-cursor-text", el("overflow-guard", monaco));
const findInput = el("input", el("find-widget", monaco));
// the typewriter's one-line Monaco, outside .codeview
const twInput = el("inputarea", el("monaco-editor", el("typewriter-input", el("typewriter", body))));
const chatButton = el("btn", el("button-row", el("chat-panel", body)));
const infoview = el("goal", el("infoview", body));
let n = 0;
const it = (name: string, fn: () => void) => { fn(); n += 1; console.log(`ok - ${name}`); };

it("editor mode, the keyboard in the proof editor: Next does not take the focus (the measured bug)", () => {
  assert.equal(focusNext(inputarea, false), false);
  assert.equal(focusNext(findInput, false), false, "Monaco's own widgets are inside .codeview too");
  assert.equal(focusNext(codeview, false), false);
});
it("editor mode, the focus anywhere else: upstream's autofocus", () => {
  assert.equal(focusNext(body, false), true, "the page body, e.g. after a reload of a completed level");
  assert.equal(focusNext(null, false), true);
  assert.equal(focusNext(chatButton, false), true);
  assert.equal(focusNext(infoview, false), true);
});
it("typewriter mode keeps upstream's autofocus wherever the focus is", () => {
  assert.equal(focusNext(twInput, true), true, "its input goes away on completion; Enter then opens the next level");
  assert.equal(focusNext(body, true), true);
  assert.equal(focusNext(null, true), true);
  assert.equal(focusNext(inputarea, true), true, "the hidden code editor does not hold the keyboard in typewriter mode");
});
it("level.tsx's completion effect asks the predicate with the focused element and the mode", () => {
  const src = readFileSync(new URL("./level.tsx", import.meta.url), "utf8");
  assert.match(src, /import \{ shouldFocusNext \} from '\.\/next-focus'/);
  assert.match(src, /if \(proof\?\.completed && shouldFocusNext\(document\.activeElement, typewriterMode\)\) \{\s*focusRef\.current\?\.focus\(\)/);
});
console.log(`next-focus: ${n}/${n} passed`);
