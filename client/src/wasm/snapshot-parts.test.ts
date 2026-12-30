// Run: node --import ./client/src/wasm/ts-resolve-hook.mjs client/src/wasm/snapshot-parts.test.ts
// The environment from the site's graph parts:
//  - client/public/snapshot-parts.worker.js run as the browser runs it, its decoder
//    workers (threads: they wait for bytes) and the codec's module included, qed64's own
//    prefetch worker loaded into it, over a fake OPFS and a fake network: the region lands
//    in the cache byte for byte; a cut costs the part it hit; an outage ends in qed64's own
//    error report; where the parts are no use, the .snapz, all of it: the parts' region is
//    for another address;
//  - the same worker started by the page (&hand=1): the region is in the memory it hands
//    over before it is stored, and the runtime comes first;
//  - snapshot-parts.ts: which entries get that worker, what the page's first checker is
//    handed and when it is not, and sizes.ts's transferBytes.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";
import { Worker as Thread } from "node:worker_threads";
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
const { parts: BYTES, text: STRINGS }: { parts: Uint8Array[]; text: Uint8Array } = await encodeRegion(REGION.length, (v: Uint8Array) => { v.set(REGION); }, { slice: 1 << 13, threads: 2, base: BASE });
const N = BYTES.length, SIZES = BYTES.map((p) => p.length), TEXT_SENT = STRINGS.length >> 2;
assert.ok(N > 5 && STRINGS.length > 100, `${N} parts, ${STRINGS.length} bytes of strings`);
const SNAPZ = "/snapshots/lag.0123456789abcdef.snapz", CODEC = "/region-codec.wasm";
const part = (i: number) => `/snapshots/lag.0123456789abcdef.g3-${String(i).padStart(3, "0")}.snapz`;
const TEXT_BR = "/snapshots/lag.0123456789abcdef.g3-text.br.snapz", TEXT_GZ = "/snapshots/lag.0123456789abcdef.g3-text.gz.snapz";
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
/** What fetch gives for a brotli file served as one: the header, and the body decoded. */
const brotli = (bytes: Uint8Array, stream = body(bytes)): Answer => () => new Response(stream.locked ? body(bytes) : stream, { headers: { "content-encoding": "br", "content-length": "7" } });
const offline: Answer = () => Promise.reject(new TypeError("Failed to fetch"));
const missing: Answer = () => new Response("nope", { status: 404 });
const snapz: Answer = () => new Response(new Uint8Array(gzipSync(REGION)));

type Said = { status: string; bytes?: number; error?: string; memory?: WebAssembly.Memory; at?: number; mark?: number };
interface Run { asked: string[]; files: Map<string, Uint8Array>; send(data: unknown): void; pass(ms: number): void }
const QUERY = `?parts=${SIZES.join()}&text=${STRINGS.length},${TEXT_SENT}&bytes=${REGION.length}`;
/** A thread that is a browser's worker as far as this file needs. */
const THREAD = `const { parentPort, workerData } = require("node:worker_threads");
globalThis.self = globalThis; globalThis.location = new URL(workerData.url); globalThis.postMessage = (m) => parentPort.postMessage(m);
parentPort.on("message", (data) => self.onmessage({ data })); (0, eval)(workerData.source);`;

/** One prefetch; `answers` per path, the last one repeating. Waits end at once, but for the
 * store's (`pass` ends it). `heard` gets every message, as the page would. */
