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
 * The region is written again in the order of the compactor's own walk, which
 * wasm/region-codec asks for. A region with nothing to drop comes out byte for byte. */

/** This is not a region these rules know: it is served as it was baked. */
export class NotTrimmable extends Error {}

const FIRST = 0x68, H_BASE = 0x50, H_END = 0x58, H_ROOT = 0x60, CLOSURE_BIAS = 0x58;
const CLOSURE = 245, ARRAY = 246, SCALAR_ARRAY = 248, STRING = 249, BIGNUM = 250;
/** Lean's constructor objects by header: tag, number of object fields, size in bytes. */
const shape = (tag, fields, bytes) => (tag << 24 | fields << 16 | bytes) >>> 0;
const KERNEL_ENV = shape(0, 8, 73), HEADER = shape(0, 8, 77);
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

/** A list of numbers that grows without copying itself for every one. */
class Stack {
  constructor() { this.a = new Uint32Array(1 << 16); this.n = 0; }
  push(v) { if (this.n === this.a.length) { const b = new Uint32Array(2 * this.n); b.set(this.a); this.a = b; } this.a[this.n++] = v; }
}

/** The region without what no level can use, and what went: `{ region, dropped }`. The
 * argument's bytes are changed on the way. `native`: nativeNames of the runtime the region
 * was baked with. Throws NotTrimmable for a region it does not know its way in.
 *
 * An object is known by its place in units of eight bytes, `o`; a pointer is that place
 * and the region's base. */
