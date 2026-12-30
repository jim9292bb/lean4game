/* A compacted region of Lean's (the memory image a .snapz holds) as objects that can be
 * read, and written again without some of them. scripts/trim-region.mjs and
 * scripts/prune-region.mjs say what goes.
 *
 * An object is known by its place in units of eight bytes, `o`; a pointer is that place
 * and the region's base; `w` is the place of a field, in words of four bytes. */

/** This is not a region these rules know: it is served as it was baked. */
export class NotTrimmable extends Error {}

export const FIRST = 0x68; // the first object
const H_BASE = 0x50, H_END = 0x58, H_ROOT = 0x60, CLOSURE_BIAS = 0x58;
export const CLOSURE = 245, ARRAY = 246, SCALAR_ARRAY = 248, STRING = 249, BIGNUM = 250;
/** Lean's constructor objects by header: tag, number of object fields, size in bytes. */
export const shape = (tag, fields, bytes) => (tag << 24 | fields << 16 | bytes) >>> 0;
export const NAME_STR = shape(1, 2, 32), NAME_NUM = shape(2, 2, 32);
const KERNEL_ENV = shape(0, 8, 73), HEADER = shape(0, 8, 77);

/** A list of numbers that grows without copying itself for every one. */
export class Stack {
  constructor(room = 1 << 16) { this.a = new Uint32Array(room); this.n = 0; }
  push(v) { if (this.n === this.a.length) { const b = new Uint32Array(2 * this.n); b.set(this.a); this.a = b; } this.a[this.n++] = v; }
}

/** The region in `bytes` (which has to begin at a multiple of eight). */
export function openRegion(bytes) {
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
  const isArray = (w) => !isBoxed(w) && tag(object(w)) === ARRAY;
  /** A record with this many fields that are objects (what else it holds may differ). */
  const isRecord = (o, fields) => header(o) >>> 16 === fields;
  const sizeInWords = (o) => {
    const h = header(o), t = h >>> 24;
    const b = t === ARRAY ? 24 + 8 * length(o) : t === SCALAR_ARRAY ? 24 + length(o) * (h >>> 16 & 255) : t === STRING ? 32 + length(o) : h & 0xffff;
    return 2 * Math.ceil(b / 8);
  };
  const next = (o) => o + sizeInWords(o) / 2;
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
      if (h === NAME_STR && !isBoxed(last) && tag(object(last)) === STRING) chain.push(text(object(last)));
      else if (h === NAME_NUM && isBoxed(last)) chain.push((words[last] >>> 1) + words[last + 1] * 2 ** 31);
      else return null;
      if (isBoxed(w = field(n, 0))) break;
    }
    const all = chain.reverse();
    parts.set(o, all);
    return all;
  };

  // The environments the region holds, the one players get and earlier ones that Lean's
  // state still points at, by the shape of the kernel's record of one: in each the files it
  // was made from, the map from a declaration to its module, and the declarations by name.
  const files = new Set(), toModule = new Set(), byName = new Set();
  let empty = 0;
  for (let o = FIRST / 8; o < end / 8; o = next(o)) {
    const h = header(o);
    if (!empty && h >>> 24 === ARRAY && length(o) === 0) empty = o;
    if (h !== KERNEL_ENV || isBoxed(field(o, 2)) || isBoxed(field(o, 7)) || header(object(field(o, 7))) !== HEADER) continue;
    toModule.add(object(field(o, 2)));
    if (!isBoxed(field(o, 0)) && !isBoxed(field(object(field(o, 0)), 0))) byName.add(object(field(object(field(o, 0)), 0)));
    files.add(object(field(object(field(o, 7)), 2)));
  }
  const modules = []; // { path, data }
  for (const list of files) for (let i = 0; tag(list) === ARRAY && i < length(list); i++) {
    const file = object(element(list, i)), data = object(field(file, 1));
    if (!isRecord(file, 2) || tag(object(field(file, 0))) !== STRING || !isRecord(data, 5) || !isArray(field(data, 3)) || !isArray(field(data, 4))) throw new NotTrimmable("its list of module files is not one these rules know");
    modules.push({ path: text(object(field(file, 0))), data });
  }
  if (!modules.length || !empty) throw new NotTrimmable("no environment with its module files was found in it");

  // ------------------------------------------------------------------- changes --

  /** A list with only the elements that stay, in place. */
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
  const buckets = (map) => {
    if (!isArray(field(map, 1)) || !isBoxed(field(map, 0))) throw new NotTrimmable("its map from names to modules is not one these rules know");
    return object(field(map, 1));
  };
  /** A map from names without the names that go; how many went. */
  const keepKeys = (map, stays) => {
    const list = buckets(map);
    let gone = 0;
    for (let i = 0; i < length(list); i++) for (let w = element(list, i); !isBoxed(w); ) {
      const next = field(object(w), 2);
      if (!stays(object(field(object(w), 0)))) { words[w] = words[next]; words[w + 1] = words[next + 1]; gone++; } else w = next;
    }
    words[field(map, 0)] -= 2 * gone;
    return gone;
  };

  /** What the root still reaches, as a region of its own: children first, each object once,
   * the compactor's walk, which wasm/region-codec asks for. `isGone(o)`: the empty array
   * stands in this one's place. `follow(w)`: the word to read instead of `w`.
   * `placed`: a zeroed Uint32Array with room for every object, when there is one to reuse. */
  function write({ isGone = () => false, follow = (w) => w, placed = new Uint32Array(end / 8) } = {}) {
    const outBytes = Buffer.from(new ArrayBuffer(Math.ceil(total / 8) * 8)), out = new Uint32Array(outBytes.buffer), closures = new Stack(), open = new Stack(), at = new Stack();
    bytes.copy(outBytes, 0, 0, FIRST);
    const enter = (o) => { open.push(o); at.push(0); };
    let top = FIRST / 4;
    enter(object(H_ROOT / 4));
    while (open.n) {
      const o = open.a[open.n - 1], i = at.a[at.n - 1], n = children(o), first = firstChild(o);
      if (i < n) {
        at.a[at.n - 1]++;
        const w = follow(first + 2 * i);
        if (isBoxed(w)) continue;
        let child = object(w);
        if (isGone(child)) child = empty;
        if (!placed[child]) enter(child);
        continue;
      }
      const size = sizeInWords(o), shift = top - 2 * o;
      for (let w = 2 * o; w < 2 * o + size; w++) out[w + shift] = words[w];
      for (let to = first; to < first + 2 * n; to += 2) {
        const w = follow(to);
        if (isBoxed(w)) { out[to + shift] = words[w]; out[to + shift + 1] = words[w + 1]; continue; }
        const child = object(w), place = 8 * placed[isGone(child) ? empty : child];
        out[to + shift] = low + place; out[to + shift + 1] = baseHigh(place);
      }
      if (tag(o) === BIGNUM) { const digits = 4 * top + 32; out[top + 6] = low + digits; out[top + 7] = baseHigh(digits); }
      if (tag(o) === CLOSURE) closures.push(4 * top - CLOSURE_BIAS);
      placed[o] = top / 2;
      top += size;
      open.n--; at.n--;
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
    return outBytes.subarray(0, newListEnd + total - listEnd);
  }

  return {
    bytes, words, count: end / 8, root: object(H_ROOT / 4), modules, toModule, byName,
    isBoxed, object, header, tag, field, element, length, isArray, isRecord, next, firstChild, children, text, nameParts,
    keep, buckets, keepKeys, write,
  };
}