async function prefetch(answers: Record<string, Answer[]>, { query = QUERY, cores = 4, globals = {}, heard }: { query?: string; cores?: number; globals?: Record<string, unknown>; heard?: (m: Said, run: Run) => void } = {}) {
  const held = new Map<number, () => void>();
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
  const said: Said[] = [];
  let settle!: () => void;
  const settled = new Promise<void>((r) => { settle = r; });
  let decoders = 0;
  /** A decoder worker: the same file in a thread. */
  class FakeWorker {
    onmessage?: (e: unknown) => void;
    onerror?: (e: unknown) => void;
    private thread: Thread;
    private gone = false;
    constructor(url: string) {
      decoders++;
      this.thread = new Thread(THREAD, { eval: true, workerData: { url: new URL(url, ORIGIN).href, source: WORKER } });
      this.thread.on("message", (data) => { if (!this.gone) this.onmessage?.({ data }); });
      this.thread.on("error", (e) => { if (!this.gone) this.onerror?.({ message: e.message }); });
    }
    postMessage(data: unknown) { this.thread.postMessage(data); }
    terminate() { if (!this.gone) decoders--; this.gone = true; void this.thread.terminate(); }
  }
  const self: Record<string, unknown> = {
    location: new URL(`/snapshot-parts.worker.js${query}`, ORIGIN),
    postMessage: (m: Said) => { said.push(m); if (heard) setImmediate(heard, m, run); if (m.status !== "progress" && m.status !== "region") settle(); },
    fetch: async (url: string) => {
      const p = new URL(url, ORIGIN).pathname;
      asked.push(p);
      const queue = left.get(p) ?? [missing];
      return (queue.length > 1 ? queue.shift()! : queue[0])();
    },
    Worker: FakeWorker,
    navigator: { hardwareConcurrency: cores, storage: { getDirectory: async () => ({ getDirectoryHandle: async () => dir }) } },
    importScripts: (url: string) => { assert.equal(url, "/workers/snapshot-prefetch.worker.js"); vm.runInContext(QED64, context); },
    setTimeout: (fn: () => void, ms: number) => { waits.push(ms); if (ms === 10000) held.set(ms, fn); else setImmediate(fn); },
    console: { ...console, warn: (m: string) => warned.push(m) },
    URL, Response, ReadableStream, TransformStream, DecompressionStream, AbortController, Uint8Array, Int32Array, Atomics, Error, TypeError, Date, WebAssembly,
    ...globals,
  };
  self.self = self;
  const run: Run = { asked, files, send: (data) => void (self.onmessage as (e: unknown) => unknown)({ data }), pass: (ms) => held.get(ms)?.() };
  const context = vm.createContext(self);
  vm.runInContext(WORKER, context);
  void (self.onmessage as (e: unknown) => unknown)({ data: { url: SNAPZ, cacheKey: "lag.0123456789abcdef.snapz", rawBytes: REGION.length } });
  await settled;
  await new Promise((r) => setImmediate(r));
  return { last: said.at(-1)!, said, decoders, asked, waits, warned, files, cached: files.get("lag.0123456789abcdef.snapz.raw") };
}
const landed = (r: Awaited<ReturnType<typeof prefetch>>, region = MOVED) => {
  assert.equal(r.last.status, "done", r.last.error);
  assert.ok(r.cached && Buffer.from(r.cached).equals(region), "the region, byte for byte");
  assert.deepEqual([...r.files.keys()], ["lag.0123456789abcdef.snapz.raw"], "no partial left");
};
const PARTS: Record<string, Answer[]> = { [TEXT_BR]: [() => brotli(STRINGS)()], [TEXT_GZ]: [missing], [CODEC]: [() => new Response(readFileSync(new URL("client/public/region-codec.wasm", root)))], ...Object.fromEntries(BYTES.map((_, i) => [part(i), [whole(i)]])) };
const IN_ORDER = [part(0), TEXT_BR, ...BYTES.slice(1).map((_, i) => part(i + 1))];

await test("the parts make the region: each asked for once, never the .snapz, and no decoder is left", async () => {
  for (const cores of [1, 2, 16]) {
    const r = await prefetch(PARTS, { cores });
    landed(r);
    assert.deepEqual(r.asked.filter((p) => p !== CODEC), IN_ORDER);
    assert.equal(r.asked.length, IN_ORDER.length + 1);
    assert.deepEqual([r.waits, r.warned, r.decoders], [[], [], 0]);
    const told = r.said.filter((m) => m.status === "progress").map((m) => m.bytes!);
    assert.ok(told.length > 0 && told.every((b, i) => b <= REGION.length && b >= (told[i - 1] ?? 0)), `progress only grows: ${told}`);
  }
});

