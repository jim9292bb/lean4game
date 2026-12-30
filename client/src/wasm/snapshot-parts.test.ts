// Run: node --import ./client/src/wasm/ts-resolve-hook.mjs client/src/wasm/snapshot-parts.test.ts
// The environment from the site's graph parts:
//  - client/public/snapshot-parts.worker.js run as the browser runs it, its decoder
//    workers and the codec's module included, qed64's own prefetch worker loaded into it,
//    over a fake OPFS and a fake network: the region lands in the cache byte for byte; a
//    cut costs the part it hit; an outage ends in qed64's own error report; where the
//    parts are no use, the .snapz, all of it: the parts' region is for another address;
//  - snapshot-parts.ts: which entries get that worker, and sizes.ts's transferBytes.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";
import { gzipSync } from "node:zlib";

const root = new URL("../../../", import.meta.url);
const read = (url: string) => readFileSync(new URL(url, root), "utf8");
const QED64 = readFileSync(new URL(import.meta.resolve("qed64/package.json")).pathname.replace("package.json", "public/workers/snapshot-prefetch.worker.js"), "utf8");
const WORKER = read("client/public/snapshot-parts.worker.js");
const { sampleRegion } = await import(new URL("scripts/sample-region.mjs", root).href);
const { encodeRegion } = await import(new URL("scripts/region-codec.mjs", root).href);

let failures = 0;
async function test(name: string, body: () => void | Promise<void>): Promise<void> {
  try { await body(); console.log(`ok - ${name}`); } catch (e) { failures++; console.log(`not ok - ${name}\n  ${String((e as Error)?.stack ?? e).split("\n").slice(0, 6).join("\n  ")}`); }
}

/** The region as the .snapz has it, and as the parts do: for the address it is loaded at. */
const REGION: Uint8Array = sampleRegion({ size: 1200 }), BASE = BigInt(56692736), MOVED: Uint8Array = sampleRegion({ size: 1200, base: BASE });
const BYTES: Uint8Array[] = await encodeRegion(REGION.length, (v: Uint8Array) => { v.set(REGION); }, { slice: 1 << 13, threads: 2, base: BASE });
const N = BYTES.length, TRANSFER = BYTES.reduce((n, p) => n + p.length, 0);
assert.ok(N > 5, `${N} parts`);
const SNAPZ = "/snapshots/lag.0123456789abcdef.snapz", CODEC = "/region-codec.wasm";
const part = (i: number) => `/snapshots/lag.0123456789abcdef.g2-${String(i).padStart(3, "0")}.snapz`;
const ORIGIN = "https://site.test";

/** A body in chunks of 100 bytes that breaks off after `cut` bytes: an error, or a plain end. */
const body = (bytes: Uint8Array, cut = Infinity, end: "error" | "close" = "error") => {
  let at = 0;
  return new ReadableStream<Uint8Array>({
    pull(c) {
      if (at >= Math.min(cut, bytes.length)) { if (cut < bytes.length && end === "error") c.error(new TypeError("network error")); else c.close(); return; }
      const n = Math.min(at + 100, cut, bytes.length);
      c.enqueue(bytes.slice(at, n));
      at = n;
    },
  });
};
type Answer = () => Response | Promise<Response>;
const sized = (bytes: Uint8Array, stream = body(bytes)) => new Response(stream, { headers: { "content-length": String(bytes.length) } });
const whole = (i: number): Answer => () => sized(BYTES[i]);
const cutAt = (i: number, n: number, end?: "close"): Answer => () => sized(BYTES[i], body(BYTES[i], n, end));
const damaged = (i: number): Answer => () => { const b = Uint8Array.from(BYTES[i]); b[b.length >> 1] ^= 4; return sized(b); };
const offline: Answer = () => Promise.reject(new TypeError("Failed to fetch"));
const missing: Answer = () => new Response("nope", { status: 404 });
const snapz: Answer = () => new Response(new Uint8Array(gzipSync(REGION)));

