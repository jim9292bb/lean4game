// Run: node --import ./client/src/wasm/ts-resolve-hook.mjs client/src/wasm/snapshot-parts.test.ts
// The environment from the site's zstd parts:
//  - client/public/snapshot-parts.worker.js run as the browser runs it, qed64's own
//    prefetch worker loaded into it, over a fake OPFS and a fake network that answers
//    a part already decoded (as fetch does for a Content-Encoding): the region lands
//    in the cache byte for byte; a cut costs the part it hit and nothing is written
//    twice; an outage ends in qed64's own error report; no parts, or parts the browser
//    did not decode, take the .snapz;
//  - snapshot-parts.ts: which entries get that worker, and sizes.ts's transferBytes.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";
import { gzipSync } from "node:zlib";

const root = new URL("../../../", import.meta.url);
const read = (url: string) => readFileSync(new URL(url, root), "utf8");
const QED64 = readFileSync(new URL(import.meta.resolve("qed64/package.json")).pathname.replace("package.json", "public/workers/snapshot-prefetch.worker.js"), "utf8");

let failures = 0;
async function test(name: string, body: () => void | Promise<void>): Promise<void> {
  try { await body(); console.log(`ok - ${name}`); } catch (e) { failures++; console.log(`not ok - ${name}\n  ${String((e as Error)?.stack ?? e).split("\n").slice(0, 6).join("\n  ")}`); }
}

const SLICE = 1000;
const REGION = Uint8Array.from({ length: 2 * SLICE + 345 }, (_, i) => (i < 5 ? "olean".charCodeAt(i) : (i * 31 + (i >> 8)) % 256));
const SNAPZ = "/snapshots/lag.0123456789abcdef.snapz";
const part = (i: number) => `/snapshots/lag.0123456789abcdef.zst-00${i}.snapz`;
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
const slice = (i: number) => REGION.slice(i * SLICE, (i + 1) * SLICE);
const whole = (i: number): Answer => () => new Response(body(slice(i)));
const cutAt = (i: number, n: number, end?: "close"): Answer => () => new Response(body(slice(i), n, end));
const offline: Answer = () => Promise.reject(new TypeError("Failed to fetch"));
const missing: Answer = () => new Response("nope", { status: 404 });

/** One prefetch; `answers` per path, the last one repeating. */
async function prefetch(answers: Record<string, Answer[]>, query = `?parts=3&slice=${SLICE}&bytes=${REGION.length}`) {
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
  const self: Record<string, unknown> = {
    location: new URL(`/snapshot-parts.worker.js${query}`, ORIGIN),
    postMessage: (m: { status: string }) => { said.push(m); if (m.status !== "progress") settle(); },
    fetch: async (url: string) => {
      const p = new URL(url, ORIGIN).pathname;
      asked.push(p);
      const queue = left.get(p) ?? [missing];
      return (queue.length > 1 ? queue.shift()! : queue[0])();
    },
    navigator: { storage: { getDirectory: async () => ({ getDirectoryHandle: async () => dir }) } },
    importScripts: (url: string) => { assert.equal(url, "/workers/snapshot-prefetch.worker.js"); vm.runInContext(QED64, context); },
    setTimeout: (fn: () => void, ms: number) => { waits.push(ms); setImmediate(fn); },
    console: { ...console, warn: (m: string) => warned.push(m) },
    URL, Response, ReadableStream, DecompressionStream, AbortController, Uint8Array, Error, TypeError, Date,
  };
  self.self = self;
  const context = vm.createContext(self);
  vm.runInContext(read("client/public/snapshot-parts.worker.js"), context);
  await (self.onmessage as (e: unknown) => unknown)({ data: { url: SNAPZ, cacheKey: "lag.0123456789abcdef.snapz", rawBytes: REGION.length } });
  await settled;
  return { last: said.at(-1)!, asked, waits, warned, files, cached: files.get("lag.0123456789abcdef.snapz.raw") };
}
const landed = (r: Awaited<ReturnType<typeof prefetch>>) => {
  assert.equal(r.last.status, "done", r.last.error);
  assert.ok(r.cached && Buffer.from(r.cached).equals(REGION), "the region, byte for byte");
  assert.deepEqual([...r.files.keys()], ["lag.0123456789abcdef.snapz.raw"], "no partial left");
};
const PARTS = { [part(0)]: [whole(0)], [part(1)]: [whole(1)], [part(2)]: [whole(2)] };

await test("the parts make the region: each asked for once, in order, never the .snapz", async () => {
  const r = await prefetch(PARTS);
  landed(r);
  assert.deepEqual(r.asked, [part(0), part(1), part(2)]);
  assert.deepEqual(r.waits, []);
});