await test("strings that do not come as brotli are read from their gzip twin", async () => {
  const gz: Answer = () => new Response(new Uint8Array(gzipSync(STRINGS)));
  for (const plain of [() => sized(STRINGS), () => new Response("<!doctype html>")]) {
    const r = await prefetch({ ...PARTS, [TEXT_BR]: [plain], [TEXT_GZ]: [gz] });
    landed(r);
    assert.deepEqual([r.asked.filter((p) => p === TEXT_GZ).length, r.waits, r.warned], [1, [], []]);
  }
  const cut = await prefetch({ ...PARTS, [TEXT_BR]: [() => brotli(STRINGS, body(STRINGS, 150))(), offline, () => brotli(STRINGS)()] });
  landed(cut);
  assert.deepEqual([cut.asked.filter((p) => p === TEXT_BR).length, cut.waits], [3, [500, 2000]]);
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
  for (const answers of [{ ...PARTS, [part(0)]: [offline] }, { ...PARTS, [part(3)]: [cutAt(3, 200), offline] }, { ...PARTS, [part(N - 1)]: [cutAt(N - 1, 5, "close")] }, { ...PARTS, [TEXT_BR]: [offline] }]) {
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
    ["no strings", { [TEXT_BR]: [missing] }, {}],
    ["other strings", { [TEXT_BR]: [() => brotli(STRINGS.map((b) => b ^ 1))()] }, {}],
    ["more strings than the index says", { [TEXT_BR]: [() => brotli(new Uint8Array(STRINGS.length + 1))()] }, {}],
    ["no memory", {}, { WebAssembly: noMemory }],
    ["no workers in a worker", {}, { Worker: undefined }],
  ] as [string, Record<string, Answer[]>, Record<string, unknown>][]) {
    const r = await prefetch({ ...PARTS, ...answers, [SNAPZ]: [snapz] }, { globals });
    try { landed(r, REGION); } catch (e) { throw new Error(`${what}: ${(e as Error).message}`); }
    assert.equal(r.asked.filter((p) => p === SNAPZ).length, 1, what);
    assert.match(r.warned[0], /fetching the \.snapz instead/, what);
    assert.equal(r.decoders, 0, what);
  }
  for (const query of ["", "?parts=0", `?parts=9&text=0,0&bytes=${REGION.length}`]) {
    const r = await prefetch({ ...PARTS, [SNAPZ]: [snapz] }, { query });
    landed(r, REGION);
    assert.deepEqual(r.asked, [SNAPZ], query);
  }
});

await test("a part that fails later: the .snapz from the start, once, and nothing of the parts' region is left in it", async () => {
  let late = 0; // failures after some of it was written: a part that is not there is known sooner, and that is right too
  for (const [i, answer] of [[3, damaged(3)], [N - 1, damaged(N - 1)], [4, missing], [2, whole(3)]] as [number, Answer][]) {
    const r = await prefetch({ ...PARTS, [part(i)]: [answer], [SNAPZ]: [snapz] });
    landed(r, REGION);
    assert.equal(r.asked.filter((p) => p === SNAPZ).length, 1);
    assert.match(r.warned[0], /the \.snapz instead/);
    late += Number(r.warned[0].endsWith("from the start"));
    assert.deepEqual([r.said.filter((m) => m.status !== "progress").length, r.decoders], [1, 0], "the page hears of one end");
  }
  assert.ok(late > 0);
  const both = await prefetch({ ...PARTS, [part(3)]: [damaged(3)], [SNAPZ]: [() => sized(new Uint8Array(gzipSync(REGION)), body(new Uint8Array(gzipSync(REGION)), 900, "close"))] });
  assert.equal(both.last.status, "error");
  assert.deepEqual([...both.files.keys()], []);
});

/* The page's own run: &hand=1. */
const HAND = `${QUERY}&hand=1`;
const words = (m: Said) => new Int32Array(m.memory!.buffer, m.mark!, 2);
const until = async (what: string, there: () => boolean) => { for (let i = 0; !there(); i++) { assert.ok(i < 500, what); await new Promise((r) => setTimeout(r, 10)); } };

await test("handed over: only the head comes before the page says go; the region is whole in the memory before any of it is stored, and stored when the page says so, or a while later", async () => {
  for (const end of ["the page says so", "it never does"]) {
    let before: string[] | undefined, whole: Uint8Array | undefined, stored = -1;
    const r = await prefetch(PARTS, {
      query: HAND, async heard(m, run) {
        if (m.status !== "region") return;
        await new Promise((r) => setTimeout(r, 50));
        before = [...run.asked].sort();
        run.send({ go: true });
        await until("the region", () => words(m)[0] === REGION.length);
        whole = new Uint8Array(m.memory!.buffer, m.at, REGION.length).slice();
        await new Promise((r) => setTimeout(r, 50));
        stored = [...run.files.values()].reduce((n, f) => n + f.length, 0);
        if (end === "it never does") run.pass(10000); else run.send({ store: true });
      },
    });
    landed(r);
    assert.deepEqual(before, [CODEC, part(0)].sort());
    assert.ok(Buffer.from(whole!).equals(MOVED));
    assert.equal(stored, 0, end);
    assert.deepEqual(r.asked.filter((p) => p !== CODEC), IN_ORDER);
    assert.equal(r.said.filter((m) => m.status === "region").length, 1);
  }
});