/** One prefetch; `answers` per path, the last one repeating. */
async function prefetch(answers: Record<string, Answer[]>, { query = `?parts=${N}&bytes=${REGION.length}&transfer=${TRANSFER}`, cores = 4, globals = {} }: { query?: string; cores?: number; globals?: Record<string, unknown> } = {}) {
  const asked: string[] = [], waits: number[] = [], files = new Map<string, Uint8Array>(), warned: string[] = [];
  const left = new Map(Object.entries(answers).map(([k, v]) => [k, [...v]]));
  const dir = {
    async getFileHandle(name: string, { create = false } = {}) {
      if (!files.has(name)) { if (!create) throw new DOMException("missing", "NotFoundError"); files.set(name, new Uint8Array()); }
      let own = name;
      return {
        getFile: async () => ({ size: files.get(own)!.length }),
        createSyncAccessHandle: async () => ({
          write(chunk: Uint8Array, { at }: { at: number }) {
            const old = files.get(own)!;
            assert.equal(at, old.length, "written once, in order");
            const next = new Uint8Array(at + chunk.length); next.set(old); next.set(chunk, at); files.set(own, next);
          },
          flush() {}, close() {},
        }),
        move: async (to: string) => { files.set(to, files.get(own)!); files.delete(own); own = to; },
      };
    },
    removeEntry: async (name: string) => { if (!files.delete(name)) throw new DOMException("missing", "NotFoundError"); },
  };
  const said: { status: string; bytes?: number; error?: string }[] = [];
  let settle!: () => void;
  const settled = new Promise<void>((r) => { settle = r; });
  let decoders = 0;
  /** A decoder worker: the same file in a context of its own. */
  class FakeWorker {
    onmessage?: (e: unknown) => void;
    onerror?: (e: unknown) => void;
    private self: Record<string, unknown>;
    private gone = false;
    constructor(url: string) {
      decoders++;
      const own: Record<string, unknown> = { location: new URL(url, ORIGIN), postMessage: (data: unknown) => setImmediate(() => { if (!this.gone) this.onmessage?.({ data }); }), URL, WebAssembly, Uint8Array };
      own.self = own;
      vm.runInContext(WORKER, vm.createContext(own));
      this.self = own;
    }
    postMessage(data: unknown) { setImmediate(() => { if (!this.gone) (this.self.onmessage as (e: unknown) => void)({ data }); }); }
    terminate() { if (!this.gone) decoders--; this.gone = true; }
  }
  const self: Record<string, unknown> = {
    location: new URL(`/snapshot-parts.worker.js${query}`, ORIGIN),
    postMessage: (m: { status: string }) => { said.push(m); if (m.status !== "progress") settle(); },
    fetch: async (url: string) => {
      const p = new URL(url, ORIGIN).pathname;
      asked.push(p);
      const queue = left.get(p) ?? [missing];
      return (queue.length > 1 ? queue.shift()! : queue[0])();
    },
    Worker: FakeWorker,
    navigator: { hardwareConcurrency: cores, storage: { getDirectory: async () => ({ getDirectoryHandle: async () => dir }) } },
    importScripts: (url: string) => { assert.equal(url, "/workers/snapshot-prefetch.worker.js"); vm.runInContext(QED64, context); },
    setTimeout: (fn: () => void, ms: number) => { waits.push(ms); setImmediate(fn); },
    console: { ...console, warn: (m: string) => warned.push(m) },
    URL, Response, ReadableStream, TransformStream, DecompressionStream, AbortController, Uint8Array, Error, TypeError, Date, WebAssembly,
    ...globals,
  };
  self.self = self;
  const context = vm.createContext(self);
  vm.runInContext(WORKER, context);
  await (self.onmessage as (e: unknown) => unknown)({ data: { url: SNAPZ, cacheKey: "lag.0123456789abcdef.snapz", rawBytes: REGION.length } });
  await settled;
  await new Promise((r) => setImmediate(r));
  return { last: said.at(-1)!, said, decoders, asked, waits, warned, files, cached: files.get("lag.0123456789abcdef.snapz.raw") };
}
const landed = (r: Awaited<ReturnType<typeof prefetch>>, region = MOVED) => {
  assert.equal(r.last.status, "done", r.last.error);
  assert.ok(r.cached && Buffer.from(r.cached).equals(region), "the region, byte for byte");
  assert.deepEqual([...r.files.keys()], ["lag.0123456789abcdef.snapz.raw"], "no partial left");
};
const PARTS: Record<string, Answer[]> = { [CODEC]: [() => new Response(readFileSync(new URL("client/public/region-codec.wasm", root)))], ...Object.fromEntries(BYTES.map((_, i) => [part(i), [whole(i)]])) };
const ALL = [CODEC, ...BYTES.map((_, i) => part(i))].sort();