export function trimRegion(bytes, native) {
  const total = bytes.length;
  if (total < FIRST + 8 || bytes.toString("latin1", 0, 5) !== "olean" || bytes.byteOffset & 7) throw new NotTrimmable("it is not a compacted region");
  const view = new DataView(bytes.buffer, bytes.byteOffset, total);
  const base = view.getBigUint64(H_BASE, true), end = Number(view.getBigUint64(H_END, true)) + H_ROOT;
  if (end > total - 4 || end & 7 || total >= 2 ** 32) throw new NotTrimmable("its sizes do not fit");
  const words = new Uint32Array(bytes.buffer, bytes.byteOffset, total >>> 2), low = Number(base & 0xffffffffn), high = Number(base >> 32n);
  const baseHigh = (offset) => (low + offset >= 2 ** 32 ? high + 1 : high);

  const isBoxed = (w) => (words[w] & 1) === 1;
  /** The object a pointer at word `w` points at. */
  const object = (w) => ((words[w] - low) >>> 0) / 8;
  const header = (o) => words[2 * o + 1];
  const tag = (o) => words[2 * o + 1] >>> 24;
  /** The word of field `i` of a constructor, of element `i` of an array. */
  const field = (o, i) => 2 * o + 2 + 2 * i;
  const element = (o, i) => 2 * o + 6 + 2 * i;
  const length = (o) => words[2 * o + 2];
  const point = (w, o) => { const at = 8 * o; words[w] = low + at; words[w + 1] = baseHigh(at); };
  /** A record with this many fields that are objects (what else it holds may differ). */
  const isRecord = (o, fields) => header(o) >>> 16 === fields;
  const isArray = (w) => !isBoxed(w) && tag(object(w)) === ARRAY;
  const sizeInWords = (o) => {
    const h = header(o), t = h >>> 24;
    const b = t === ARRAY ? 24 + 8 * length(o) : t === SCALAR_ARRAY ? 24 + length(o) * (h >>> 16 & 255) : t === STRING ? 32 + length(o) : h & 0xffff;
    return 2 * Math.ceil(b / 8);
  };
  const firstChild = (o) => (tag(o) === ARRAY || tag(o) === CLOSURE ? element(o, 0) : field(o, 0));
  const children = (o) => {
    const h = header(o), t = h >>> 24;
    return t < CLOSURE ? h >>> 16 & 255 : t === ARRAY ? length(o) : t === CLOSURE ? ((h & 0xffff) - 24) / 8 : t > BIGNUM && t < 254 ? 1 : 0;
  };
  const text = (o) => bytes.toString("utf8", 8 * o + 32, 8 * o + 31 + length(o));

  const parts = new Map();
  /** A name's components; what is no name gives null. */
  const nameParts = (o) => {
    const chain = [];
    for (let n = o, w; ; n = object(w)) {
      const known = parts.get(n);
      if (known) { chain.push(...known.toReversed()); break; }
      const h = header(n), last = field(n, 1);
      if (h === shape(1, 2, 32) && !isBoxed(last) && tag(object(last)) === STRING) chain.push(text(object(last)));
      else if (h === shape(2, 2, 32) && isBoxed(last)) chain.push((words[last] >>> 1) + words[last + 1] * 2 ** 31);
      else return null;
      if (isBoxed(w = field(n, 0))) break;
    }
    const all = chain.reverse();
    parts.set(o, all);
    return all;
  };

  // The environments the region holds, the one players get and earlier ones that Lean's
  // state still points at, by the shape of the kernel's record of one; in each the files it
  // was made from and the map from a declaration to its module.
  const files = new Set(), maps = new Set();
  let empty = 0;
  for (let o = FIRST / 8; o < end / 8; o += sizeInWords(o) / 2) {
    const h = header(o);
    if (!empty && h >>> 24 === ARRAY && length(o) === 0) empty = o;
    if (h !== KERNEL_ENV || isBoxed(field(o, 2)) || isBoxed(field(o, 7)) || header(object(field(o, 7))) !== HEADER) continue;
    maps.add(object(field(o, 2)));
    files.add(object(field(object(field(o, 7)), 2)));
  }
  const modules = []; // { path, data }
  for (const list of files) for (let i = 0; tag(list) === ARRAY && i < length(list); i++) {
    const file = object(element(list, i)), data = object(field(file, 1));
    if (!isRecord(file, 2) || tag(object(field(file, 0))) !== STRING || !isRecord(data, 5) || !isArray(field(data, 3)) || !isArray(field(data, 4))) throw new NotTrimmable("its list of module files is not one these rules know");
    modules.push({ path: text(object(field(file, 0))), data });
  }
  if (!modules.length || !empty) throw new NotTrimmable("no environment with its module files was found in it");

  // How the walk over what stays treats an object:
  const GONE = 1; //      an array: the empty one in its place
  const INDEX = 2; //     an array that lists helpers: without those that go, which are its elements' first fields
  const NAMES = 3; //     the same, its elements the names themselves
  const LINK = 4; //      a link of the map from names: without a helper that goes, on to the next
  const NATIVE = 5; //    a declaration with machine code: without its body
  const HELPERS = 6; //   the name of a helper no one has asked for yet
  const role = new Uint8Array(end / 8);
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
    const buckets = object(field(map, 1));
    if (!isArray(field(map, 1)) || !isBoxed(field(map, 0))) throw new NotTrimmable("its map from names to modules is not one these rules know");
    for (let i = 0; i < length(buckets); i++) for (let w = element(buckets, i); !isBoxed(w); w = field(object(w), 2)) role[object(w)] = LINK;
  }

  // Everything that stays, from the root. A helper's name met on the way is one that
  // something names: it stays, with all that is listed under it.
  const placed = new Uint32Array(end / 8);
  const stack = new Stack();
  const visit = (o) => {
    if (placed[o]) return;
    placed[o] = 1;
    if (role[o] === HELPERS) { role[o] = 0; for (const with_ of listed.get(o) ?? []) visit(with_); }
    stack.push(o);
  };
  const goes = (name) => role[name] === HELPERS;
  const goesWith = (o) => goes(object(field(o, 0)));
  visit(object(H_ROOT / 4));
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
  const keep = (list, stays) => {
    let k = 0;
    for (let i = 0; i < length(list); i++) {
      const w = element(list, i);
      if (!isBoxed(w) && !stays(object(w))) continue;
      const to = element(list, k++);
      words[to] = words[w]; words[to + 1] = words[w + 1];
    }
    words[2 * list + 2] = words[2 * list + 4] = k; // its size and its capacity
  };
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
  for (const map of maps) {
    const buckets = object(field(map, 1));
    let gone = 0;
    for (let i = 0; i < length(buckets); i++) for (let w = element(buckets, i); !isBoxed(w); ) {
      const next = field(object(w), 2);
      if (goes(object(field(object(w), 0)))) { words[w] = words[next]; words[w + 1] = words[next + 1]; gone++; } else w = next;
    }
    words[field(map, 0)] -= 2 * gone;
    dropped.helpers = Math.max(dropped.helpers, gone);
  }

  // The region again, children first, each object once: the compactor's walk.
  placed.fill(0);
  const outBytes = Buffer.from(new ArrayBuffer(Math.ceil(total / 8) * 8)), out = new Uint32Array(outBytes.buffer), closures = new Stack(), open = new Stack(), next = new Stack();
  bytes.copy(outBytes, 0, 0, FIRST);
  const enter = (o) => { open.push(o); next.push(0); };
  let top = FIRST / 4;
  enter(object(H_ROOT / 4));
  while (open.n) {
    const o = open.a[open.n - 1], i = next.a[next.n - 1], n = children(o), at = firstChild(o);
    if (i < n) {
      next.a[next.n - 1]++;
      const w = at + 2 * i;
      if (isBoxed(w)) continue;
      let child = object(w);
      if (role[child] === GONE) child = empty;
      if (!placed[child]) enter(child);
      continue;
    }
    const size = sizeInWords(o), shift = top - 2 * o;
    for (let w = 2 * o; w < 2 * o + size; w++) out[w + shift] = words[w];
    for (let w = at; w < at + 2 * n; w += 2) {
      if (isBoxed(w)) continue;
      const child = object(w), place = 8 * placed[role[child] === GONE ? empty : child];
      out[w + shift] = low + place; out[w + shift + 1] = baseHigh(place);
    }
    if (tag(o) === BIGNUM) { const digits = 4 * top + 32; out[top + 6] = low + digits; out[top + 7] = baseHigh(digits); }
    if (tag(o) === CLOSURE) closures.push(4 * top - CLOSURE_BIAS);
    placed[o] = top / 2;
    top += size;
    open.n--; next.n--;
  }
  const newEnd = 4 * top, head = new DataView(outBytes.buffer), root = placed[object(H_ROOT / 4)];
  head.setBigUint64(H_END, BigInt(newEnd - H_ROOT), true);
  head.setBigUint64(H_ROOT, base + 8n * BigInt(root), true);
  // The tail: where the closures are, and what the runtime wrote after that.
  const listEnd = end + 4 + 8 * view.getUint32(end, true);
  if (listEnd > total) throw new NotTrimmable("its list of closures does not fit");
  head.setUint32(newEnd, closures.n, true);
  for (let i = 0; i < closures.n; i++) { out[top + 1 + 2 * i] = closures.a[i]; out[top + 2 + 2 * i] = 0; }
  const newListEnd = newEnd + 4 + 8 * closures.n;
  bytes.copy(outBytes, newListEnd, listEnd, total);
  return { region: outBytes.subarray(0, newListEnd + total - listEnd), dropped };
}