await test("handed over: the runtime comes into the memory the page made for it, beside one line of parts; a slice that does not is given up", async () => {
  const slices = [5000, 3000, 800, 400].map((n, i) => new Uint8Array(n).map((_, j) => (i * 31 + j) & 255)), memory = new SharedArrayBuffer(32 + 9200);
  let at = 32;
  const chunks = slices.map((s, i) => { const c = { url: `/runtime/chunks/x.br.part-00${i}`, gzip: `/runtime/chunks/x.gz.part-00${i}`, bytes: s.length, at, mark: 8 * i }; at += s.length; return c; });
  let parts = -1, release!: () => void;
  const slow = new Promise<void>((r) => { release = r; });
  const r = await prefetch({
    ...PARTS,
    [part(1)]: [async () => { await slow; return sized(BYTES[1]); }],
    [chunks[0].url]: [brotli(slices[0], body(slices[0], 1000)), () => brotli(slices[0])()],
    [chunks[1].url]: [() => sized(slices[1])], [chunks[1].gzip]: [() => new Response(new Uint8Array(gzipSync(slices[1])))],
    [chunks[2].url]: [missing],
    [chunks[3].url]: [async () => { await new Promise((r) => setTimeout(r, 60)); return brotli(slices[3])(); }],
  }, {
    query: HAND, async heard(m, run) {
      if (m.status !== "region") return;
      run.send({ go: true, runtime: { memory, chunks: [...chunks] } });
      const mark = new Int32Array(memory, 0, 8);
      await until("the runtime", () => mark[6] === 400);
      parts = run.asked.slice(0, run.asked.indexOf(chunks[3].url)).filter((p) => IN_ORDER.includes(p)).length;
      release();
      run.send({ store: true });
    },
  });
  landed(r);
  assert.ok(parts <= 3, `${parts} files of the region were asked for before the runtime's last slice`);
  assert.deepEqual([...new Int32Array(memory, 0, 8)], [5000, 0, 3000, 0, 0, 1, 400, 0]);
  for (const i of [0, 1, 3]) assert.deepEqual(new Uint8Array(memory, chunks[i].at, slices[i].length).slice(), slices[i], `slice ${i}`);
});

await test("handed over: when the parts turn out to be no use, whoever reads the memory is told, and the .snapz is stored", async () => {
  let ended = false, had = -1;
  const r = await prefetch({ ...PARTS, [part(3)]: [damaged(3)], [SNAPZ]: [snapz] }, {
    query: HAND, async heard(m, run) {
      if (m.status !== "region") return;
      run.send({ go: true });
      await until("the end", () => words(m)[1] === 1);
      ended = true;
      had = words(m)[0];
    },
  });
  landed(r, REGION);
  await until("the end is seen", () => ended);
  assert.ok(had >= 0 && had < REGION.length, `${had}`);
});

const { partsWorkerUrl, openParts } = await import("./snapshot-parts");
const { brotliRuntime } = await import("./runtime-brotli");
const { snapshotCacheKey } = await import("qed64/embed");
const { transferBytes } = await import("./sizes");
const site = await import(new URL("infra/site-objects.mjs", root).href);

const LAG = { name: "lag", url: SNAPZ, digest: "sha256:0123", bytes: 900, transfer: 50, imports: [] as string[], runtime: "wasm64-x", graphParts: [2, 15, 1] as readonly number[] | undefined, graphText: { bytes: 40, br: 7, gz: 9 } as { bytes: number; br: number; gz: number } | undefined };
await test("an entry with parts gets the worker, in a page that may share memory; any other keeps qed64's", () => {
  const page = globalThis as { crossOriginIsolated?: boolean };
  assert.equal(partsWorkerUrl(LAG), undefined);
  page.crossOriginIsolated = true;
  assert.equal(partsWorkerUrl(LAG), "/snapshot-parts.worker.js?parts=2,15,1&text=40,7&bytes=900");
  for (const graphParts of [undefined, [], [20]]) assert.equal(partsWorkerUrl({ ...LAG, graphParts }), undefined);
  assert.equal(partsWorkerUrl({ ...LAG, graphText: undefined }), undefined);
});