await test("the parts make the region: each asked for once, never the .snapz, and no decoder is left", async () => {
  for (const cores of [1, 2, 16]) {
    const r = await prefetch(PARTS, { cores });
    landed(r);
    assert.deepEqual([...r.asked].sort(), ALL);
    assert.deepEqual(r.asked.filter((p) => p !== CODEC), BYTES.map((_, i) => part(i)), "in order");
    assert.deepEqual([r.waits, r.warned, r.decoders], [[], [], 0]);
    const told = r.said.filter((m) => m.status === "progress").map((m) => m.bytes!);
    assert.ok(told.length > 0 && told.every((b, i) => b <= REGION.length && b >= (told[i - 1] ?? 0)), `progress only grows: ${told}`);
  }
});

await test("a cut costs the part it hit: asked for again after a wait", async () => {
  for (const cut of [cutAt(2, 330), cutAt(2, 330, "close")]) { // an error, or a body that just ends short
    const r = await prefetch({ ...PARTS, [part(2)]: [cut, cutAt(2, 250), offline, whole(2)] });
    landed(r);
    for (const i of [0, 1, 3]) assert.equal(r.asked.filter((p) => p === part(i)).length, 1);
    assert.equal(r.asked.filter((p) => p === part(2)).length, 4);
    assert.deepEqual(r.waits, [500, 2000, 4000], "no new byte in between: the waits grow");
  }
  const bad = await prefetch({ ...PARTS, [part(0)]: [cutAt(0, 0), cutAt(0, 100), cutAt(0, 200), whole(0)], [part(3)]: [cutAt(3, 100), cutAt(3, 200), cutAt(3, 300), whole(3)] });
  landed(bad);
  assert.deepEqual(bad.waits, Array(6).fill(500), "every new byte starts the count again");
});

await test("an outage is qed64's to report, in the words it classifies as network, with no partial left", async () => {
  const { failureCauseOf } = await import("../../../node_modules/qed64/lib/failure");
  for (const answers of [{ ...PARTS, [part(0)]: [offline] }, { ...PARTS, [part(3)]: [cutAt(3, 200), offline] }, { ...PARTS, [part(N - 1)]: [cutAt(N - 1, 5, "close")] }]) {
    const r = await prefetch(answers);
    assert.equal(r.last.status, "error");
    assert.equal(failureCauseOf(new Error(r.last.error), { stage: "snapshot" }).kind, "network", r.last.error);
    assert.deepEqual([[...r.files.keys()], r.decoders], [[], 0]);
    assert.ok(!r.asked.includes(SNAPZ), "the .snapz over the same dead link is qed64's to try");
  }
});

