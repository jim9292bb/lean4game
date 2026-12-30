/* A small compacted region for the tests, written as Lean 4.36's compactor writes one
 * (src/runtime/compact.cpp): names, levels and expressions with their cached hashes,
 * arrays, strings, scalar arrays, big numbers, closures, a thunk, a reference, in the order
 * of its walk. */
const BASE = 0x30cec1ec0000n, HEADER = 0x68, M64 = (1n << 64n) - 1n;

/** Objects are plain values: a number is a boxed scalar; `{ tag, slots, raw }` a
 * constructor; `{ array }`, `{ string }`, `{ bytes }`, `{ closure }`, `{ thunk }`, `{ ref }`,
 * `{ digits }` (a big number's, 32 bits each) the others.
 * The same value twice is the same object. */
export const ctor = (tag, slots, raw = Buffer.alloc(0)) => ({ tag, slots, raw });
const u64 = (...v) => { const b = Buffer.alloc(8 * v.length); v.forEach((x, i) => b.writeBigUInt64LE(BigInt(x) & M64, 8 * i)); return b; };

/** The region with this root, for the address `base`. */
export function region(root, base = BASE) {
  const chunks = [], placed = new Map(), closures = [];
  let at = HEADER;
  const word = (v) => (typeof v === "number" ? BigInt(v) * 2n + 1n : base + BigInt(placed.get(v)));
  const kids = (o) => o.slots ?? o.array ?? o.closure ?? (o.thunk !== undefined ? [o.thunk] : o.ref !== undefined ? [o.ref] : []);
  const head = (cs, other, tag) => { const b = Buffer.alloc(8); b.writeUInt16LE(cs, 4); b[6] = other; b[7] = tag; return b; };
  const bytesOf = (o) => {
    if (o.slots) return Buffer.concat([head(8 + 8 * o.slots.length + o.raw.length, o.slots.length, o.tag), u64(...o.slots.map(word)), o.raw]);
    if (o.array) return Buffer.concat([head(1, 0, 246), u64(o.array.length, o.array.length, ...o.array.map(word))]);
    if (o.closure) return Buffer.concat([head(24 + 8 * o.closure.length, 0, 245), u64(o.fn ?? 77, 0x20003 + o.closure.length * 65536, ...o.closure.map(word))]);
    if (o.string !== undefined) { const s = Buffer.from(o.string + "\0"); return Buffer.concat([head(1, 0, 249), u64(s.length, s.length, [...o.string].length), s]); }
    if (o.bytes) return Buffer.concat([head(1, 1, 248), u64(o.bytes.length, o.bytes.length), o.bytes]);
    if (o.digits) return Buffer.concat([head(32 + 4 * o.digits.length, 0, 250), u64(0, o.digits.length, base + BigInt(at + 32)), Buffer.from(Uint32Array.from(o.digits).buffer)]);
    if (o.ref !== undefined) return Buffer.concat([head(16, 0, 253), u64(word(o.ref))]);
    return Buffer.concat([head(24, 0, 251), u64(word(o.thunk), 0)]);
  };
  const stack = [{ o: root, next: 0 }];
  while (stack.length) { // children first, an object once
    const f = stack.at(-1), child = kids(f.o)[f.next++];
    if (child !== undefined) { if (typeof child !== "number" && !placed.has(child)) stack.push({ o: child, next: 0 }); continue; }
    stack.pop();
    placed.set(f.o, at);
    if (f.o.closure) closures.push(at - 0x58);
    const b = bytesOf(f.o), padded = Buffer.concat([b, Buffer.alloc(-b.length & 7)]);
    chunks.push(padded);
    at += padded.length;
  }
  const header = Buffer.alloc(HEADER), count = Buffer.alloc(4);
  header.write("olean");
  header.writeBigUInt64LE(base, 0x50);
  header.writeBigUInt64LE(BigInt(at - 0x60), 0x58);
  header.writeBigUInt64LE(base + BigInt(placed.get(root)), 0x60);
  count.writeUInt32LE(closures.length);
  return Buffer.concat([header, ...chunks, count, u64(...closures), Buffer.from("wasm-main")]);
}

/* The hash of a name and the data word of an expression, as Lean computes them (the
 * formulas of region-codec.c, written a second time). */
const M = 0xc6a4a7935bd1e995n, low = (x) => x & M64, u32 = (x) => x & 0xffffffffn;
const mix = (h, k) => { k = low(k * M); k ^= k >> 47n; k ^= M; return low((h ^ k) * M); };
function stringHash(s) {
  const b = Buffer.from(s), n = b.length & ~7;
  let h = 11n ^ low(BigInt(b.length) * M);
  for (let i = 0; i < n; i += 8) { let k = low(b.readBigUInt64LE(i) * M); k ^= k >> 47n; h = low((h ^ low(k * M)) * M); }
  if (b.length > n) h = low((h ^ [...b.subarray(n)].reduce((t, c, i) => t | (BigInt(c) << BigInt(8 * i)), 0n)) * M);
  h = low((h ^ (h >> 47n)) * M);
  return h ^ (h >> 47n);
}
const field = (o) => o.raw.readBigUInt64LE(0), max = (a, b) => (a > b ? a : b), depth = (x) => (x >> 32n) & 255n, range = (x) => x >> 44n;
const nameHash = (o) => (o === 0 ? 1723n : field(o));
const data = (hash, loose, d) => u32(hash) | (d > 255n ? 255n : d) << 32n | loose << 44n;
export const name = (parent, part) => (typeof part === "number" ? ctor(2, [parent, part], u64(mix(nameHash(parent), BigInt(part)))) : ctor(1, [parent, part], u64(mix(nameHash(parent), stringHash(part.string)))));
export const bvar = (i) => ctor(0, [i], u64(data(mix(7n, BigInt(i)), BigInt(i + 1), 0n)));
export const app = (f, a) => { const x = field(f), y = field(a); return ctor(5, [f, a], u64(data(mix(x, y), max(range(x), range(y)), max(depth(x), depth(y)) + 1n))); };
export function lam(binder, type, body) {
  const x = field(type), y = field(body), d = max(depth(x), depth(y)) + 1n, r = range(y);
  return ctor(6, [binder, type, body], Buffer.concat([u64(data(mix(d, mix(u32(x), u32(y))), max(range(x), r ? r - 1n : 0n), d)), Buffer.from([0])]));
}