/** The page openParts runs in: its storage, locks, and the worker it starts. */
function fakePage({ cached = false, locked = false, deviceMemory = 8 as number | undefined } = {}) {
  const sent: unknown[] = [], locks: string[] = [], released: string[] = [];
  let worker: { url: string; terminated: boolean; onmessage?: ((e: unknown) => void) | null } | undefined;
  Object.defineProperty(globalThis, "navigator", { configurable: true, value: {
    deviceMemory,
    storage: { getDirectory: async () => ({ getDirectoryHandle: async () => ({ getFileHandle: async () => { if (!cached) throw new DOMException("missing", "NotFoundError"); return { getFile: async () => ({ size: 900 }) }; } }) }) },
    locks: { async request(name: string, _: unknown, held: (lock: unknown) => Promise<void>) { locks.push(name); await held(locked ? null : {}); released.push(name); } },
  } });
  (globalThis as unknown as { Worker: unknown }).Worker = class { terminated = false; onmessage = null; url: string; constructor(url: string) { this.url = url; worker = this as never; } postMessage(m: unknown) { sent.push(m); } terminate() { this.terminated = true; } };
  return { sent, locks, released, worker: () => worker!, say: (data: unknown) => worker!.onmessage?.({ data }) };
}
let build = 0;
/** An entry of its own for every case: openParts remembers. */
const fresh = () => { const digest = (++build).toString(16).padStart(16, "0"); return { ...LAG, url: SNAPZ.replace("0123456789abcdef", digest), digest: `sha256:${digest}${"0".repeat(48)}` }; };
const siteChunk = (name: string, bytes: number) => ({ url: `/runtime/chunks/${name}.gz.part-000`, bytes: 9, sha256: "a", decodedBytes: bytes, brotli: { url: `/runtime/chunks/${name}.br.part-000`, bytes: 5, decodedSha256: "b" } });
const RUNTIME = { schema: "org.lean-browser64.runtime/v2", buildId: "wasm64-x", files: { "lean.js": { bytes: 100, sha256: "c", encoding: "gzip", chunks: [siteChunk("lean.js", 100)] }, "lean.wasm": { bytes: 300, sha256: "d", encoding: "gzip", chunks: [siteChunk("lean.wasm", 300)] } } } as never;
const ui = { busy() {}, progress() {} } as never;
const turn = () => new Promise((r) => setTimeout(r, 0));

await test("the runtime by its brotli parts: plain slices to any reader, each with its gzip twin; a manifest without them stays", () => {
  const r = brotliRuntime(RUNTIME);
  assert.deepEqual(r.files["lean.wasm"], { bytes: 300, sha256: "d", chunks: [{ url: "/runtime/chunks/lean.wasm.br.part-000", bytes: 300, sha256: "b", gzip: "/runtime/chunks/lean.wasm.gz.part-000" }] });
  assert.deepEqual([r.schema, r.buildId], ["org.lean-browser64.runtime/v1", "wasm64-x"]);
  const without = structuredClone(RUNTIME) as { files: Record<string, { chunks: { brotli?: unknown }[] }> };
  delete without.files["lean.js"].chunks[0].brotli;
  assert.equal(brotliRuntime(without as never), without);
  const tracked = JSON.parse(read("client/public/runtime/runtime-manifest.gzip.json")), served = brotliRuntime(tracked);
  assert.notEqual(served, tracked);
  for (const f of Object.values(served.files)) assert.equal(f.chunks.reduce((n, c) => n + c.bytes, 0), f.bytes);
});