await test("where the parts are no use from the start: the .snapz, as before", async () => {
  const noMemory = { ...WebAssembly, instantiate: WebAssembly.instantiate, compile: WebAssembly.compile, Instance: WebAssembly.Instance, Memory: class { constructor() { throw new RangeError("could not allocate memory"); } } };
  for (const [what, answers, globals] of [
    ["the site has none", { [part(0)]: [missing] }, {}],
    ["no codec", { [CODEC]: [missing] }, {}],
    ["a codec that is a page", { [CODEC]: [() => new Response("<!doctype html>")] }, {}],
    ["another format", { [part(0)]: [() => sized(new Uint8Array(300).fill(7))] }, {}],
    ["a damaged head", { [part(0)]: [damaged(0)] }, {}],
    ["a damaged first segment", { [part(1)]: [damaged(1)] }, {}],
    ["no memory", {}, { WebAssembly: noMemory }],
    ["no workers in a worker", {}, { Worker: undefined }],
  ] as [string, Record<string, Answer[]>, Record<string, unknown>][]) {
    const r = await prefetch({ ...PARTS, ...answers, [SNAPZ]: [snapz] }, { globals });
    try { landed(r, REGION); } catch (e) { throw new Error(`${what}: ${(e as Error).message}`); }
    assert.equal(r.asked.filter((p) => p === SNAPZ).length, 1, what);
    assert.match(r.warned[0], /fetching the \.snapz instead/, what);
    assert.equal(r.decoders, 0, what);
  }
  for (const query of ["", "?parts=0", `?parts=1&bytes=${REGION.length}&transfer=9`]) {
    const r = await prefetch({ ...PARTS, [SNAPZ]: [snapz] }, { query });
    landed(r, REGION);
    assert.deepEqual(r.asked, [SNAPZ], query);
  }
});

await test("a part that fails later: the .snapz from the start, once, and nothing of the parts' region is left in it", async () => {
  for (const [i, answer] of [[3, damaged(3)], [N - 1, damaged(N - 1)], [4, missing], [2, whole(3)]] as [number, Answer][]) {
    const r = await prefetch({ ...PARTS, [part(i)]: [answer], [SNAPZ]: [snapz] });
    landed(r, REGION);
    assert.equal(r.asked.filter((p) => p === SNAPZ).length, 1);
    assert.match(r.warned[0], /the \.snapz instead, from the start/);
    assert.ok(r.said.some((m) => m.status === "progress"), "some of it had been written");
    assert.deepEqual([r.said.filter((m) => m.status !== "progress").length, r.decoders], [1, 0], "the page hears of one end");
  }
  const both = await prefetch({ ...PARTS, [part(3)]: [damaged(3)], [SNAPZ]: [() => sized(new Uint8Array(gzipSync(REGION)), body(new Uint8Array(gzipSync(REGION)), 900, "close"))] });
  assert.equal(both.last.status, "error");
  assert.deepEqual([...both.files.keys()], []);
});

const { partsWorkerUrl } = await import("./snapshot-parts");
const { transferBytes } = await import("./sizes");
const site = await import(new URL("infra/site-objects.mjs", root).href);

await test("an entry with parts gets the worker, in a page that may share memory; any other keeps qed64's", () => {
  const entry = { name: "lag", url: SNAPZ, bytes: 900, transfer: 50, imports: [] }, page = globalThis as { crossOriginIsolated?: boolean };
  assert.equal(partsWorkerUrl({ ...entry, graphParts: [2, 15, 1] }), undefined);
  page.crossOriginIsolated = true;
  assert.equal(partsWorkerUrl({ ...entry, graphParts: [2, 15, 1] }), "/snapshot-parts.worker.js?parts=3&bytes=900&transfer=18");
  for (const graphParts of [undefined, [], [20]]) assert.equal(partsWorkerUrl({ ...entry, graphParts }), undefined);
});

await test("the worker asks for the parts by the names the site gives them", () => {
  assert.deepEqual([0, 1, 12].map(part), [0, 1, 12].map((i) => site.graphPart(SNAPZ, i)));
});

await test("transferBytes: the parts' sum, else the .snapz, else the raw size", () => {
  assert.equal(transferBytes({ bytes: 100, transfer: 50, graphParts: [2, 15, 1] }), 18);
  assert.equal(transferBytes({ bytes: 100, transfer: 50 }), 50);
  assert.equal(transferBytes({ bytes: 100 }), 100);
});

if (failures) process.exit(1);
