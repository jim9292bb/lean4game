// Run: node --test scripts/region-codec.test.mjs
// The codec of a snapshot's graph parts (wasm/region-codec) through its Node side:
// what it encodes decodes to the same bytes whatever the segments; a damaged part never
// decodes to something else unnoticed; a region it does not know is refused.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import test from "node:test";
import { GRAPH_FORMAT } from "../infra/site-objects.mjs";
import { RegionRefused, decodeRegion, encodeRegion } from "./region-codec.mjs";
import { ctor, region, sampleRegion } from "./sample-region.mjs";

const encode = (raw, slice = 1 << 16, base = undefined) => encodeRegion(raw.length, (v) => { v.set(raw); }, { slice, threads: 2, base });
const bufferOf = (v) => Buffer.from(v.buffer, v.byteOffset, v.length);
const decode = async (copy) => bufferOf((await decodeRegion(copy, { threads: 2 })).region);
const file = (rel) => readFileSync(new URL(`../${rel}`, import.meta.url));

test("a region comes back byte for byte, in one segment or in many", async () => {
  for (const lawful of [true, false]) {
    const raw = sampleRegion({ lawful });
    for (const slice of [1 << 24, 1 << 16, 1 << 12]) {
      const copy = await encode(raw, slice);
      assert.equal(copy.parts.length > 2, slice < raw.length, `${copy.parts.length} parts`);
      assert.ok((await decode(copy)).equals(raw), `slice ${slice}`);
    }
  }
});

test("with an address, the parts hold the region Lean would have baked there", async () => {
  const raw = sampleRegion();
  for (const base of [56692736n, 1n << 32n, (1n << 40n) + 8n, 0x7ffe00000000n]) { // Lean's in a browser is below 2^32, where the decoder's own ids are
    const there = sampleRegion({ base });
    assert.ok(!there.equals(raw));
    for (const slice of [1 << 24, 1 << 13]) {
      const { region: back, moveTo } = await decodeRegion(await encode(raw, slice, base), { threads: 2 });
      assert.ok(bufferOf(back).equals(there), `at ${base}, slice ${slice}`);
      moveTo(raw.readBigUInt64LE(0x50));
      assert.ok(bufferOf(back).equals(raw), `and back from ${base}`);
    }
  }
});

test("the strings are beside the parts, each with its 0, in the region's order", async () => {
  const said = ["first", "第二個", "", "third"], raw = region(ctor(0, said.map((string) => ({ string }))));
  const { parts, text } = await encode(raw, 1 << 14);
  assert.equal(text.toString(), said.map((s) => `${s}\0`).join(""));
  assert.ok(!Buffer.concat(parts).includes("first"));
  assert.ok((await decode({ parts, text })).equals(raw));
});

test("the fields Lean computes are not in the parts", async () => {
  const size = async (lawful) => (await encode(sampleRegion({ lawful }), 1 << 24)).parts.reduce((n, p) => n + p.length, 0);
  const [computed, sent] = [await size(true), await size(false)];
  assert.ok(sent - computed > 3000 * 6, `${computed} bytes, ${sent} with arbitrary fields`);
});

test("small and odd regions: one object, deep nesting, a wide array, padding and hashes that follow no rule", async () => {
  let deep = ctor(0, [1]);
  for (let i = 0; i < 20000; i++) deep = ctor(1, [i % 3, deep]);
  const wide = { array: Array.from({ length: 5000 }, (_, i) => (i % 2 ? i : ctor(1, [i, i + 1]))) };
  for (const root of [ctor(3, [1, 2]), { array: [] }, { string: "只有一個字串" }, deep, wide, { closure: [] }, ctor(5, [ctor(5, [0, 0], Buffer.alloc(8, 0xff)), 0], Buffer.alloc(8, 0x5a))]) {
    const raw = region(root);
    assert.ok((await decode(await encode(raw, 1 << 14))).equals(raw));
  }
});

test("a damaged, missing or exchanged part is an error, never other bytes", async () => {
  const raw = sampleRegion({ size: 1500, seed: 7 }), { parts, text } = await encode(raw, 1 << 13);
  assert.ok(parts.length > 4 && text.length > 100);
  const wrong = [parts.slice(0, -1), [...parts, parts[1]], [parts[0], parts[2], parts[1], ...parts.slice(3)], parts.map((p, i) => (i === 2 ? p.subarray(0, p.length - 4) : p)), parts.map((p, i) => (i === 2 ? Buffer.alloc(0) : p))];
  for (let i = 0; i < 24; i++) { // a bit anywhere, the head included
    const p = i % 4 === 0 ? 0 : 1 + (i % (parts.length - 1)), flipped = Buffer.from(parts[p]);
    flipped[Math.floor(((i * 0.381966) % 1) * flipped.length)] ^= 1 << i % 8;
    wrong.push(parts.map((q, j) => (j === p ? flipped : q)));
  }
  const cases = wrong.map((w) => ({ parts: w, text }));
  for (const at of [0, 57, text.length - 1]) { const t = Buffer.from(text); t[at] ^= 1; cases.push({ parts, text: t }); }
  cases.push({ parts, text: text.subarray(1) }, { parts, text: Buffer.concat([text, Buffer.alloc(1)]) }, { parts, text: Buffer.alloc(0) });
  for (const [i, w] of cases.entries()) await assert.rejects(async () => { const back = await decode(w); if (back.equals(raw)) throw new Error("harmless"); }, undefined, `case ${i}`);
});

test("a region the codec does not know is refused", async () => {
  const raw = sampleRegion({ size: 200 }), edit = (f) => { const b = Buffer.from(raw); f(b); return b; };
  const first = 0x68;
  for (const [what, bytes] of Object.entries({
    "another file": Buffer.from("not a region at all, but longer than one header of one, by a little: ".repeat(3)),
    "a counted object": edit((b) => { b[first] = 1; }),
    "an unknown tag": edit((b) => { b[first + 7] = 254; }),
    "a pointer past itself": edit((b) => { b.copy(b, raw.length - 200, raw.length - 200); const at = Number(b.readBigUInt64LE(0x60) - b.readBigUInt64LE(0x50)); b.writeBigUInt64LE(b.readBigUInt64LE(0x60) + 8n, at + 8); }),
    "a root inside an object": edit((b) => { b.writeBigUInt64LE(b.readBigUInt64LE(0x60) + 8n, 0x60); }),
    "cut short": raw.subarray(0, raw.length >> 1),
    "a big number whose digits are elsewhere": edit((b) => { for (let p = first; ; p += 8) if (b[p + 7] === 250 && b.readBigUInt64LE(p + 24) === b.readBigUInt64LE(0x50) + BigInt(p + 32)) { b.writeBigUInt64LE(b.readBigUInt64LE(p + 24) + 8n, p + 24); return; } }),
  })) {
    if (!what.startsWith("a big number")) await assert.rejects(encode(bytes), RegionRefused, what); // as it is, those are bytes like any
    await assert.rejects(encode(bytes, 1 << 16, 4096n), RegionRefused, `${what}, moved`);
  }
});

test("the committed module is the committed source's, and its format is the one in the parts' names", () => {
  const source = file("wasm/region-codec/region-codec.c"), wasm = file("client/public/region-codec.wasm");
  assert.equal(createHash("sha256").update(source).update("\n").update(wasm).digest("hex"), file("wasm/region-codec/built.sha256").toString().trim(), "run wasm/region-codec/build.sh");
  assert.equal(Number(/^#define FORMAT (\d+)/m.exec(source)[1]), GRAPH_FORMAT);
});
