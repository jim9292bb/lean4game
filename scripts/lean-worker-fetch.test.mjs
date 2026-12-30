/* scripts/lean-worker-fetch.js, the fetch of the checker's worker:
 * `node --test scripts/lean-worker-fetch.test.mjs`.
 *
 * The file runs as it does at the top of lean.worker.js, over a fake network: what qed64's
 * worker gets for a runtime part, for one the page is loading, and for a region handed to it.
 */
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import vm from "node:vm";
import { gzipSync } from "node:zlib";

const SOURCE = fs.readFileSync(new URL("./lean-worker-fetch.js", import.meta.url), "utf8");
const BR = "/runtime/chunks/lean.wasm.0123.br.part-000", GZ = "/runtime/chunks/lean.wasm.4567.gz.part-000", SNAPZ = "/snapshots/lag.0123.snapz";
const SLICE = Uint8Array.from({ length: 50_000 }, (_, i) => (i * 7) & 255);

/** The worker's side: its `fetch`, and `tell(message)`, as the page posts one. */
function worker(answers) {
  const asked = [], heard = [];
  const self = {
    fetch: async (url, init) => { asked.push([url, init]); const answer = answers[url]; return answer ? answer() : new Response("none", { status: 404 }); },
    addEventListener: (type, f) => { assert.equal(type, "message"); heard.push(f); },
    Response, Headers, ReadableStream, DecompressionStream, Map, Object, Promise, Math, Error, Uint8Array, Int32Array, Atomics,
  };
  self.self = self;
  vm.runInContext(SOURCE, vm.createContext(self));
  return { asked, fetch: (...a) => self.fetch(...a), tell: (data) => { for (const f of heard) f({ data }); } };
}
const chunk = (extra = {}) => ({ url: BR, bytes: SLICE.length, sha256: "x", gzip: GZ, ...extra });
const boot = (c) => ({ type: "boot", config: { runtime: { buildId: "b", files: { "lean.wasm": { chunks: [c] } } } } });
const read = async (response) => new Uint8Array(await new Response(response.body).arrayBuffer());
const brotli = () => new Response(SLICE, { headers: { "content-encoding": "br", "content-length": "7" } });

test("a brotli part the browser has decoded: its bytes, without the header qed64's worker refuses; the request is the worker's own", async () => {
  const w = worker({ [BR]: brotli }), init = { cache: "force-cache" };
  w.tell(boot(chunk()));
  const r = await w.fetch(BR, init);
  assert.deepEqual([r.ok, r.status, r.redirected, r.headers.get("content-encoding"), r.headers.get("content-length")], [true, 200, false, null, null]);
  assert.deepEqual(await read(r), SLICE);
  assert.deepEqual(w.asked, [[BR, init]]);
});

test("a server that does not say brotli, or has none: the gzip twin, decoded; when that fails too, its answer", async () => {
  const gz = () => new Response(gzipSync(SLICE));
  for (const plain of [() => new Response(new Uint8Array(9)), undefined]) {
    const w = worker({ [BR]: plain, [GZ]: gz });
    w.tell(boot(chunk()));
    assert.deepEqual(await read(await w.fetch(BR)), SLICE);
    assert.deepEqual(w.asked.map(([url]) => url), [BR, GZ]);
  }
  const w = worker({});
  w.tell(boot(chunk()));
  const r = await w.fetch(BR);
  assert.deepEqual([r.ok, r.status], [false, 404]);
});

test("a part the page is loading is read as it arrives, and not asked for; if it stops, that read fails and the next one asks", async () => {
  const memory = new SharedArrayBuffer(8 + SLICE.length), mark = new Int32Array(memory, 0, 2), ahead = { memory, at: 8, mark: 0 };
  const arrive = (n) => { new Uint8Array(memory, 8).set(SLICE.subarray(0, n)); Atomics.store(mark, 0, n); Atomics.notify(mark, 0); };
  const w = worker({ [BR]: brotli });
  w.tell(boot(chunk({ ahead })));
  arrive(1000);
  const reading = read(await w.fetch(BR));
  for (const n of [1001, 30_000, SLICE.length]) { await new Promise((r) => setTimeout(r, 5)); arrive(n); }
  assert.deepEqual(await reading, SLICE);
  assert.deepEqual(w.asked, []);

  Atomics.store(mark, 0, 0);
  const again = worker({ [BR]: brotli });
  again.tell(boot(chunk({ ahead })));
  arrive(1000);
  const cut = read(await again.fetch(BR));
  Atomics.store(mark, 1, 1);
  Atomics.notify(mark, 0);
  await assert.rejects(cut, /ended early/);
  assert.deepEqual(await read(await again.fetch(BR)), SLICE);
  assert.deepEqual(again.asked.map(([url]) => url), [BR]);
});

test("a region the page hands over is its .snapz's body, once; with a number in that place, or for another url, the network answers", async () => {
  const memory = { buffer: new SharedArrayBuffer(16 + SLICE.length) }, mark = new Int32Array(memory.buffer, 0, 2);
  new Uint8Array(memory.buffer, 16).set(SLICE);
  const w = worker({ [SNAPZ]: () => new Response("snapz"), "/other": () => new Response("other") });
  const load = (transferBytes) => w.tell({ type: "loadSnapshot", input: { url: SNAPZ, name: "lag.snap", expectedBytes: SLICE.length, transferBytes } });
  load({ memory, at: 16, mark: 0 });
  assert.equal(await (await w.fetch("/other")).text(), "other");
  const r = await w.fetch(SNAPZ), reading = read(r);
  assert.equal(r.headers.get("content-encoding"), null);
  for (const n of [40_000, SLICE.length]) { await new Promise((r) => setTimeout(r, 5)); Atomics.store(mark, 0, n); Atomics.notify(mark, 0); }
  assert.deepEqual(await reading, SLICE);
  assert.deepEqual(w.asked.map(([url]) => url), ["/other"]);
  assert.equal(await (await w.fetch(SNAPZ)).text(), "snapz", "handed once");
  for (const transferBytes of [123, undefined]) {
    load({ memory, at: 16, mark: 0 });
    load(transferBytes); // the next session's
    assert.equal(await (await w.fetch(SNAPZ)).text(), "snapz");
  }
});
