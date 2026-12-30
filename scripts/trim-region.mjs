/* What a game's environment carries and no level can use, taken out of a compacted region
 * (the memory image a .snapz holds). A player downloads the region, unpacks it, stores it
 * and reads it back into Lean, each at a cost that goes with its size: for the Linear
 * Algebra Game 1,229 MB become 899 MB. scripts/trim-snapshots.mjs runs this on a baked
 * snapshot; wasm/DEPLOY.md, "Trimmed snapshots", says what was measured and compared.
 *
 * What goes, all of it data that imported modules bring along:
 *
 *   - The interpreter's code of a function that lean.wasm has as machine code. The
 *     interpreter looks a function up by name in the runtime's table of native functions
 *     before it reads a body (lookup_symbol in ir_interpreter.cpp), so for a name in that
 *     table only the head of the declaration is ever read: name, parameters, result type.
 *     The body becomes `unreachable`; should one be read after all, Lean aborts, it cannot
 *     compute something else. (Only Lean's option interpreter.prefer_native=false asks for
 *     the bodies: no game sets it, a player who types it has to start the checker again.)
 *   - The compiler's own helpers in Lean's core (`f._closed_3`, `f._lam_0`, `f._at_.g.spec_7`) that
 *     nothing left names any more: with their declarations and signatures, and their names
 *     in the two lists that hold every name.
 *   - The compiler's intermediate code (LCNF, its base and mono phases). It serves to
 *     inline an imported function into code compiled now; without it, that code calls the
 *     function. The rest of the compiler's data stays: `run_tac` and `native_decide` need it.
 *   - Where a declaration stands in its source file: the site has no source files to open.
 *
 * A helper is dropped only when nothing else in the region names it, found by walking
 * everything that stays, so no name is left without its declaration.
 *
 * A region with nothing to drop comes out byte for byte. scripts/prune-region.mjs goes
 * further, for a game whose subject is written down in wasm/trim. */

import { NotTrimmable, Stack, openRegion } from "./region.mjs";
export { NotTrimmable };

const FN_BODY_UNREACHABLE = 12 << 1 | 1; // the constructor's number, as a boxed scalar

const CORE = /^\/lib\/lean\/(Init|Std|Lean)[/.]/;
const IR = "Lean.IR.declMapExt", SIGNATURES = "Lean.Compiler.LCNF.impureSigExt";
const LCNF = new Set(["Lean.Compiler.LCNF.baseExt", "Lean.Compiler.LCNF.monoExt"]);
const SOURCE_RANGES = "Lean.declRangeExt";
/** A name the compiler made: for a part of a function (`f._lam_0`, `f._closed_3`), or for a
 * copy of one made for its caller (`f._at_.g.spec_3`). */
const HELPER = /(^|\.)_(closed|lam|elam)_\d+(\.|$)|\._at_\..*\.spec_\d+(\.|$)/;

// ------------------------------------------------- the runtime's native functions --

/** How many names stand between two whole ones in the table (BLOCK in the runtime's
 * wasm64-build/gen-exports.py). */
const BLOCK = 16;

/** The names of the functions lean.wasm has as machine code, from the table the
 * interpreter searches (src/library/wasm_symtab.cpp): sorted, every sixteenth name whole,
 * the others as the number of bytes they share with the one before and the rest. */
export function nativeNames(wasm, { atLeast = 100_000 } = {}) {
  let best = new Set();
  const anchor = Buffer.from("initialize_Init\0\x0f_", "latin1"); // the first name, and the second one's start
  for (let at = wasm.indexOf(anchor); at >= 0; at = wasm.indexOf(anchor, at + 1)) {
    const names = new Set();
    for (let p = at, before = "", i = 0; p < wasm.length; i++) {
      const whole = i % BLOCK === 0, end = wasm.indexOf(0, whole ? p : p + 1);
      if (end < 0 || end - p > 4096 || (!whole && wasm[p] > before.length)) break;
      const name = whole ? wasm.latin1Slice(p, end) : before.slice(0, wasm[p]) + wasm.latin1Slice(p + 1, end);
      if (name <= before) break; // past the table's end
      names.add(name);
      before = name;
      p = end + 1;
    }
    if (names.size > best.size) best = names;
  }
  if (best.size < atLeast) throw new NotTrimmable(`the runtime's table of native functions was not found (${best.size} names)`);
  return best;
}

/* The C name of a Lean name, as src/Lean/Compiler/NameMangling.lean makes it. */
const escape = (s) => s.replace(/[^A-Za-z0-9]/gu, (c) => {
  if (c === "_") return "__";
  const n = c.codePointAt(0), hex = (width) => n.toString(16).padStart(width, "0");
  return n < 0x100 ? `_x${hex(2)}` : n < 0x10000 ? `_u${hex(4)}` : `_U${hex(8)}`;
});
const AMBIGUOUS = /^_*($|[0-9]|x[0-9a-f]{2}|u[0-9a-f]{4}|U[0-9a-f]{8})/;
/** `parts`: a name's components, strings and numbers. */
export function mangle(parts) {
  let out = "";
  parts.forEach((part, i) => {
    if (typeof part === "number") { out += i ? `_${part}_` : `${part}_`; return; }
    const m = escape(part), before = parts[i - 1];
    if (i === 0) out = (AMBIGUOUS.test(m) ? "00" : "") + m;
    else out += (typeof before === "string" && before.endsWith("_")) || AMBIGUOUS.test(m) ? `_00${m}` : `_${m}`;
  });
  return out;
}
const boxed = (symbol) => symbol + (symbol.endsWith("__") ? "_00__boxed" : "___boxed");