await test("a cut costs the part it hit: asked for again after a wait, what it had brought is not written twice", async () => {
  for (const cut of [cutAt(1, 730), cutAt(1, 730, "close")]) { // an error, or a body that just ends short
    const r = await prefetch({ ...PARTS, [part(1)]: [cut, cutAt(1, 250), offline, whole(1)] });
    landed(r);
    assert.deepEqual(r.asked.filter((p) => p === part(0)).length, 1);
    assert.deepEqual(r.asked.filter((p) => p === part(1)).length, 4);
    assert.deepEqual(r.waits, [500, 2000, 4000], "no new byte in between: the waits grow");
  }
  const bad = await prefetch({ ...PARTS, [part(0)]: [cutAt(0, 0), cutAt(0, 300), cutAt(0, 600), whole(0)], [part(2)]: [cutAt(2, 100), cutAt(2, 200), cutAt(2, 300), whole(2)] });
  landed(bad);
  assert.deepEqual(bad.waits, Array(6).fill(500), "every new byte starts the count again");
});

await test("an outage is qed64's to report, in the words it classifies as network, with no partial left", async () => {
  const { failureCauseOf } = await import("../../../node_modules/qed64/lib/failure");
  for (const answers of [{ ...PARTS, [part(0)]: [offline] }, { ...PARTS, [part(1)]: [cutAt(1, 500), offline] }, { ...PARTS, [part(2)]: [cutAt(2, 5, "close")] }]) {
    const r = await prefetch(answers);
    assert.equal(r.last.status, "error");
    assert.equal(failureCauseOf(new Error(r.last.error), { stage: "snapshot" }).kind, "network", r.last.error);
    assert.deepEqual([...r.files.keys()], []);
    assert.ok(!r.asked.includes(SNAPZ), "the .snapz over the same dead link is qed64's to try");
  }
});

await test("no parts on the site, or parts the browser did not decode: the .snapz, as before", async () => {
  const snapz: Answer = () => new Response(body(new Uint8Array(gzipSync(REGION))));
  const undecoded: Answer = () => new Response(body(Uint8Array.of(0x28, 0xb5, 0x2f, 0xfd, 1, 2, 3)));
  for (const first of [missing, undecoded]) {
    const r = await prefetch({ ...PARTS, [part(0)]: [first], [SNAPZ]: [snapz] });
    landed(r);
    assert.equal(r.asked.at(-1), SNAPZ);
    assert.match(r.warned[0], /fetching the \.snapz instead/);
  }
  for (const query of ["", "?parts=0", `?parts=9&slice=${SLICE}&bytes=${REGION.length}`]) {
    const r = await prefetch({ ...PARTS, [SNAPZ]: [snapz] }, query);
    landed(r);
    assert.deepEqual(r.asked, [SNAPZ], query);
  }
});

await test("a part of another slicing never becomes a region", async () => {
  for (const wrong of [REGION.slice(0, SLICE + 1), REGION.slice(SLICE, SLICE + 900)]) {
    const r = await prefetch({ ...PARTS, [part(1)]: [() => new Response(body(wrong))] });
    assert.equal(r.last.status, "error", r.last.error);
    assert.deepEqual([...r.files.keys()], []);
  }
});

const { SNAPSHOT_SLICE, partsWorkerUrl } = await import("./snapshot-parts");
const { transferBytes } = await import("./sizes");
const site = await import(new URL("infra/site-objects.mjs", root).href);

await test("an entry with parts gets the worker, told how the script sliced them; any other keeps qed64's", () => {
  assert.equal(SNAPSHOT_SLICE, site.SNAPSHOT_SLICE);
  const entry = { name: "lag", url: SNAPZ, bytes: 2 * SNAPSHOT_SLICE + 9, transfer: 50, imports: [] };
  assert.equal(partsWorkerUrl({ ...entry, zstdParts: [20, 15, 1] }), `/snapshot-parts.worker.js?parts=3&slice=${SNAPSHOT_SLICE}&bytes=${entry.bytes}`);
  assert.equal(partsWorkerUrl(entry), undefined);
  for (const zstdParts of [[], [20, 15], [20, 15, 1, 1]]) assert.equal(partsWorkerUrl({ ...entry, zstdParts }), undefined);
});

await test("the worker asks for the parts by the names the site gives them", () => {
  assert.deepEqual([0, 1, 2].map(part), [0, 1, 2].map((i) => site.snapshotPart(SNAPZ, i)));
});

await test("transferBytes: the parts' sum, else the .snapz, else the raw size", () => {
  assert.equal(transferBytes({ bytes: 100, transfer: 50, zstdParts: [20, 15, 1] }), 36);
  assert.equal(transferBytes({ bytes: 100, transfer: 50 }), 50);
  assert.equal(transferBytes({ bytes: 100 }), 100);
});

if (failures) process.exit(1);