await test("the page's first checker: the worker is told to go on when the page's own files are here, the region is loaded from its memory, then stored; the lock is held until it is", async () => {
  const page = fakePage(), entry = fresh();
  let ready!: () => void;
  const parts = await openParts(entry, brotliRuntime(RUNTIME), new Promise<void>((r) => { ready = r; }));
  assert.ok(parts);
  assert.equal(page.worker().url, `${partsWorkerUrl(entry)}&hand=1`);
  assert.deepEqual([page.locks, page.released], [[`qed64-raw:${snapshotCacheKey(entry)}`], []]);
  assert.equal(page.sent.length, 1, "its own message, and no go yet");
  assert.equal(await openParts(entry, brotliRuntime(RUNTIME)), parts, "the boot gets the one that runs");
  ready();
  await turn();
  const go = page.sent[1] as { go: boolean; runtime: { memory: SharedArrayBuffer; chunks: { bytes: number; at: number; mark: number }[] } };
  assert.deepEqual(go.runtime.chunks.map((c) => [c.mark, c.at, c.bytes]), [[0, 16, 100], [8, 116, 300]]);
  assert.equal(go.runtime.memory.byteLength, 416);
  const ahead = () => Object.values(parts.runtime.files).map((f) => (f.chunks[0] as { ahead?: { mark: number } }).ahead?.mark);
  assert.deepEqual(ahead(), [0, 8], "the checker's worker is told where");
  const asked: unknown[][] = [], session = { loadSnapshot: async (...a: unknown[]) => { asked.push(a); return { success: true }; } } as never;
  const loading = parts.load(session, ui), region = { memory: { buffer: new SharedArrayBuffer(16) }, at: 1, mark: 0 };
  await turn();
  assert.equal(asked.length, 0, "it waits for the region to be laid out");
  page.say({ status: "region", ...region });
  assert.equal(await loading, true);
  assert.deepEqual(asked, [[entry.url, "lag.snap", 900, undefined, "wasm64-x", region]]);
  assert.deepEqual(page.sent[2], { store: true });
  assert.deepEqual(ahead(), [undefined, undefined], "its memory is let go");
  assert.deepEqual([page.released, page.worker().terminated], [[], false]);
  page.say({ status: "done" });
  assert.equal(await parts.stored, true);
  await turn();
  assert.deepEqual([page.released.length, page.worker().terminated], [1, true]);
});

await test("the page's first checker: a worker that fails ends every wait, and the region comes the usual way", async () => {
  const page = fakePage(), warn = console.warn, mark = new SharedArrayBuffer(16);
  console.warn = () => {};
  try {
    const parts = (await openParts(fresh(), brotliRuntime(RUNTIME)))!;
    await turn();
    page.say({ status: "region", memory: { buffer: mark }, at: 1, mark: 0 });
    const loading = parts.load({ loadSnapshot: async () => { throw new Error("ended early"); } } as never, ui);
    const { runtime } = page.sent[1] as { runtime: { memory: SharedArrayBuffer } };
    assert.equal(await loading, false);
    page.say({ status: "error", error: "HTTP 503" });
    assert.equal(await parts.stored, false);
    assert.equal(new Int32Array(mark, 0, 2)[1], 1);
    const early = (await openParts(fresh(), brotliRuntime(RUNTIME)))!;
    await turn();
    const order = page.sent.at(-1) as { runtime: { memory: SharedArrayBuffer } };
    page.say({ status: "error", error: "HTTP 503" });
    assert.deepEqual([...new Int32Array(order.runtime.memory, 0, 4)], [0, 1, 0, 1], "a checker waiting for the runtime fetches it itself");
    assert.equal(await early.load({ loadSnapshot: () => assert.fail("no region") } as never, ui), false);
    assert.notEqual(runtime.memory, order.runtime.memory);
  } finally { console.warn = warn; }
});

await test("the page's first checker gets nothing handed: cached, being written elsewhere, a small device, an entry without parts", async () => {
  for (const [what, page, entry] of [["cached", { cached: true }, {}], ["locked", { locked: true }, {}], ["4 GB", { deviceMemory: 4 }, {}], ["no parts", {}, { graphParts: undefined }]] as const) {
    const p = fakePage(page);
    assert.equal(await openParts({ ...fresh(), ...entry }, brotliRuntime(RUNTIME)), null, what);
    assert.equal(p.worker(), undefined, what);
  }
  fakePage({ deviceMemory: undefined });
  assert.ok(await openParts(fresh(), brotliRuntime(RUNTIME)), "a browser that does not say");
});

await test("the worker asks for the parts by the names the site gives them", () => {
  assert.deepEqual([0, 1, 12].map(part), [0, 1, 12].map((i) => site.graphPart(SNAPZ, i)));
  assert.deepEqual([TEXT_BR, TEXT_GZ], ["br", "gz"].map((kind) => site.graphText(SNAPZ, kind)));
});

await test("transferBytes: the parts' sum, else the .snapz, else the raw size", () => {
  assert.equal(transferBytes({ bytes: 100, transfer: 50, graphParts: [2, 15, 1], graphText: { br: 7 } }), 25);
  assert.equal(transferBytes({ bytes: 100, transfer: 50 }), 50);
  assert.equal(transferBytes({ bytes: 100 }), 100);
});

process.exit(failures ? 1 : 0); // the last fake page's silence timer would run three minutes