// ------------------------------------------------------------------- the region --

/** The region without what no level can use, and what went: `{ region, dropped }`. The
 * argument's bytes are changed on the way. `native`: nativeNames of the runtime the region
 * was baked with. Throws NotTrimmable for a region it does not know its way in. */
export function trimRegion(bytes, native) {
  const { words, count, root, modules, toModule: maps, isBoxed, object, header, field, element, length, isArray, isRecord, firstChild, children, nameParts, keep, buckets, keepKeys, write } = openRegion(bytes);

  // How the walk over what stays treats an object:
  const GONE = 1; //      an array: the empty one in its place
  const INDEX = 2; //     an array that lists helpers: without those that go, which are its elements' first fields
  const NAMES = 3; //     the same, its elements the names themselves
  const LINK = 4; //      a link of the map from names: without a helper that goes, on to the next
  const NATIVE = 5; //    a declaration with machine code: without its body
  const HELPERS = 6; //   the name of a helper no one has asked for yet
  const role = new Uint8Array(count);
  const listed = new Map(); // a helper's name: the objects that go or stay with it
  const indexes = new Set(), nameLists = new Set(), declared = new Map();
  const dropped = { bodies: 0, helpers: 0, compilerCode: 0, sourceRanges: 0 };
  const together = (name, o) => { const l = listed.get(name); if (l) l.push(o); else listed.set(name, [o]); };

  for (const { path, data } of modules) {
    nameLists.add(object(field(data, 3)));
    const entries = object(field(data, 4));
    for (let i = 0; i < length(entries); i++) {
      const pair = object(element(entries, i)), list = object(field(pair, 1)), extension = nameParts(object(field(pair, 0)))?.join(".");
      if (!isArray(field(pair, 1)) || !length(list)) continue;
      if (LCNF.has(extension)) { if (role[list] !== GONE) dropped.compilerCode++; role[list] = GONE; }
      else if (extension === SOURCE_RANGES && path.endsWith(".olean.server")) { if (role[list] !== GONE) dropped.sourceRanges++; role[list] = GONE; }
      else if (extension === IR || extension === SIGNATURES) {
        if (indexes.has(list)) continue;
        indexes.add(list);
        role[list] = INDEX;
        if (extension === SIGNATURES) continue;
        for (let k = 0; k < length(list); k++) {
          const decl = object(element(list, k)), name = object(field(decl, 0)), full = nameParts(name), h = header(decl);
          if (!full || !(isRecord(decl, 5) || h >>> 24 === 1)) throw new NotTrimmable("a function's declaration in it is not one these rules know");
          const dotted = full.join("."), other = declared.get(dotted);
          if (other !== undefined && other !== name) throw new NotTrimmable(`it holds the name ${dotted} twice`);
          declared.set(dotted, name);
          if (!CORE.test(path)) continue;
          const helper = HELPER.test(dotted), symbol = `l_${mangle(full)}`;
          const hasCode = h >>> 24 === 0 && (native.has(symbol) || native.has(boxed(symbol)));
          if (hasCode) role[decl] = NATIVE;
          if (helper && path.endsWith(".ir") && h >>> 24 === 0) role[name] = HELPERS;
        }
      }
    }
  }
  if (!dropped.compilerCode && !indexes.size) throw new NotTrimmable("no compiled code was found in its modules");
  for (const list of indexes) for (let k = 0; k < length(list); k++) {
    const o = object(element(list, k)), name = object(field(o, 0));
    if (role[name] === HELPERS) together(name, o);
  }
  for (const list of nameLists) role[list] = NAMES;
  for (const map of maps) {
    const list = buckets(map);
    for (let i = 0; i < length(list); i++) for (let w = element(list, i); !isBoxed(w); w = field(object(w), 2)) role[object(w)] = LINK;
  }

  // Everything that stays, from the root. A helper's name met on the way is one that
  // something names: it stays, with all that is listed under it.
  const reached = new Uint8Array(count);
  const stack = new Stack();
  const visit = (o) => {
    if (reached[o]) return;
    reached[o] = 1;
    if (role[o] === HELPERS) { role[o] = 0; for (const with_ of listed.get(o) ?? []) visit(with_); }
    stack.push(o);
  };
  const goes = (name) => role[name] === HELPERS;
  const goesWith = (o) => goes(object(field(o, 0)));
  visit(root);
  while (stack.n) {
    const o = stack.a[--stack.n], r = role[o], n = children(o), at = firstChild(o);
    if (r === LINK && goes(object(field(o, 0)))) { if (!isBoxed(field(o, 2))) visit(object(field(o, 2))); continue; }
    for (let i = 0; i < n; i++) {
      const w = at + 2 * i;
      if (isBoxed(w) || (r === NATIVE && i === 3)) continue;
      const child = object(w);
      if (role[child] === GONE || (r === INDEX && goesWith(child)) || (r === NAMES && goes(child))) continue;
      visit(child);
    }
  }

  // The changes, in place.
  for (const list of indexes) {
    for (let k = 0; k < length(list); k++) {
      const decl = object(element(list, k));
      if (role[decl] !== NATIVE) continue;
      words[field(decl, 3)] = FN_BODY_UNREACHABLE; words[field(decl, 3) + 1] = 0;
      role[decl] = 0;
      dropped.bodies++;
    }
    keep(list, (o) => !goesWith(o));
  }
  for (const list of nameLists) keep(list, (o) => !goes(o));
  for (const map of maps) dropped.helpers = Math.max(dropped.helpers, keepKeys(map, (name) => !goes(name)));
  return { region: write({ isGone: (o) => role[o] === GONE }), dropped };
}