/** A region of a few hundred kilobytes with most kinds of objects. With `lawful`, names
 * and expressions carry the fields Lean gives them; without, arbitrary ones. */
export function sampleRegion({ size = 3000, seed = 1, lawful = true, base = BASE } = {}) {
  let r = seed;
  const rnd = (n) => { r = (Math.imul(r, 1103515245) + 12345) >>> 0; return (r >>> 8) % n; };
  const any = (o) => { if (!lawful) o.raw.writeBigUInt64LE(low(BigInt(rnd(1 << 24)) * 0x9E3779B97F4A7C15n * BigInt(1 + rnd(1 << 24)))); return o; };
  const strings = Array.from({ length: 60 }, (_, i) => ({ string: ["x", "Mathlib", "ℝ³ → ℝ", "", "a longer name, over eight bytes"][i % 5] + (i > 4 ? i : "") }));
  const names = [0], some = () => names[1 + rnd(names.length - 1)];
  for (let i = 0; i < size / 6; i++) names.push(any(name(names[rnd(names.length)], i % 7 ? strings[rnd(60)] : i)));
  const exprs = [any(bvar(0)), any(bvar(1))], pick = () => exprs[exprs.length - 1 - Math.min(rnd(40), exprs.length - 1)];
  const rows = [];
  for (let i = 0; i < size; i++) {
    exprs.push(any(i % 5 ? app(pick(), pick()) : lam(some(), pick(), pick())));
    if (i % 10 === 0) rows.push(ctor(0, [some(), pick(), { array: Array.from({ length: rnd(6) }, pick) }], Buffer.from([1, i & 255, 0])));
    if (i % 100 === 0) rows.push({ closure: [pick(), rnd(9)], fn: 1000 + rnd(5) }, { thunk: pick() }, { bytes: Buffer.from(Array.from({ length: rnd(30) }, () => rnd(256))) }, { digits: Array.from({ length: 2 + rnd(3) }, () => 1 + rnd(1 << 24)) }, { ref: pick() });
  }
  return region(ctor(0, [{ array: rows }, { array: [] }, 5]), base);
}

// ------------------------------------------------- for the tests of what is taken out --

const names = new Map(), strings = new Map();
export const str = (s) => { if (!strings.has(s)) strings.set(s, { string: s }); return strings.get(s); };
/** The one object for a name, given with dots; a component of digits is a number. */
export function n(dotted) {
  if (!names.has(dotted)) {
    const at = dotted.lastIndexOf("."), last = dotted.slice(at + 1);
    names.set(dotted, name(at < 0 ? 0 : n(dotted.slice(0, at)), /^\d+$/.test(last) ? Number(last) : str(last)));
  }
  return names.get(dotted);
}
export const array = (...a) => ({ array: a });
/** The bytes where the words of a region can be read. */
export const aligned = (b) => { const a = Buffer.from(new ArrayBuffer(b.length)); b.copy(a); return a; };
/** What a region holds, read back from its bytes: each object as text, from the root. */
export function read(raw) {
  const base = raw.readBigUInt64LE(0x50), seen = new Map();
  const at = (p) => Number(p - base), word = (o) => raw.readBigUInt64LE(o);
  const show = (p) => {
    if (p & 1n) return Number(p >> 1n);
    const o = at(p);
    if (seen.has(o)) return seen.get(o);
    const tag = raw[o + 7], fields = raw[o + 6], list = (from, k) => Array.from({ length: k }, (_, i) => show(word(o + from + 8 * i)));
    let v;
    if (tag === 249) v = raw.toString("utf8", o + 32, o + 31 + Number(word(o + 8)));
    else if (tag === 246) v = list(24, Number(word(o + 8)));
    else if (tag === 245) v = { closure: list(24, (raw.readUInt16LE(o + 4) - 24) / 8) };
    else if (tag === 253) v = { ref: list(8, 1) };
    else if (tag === 250) v = { digits: raw.toString("hex", at(word(o + 24)), at(word(o + 24)) + 12) };
    else {
      const [a, b] = fields === 2 ? list(8, 2) : [];
      const isName = fields === 2 && raw.readUInt16LE(o + 4) === 32 && (tag === 1 || tag === 2) && (typeof b === "string" || tag === 2);
      v = isName ? `${a === 0 ? "" : `${a}.`}${b}` : { tag, fields: list(8, fields) };
    }
    seen.set(o, v);
    return v;
  };
  return show(word(0x60));
}
/** The bytes of the runtime's table of native functions (gen-exports.py's front coding). */
export function runtimeTable(names) {
  const out = [];
  let before = "";
  [...names].sort((a, b) => (a < b ? -1 : 1)).forEach((n, i) => {
    let shared = 0;
    while (i % 16 && shared < Math.min(before.length, n.length, 255) && before[shared] === n[shared]) shared++;
    out.push(...(i % 16 ? [Buffer.from([shared])] : []), Buffer.from(`${n.slice(i % 16 ? shared : 0)}\0`));
    before = n;
  });
  return Buffer.concat([Buffer.from("\0asm, code, initialize_Init\0 and other strings\0"), ...out, Buffer.from("\0\0after the table\0")]);
}
