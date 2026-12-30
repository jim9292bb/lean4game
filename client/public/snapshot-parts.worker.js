/* The snapshot prefetch worker, reading the site's graph parts of the region.
 *
 * qed64's own worker (/workers/snapshot-prefetch.worker.js, unchanged, loaded
 * below) downloads an environment into OPFS with one fetch of its .snapz. This
 * one hands it the same region, decoded from the parts beside that file
 * (infra/site-objects.mjs, wasm/region-codec): under a quarter of the download, and
 * with its pointers for the address the checker loads it at. It is a worker of its own
 * because qed64's prefetchRaw takes a `workerUrl` (client/src/wasm/snapshot-parts.ts gives
 * it, for an entry that lists parts).
 *
 * The first part is the head: what the others share. Every other part is a segment
 * of the region and decodes by itself, so a few workers (this file again, as
 * ?decoder) decode them, each while its part arrives, in one shared memory. Here the
 * segments are finished in order, which puts their strings in, checked, and handed on. The
 * strings are a file of their own, text, which the browser decompresses. The memory goes
 * with this worker, which ends when the region is stored.
 *
 * A cut costs a part: it is asked for again, and after a reload the browser's HTTP
 * cache has the ones that had arrived. Where the parts are no use (the site has
 * none, there is no memory for them, one decodes to other bytes) the .snapz is
 * fetched, from the start: its pointers are for another address, so the two do not mix.
 *
 * With &hand=1 the page started this worker itself (snapshot-parts.ts), for a checker that
 * takes the region from this memory while it is decoded, and before it is stored:
 *  - { status: "region", memory, at, mark } goes to the page once the memory is laid out:
 *    the region is at `at`, and `mark` two words, how many of its bytes are finished and
 *    whether no more will be;
 *  - only the small head is downloaded until the page says { go: true, runtime }: it has files
 *    of its own to load. Then the runtime comes, into the memory `runtime` gives for it, with
 *    one part of the region at a time beside it, because Lean can start meanwhile;
 *  - the region is stored when the page says { store: true }: the checker has loaded it.
 *
 * ?parts=<each one's size, with commas>&text=<the strings' bytes>,<those sent>&bytes=<the
 * region's>. */
"use strict";
if (new URL(self.location.href).searchParams.has("decoder")) {
  let x, at;
  self.onmessage = async ({ data: m }) => {
    try {
      if (m.module) {
        at = m.at;
        x = (await WebAssembly.instantiate(m.module, { env: { memory: m.memory } })).exports;
        x.__stack_pointer.value = at.stack;
        self.postMessage({});
        return;
      }
      x.decode_begin(at.head, at.work, m.segment, m.part, m.size, m.here, at.room); // waits for bytes that are not here
      while (x.decode_step(at.head, at.work, at.region, at.addr, m.segment, 1 << 15));
      self.postMessage({ segment: m.segment });
    } catch (error) {
      self.postMessage({ error: String(error?.message ?? error) });
    }
  };
} else {
  const params = new URL(self.location.href).searchParams;
  const hand = params.has("hand"), bytes = Number(params.get("bytes")), sizes = (params.get("parts") ?? "").split(",").map(Number), parts = sizes.length;
  const [textBytes, textSent] = (params.get("text") ?? "").split(",").map(Number), transfer = sizes.reduce((n, size) => n + size, textSent);
  /** The waits before a part is asked for again; as many failures in a row without a new byte are an outage, and qed64's to report. */
  const RETRY_MS = [500, 2000, 4000];
  /** Requests under way at once: a part is a few MB, so one at a time would leave the line idle between them. */
  const ABREAST = 3;
  /** The store waits so long for the checker, once the region is whole: it takes a core, and the disk. */
  const STORE_MS = 10000;
  const PAGE = 65536, HEAD_ROOM = 16 << 20, EXCEPTIONS = 1 << 20, HANDED_ON = 8 << 20;
  const get = self.fetch.bind(self), post = self.postMessage.bind(self);
  const partUrl = (snapz, i) => snapz.replace(/\.snapz$/, `.g3-${String(i).padStart(3, "0")}.snapz`); // `text`: the strings, before .br or .gz

  /** The parts are no use here: take the .snapz. */
  class NoParts extends Error {}
  /** A step whose failure means that. */
  const orNoParts = async (what, work) => { try { return await work(); } catch (error) { throw error instanceof NoParts ? error : new NoParts(`${what}: ${error?.message ?? error}`); } };

  /* qed64 reports what it has written, which moves by whole segments. The page is told what
   * has arrived instead: it shows a download, and takes minutes without news for a dead one. */
  let arrived = 0, live = false, toldAt = 0;
  const progress = (written) => Math.max(written, Math.min(bytes - 1, Math.floor(bytes * (arrived / transfer))));
  /* Parts that turn out to be no use after some of the region was written: qed64 is made to
   * drop that, as after any failure, and to fetch once more, now the .snapz. */
  let useParts = parts > 1 && bytes > 0 && transfer > 0 && textBytes >= 0, again = false, begin, request;
  self.postMessage = (m) => {
    if (again && m?.status === "error") { again = false; void begin(request); return; }
    post(live && m?.status === "progress" ? { ...m, bytes: progress(m.bytes) } : m);
  };
  function count(n) {
    arrived += n;
    if (n > 0 && Date.now() - toldAt >= 500) { toldAt = Date.now(); post({ status: "progress", bytes: progress(0), total: bytes, phase: "download", sourceTotal: transfer }); }
  }

  /** A file of `size` bytes, through as many requests as it takes: `take(chunk, at)` gets its
   * bytes, each once and in order; `seen(n)` counts them, a failed try's taken back. `open()`
   * gives a body to read them from. */
  async function download(name, open, size, take, signal, seen) {
    for (let failures = 0, most = 0; ;) {
      let got = 0;
      try {
        const reader = (await open()).getReader();
        for (let r = await reader.read(); !r.done; r = await reader.read()) {
          const from = got;
          got += r.value.length;
          seen(r.value.length);
          if (got > size) throw new NoParts(`${name} is more than the ${size} bytes in the index`);
          if (got > most) { take(from < most ? r.value.subarray(most - from) : r.value, Math.max(from, most)); most = got; failures = 0; }
        }
        if (got < size) throw new Error(`the transfer of ${name} ended early: received ${got} of ${size} bytes`);
        return;
      } catch (error) {
        seen(-got);
        if (error instanceof NoParts || signal.aborted || failures === RETRY_MS.length) throw error;
        await new Promise((resolve) => setTimeout(resolve, RETRY_MS[failures++]));
      }
    }
  }
  // low: the page's own files, and the runtime that compiles meanwhile, go first
  async function answer(url, signal) {
    const response = await get(url, { signal, redirect: "error", priority: "low" });
    if (response.status === 404) throw new NoParts(`${url}: HTTP 404`);
    if (!response.ok || !response.body) throw new Error(`HTTP ${response.status}`);
    return response;
  }
  const lastName = (url) => url.slice(url.lastIndexOf("/") + 1);
  function downloadPart(snapz, i, take, signal) {
    const url = partUrl(snapz, i), size = sizes[i];
    return download(lastName(url), async () => {
      const response = await answer(url, signal), length = Number(response.headers.get("content-length"));
      if (length && length !== size && !response.headers.get("content-encoding")) throw new NoParts(`${url} is ${length} bytes, ${size} in the index`);
      return response.body;
    }, size, take, signal, count);
  }
  /** A file the site has in brotli, which the browser decodes when the server says it is that; else its gzip twin. */
  async function decoded(brotli, gzip, signal) {
    const br = await answer(brotli, signal);
    if (br.headers.get("content-encoding") === "br") return br.body;
    void br.body.cancel();
    return (await answer(gzip, signal)).body.pipeThrough(new DecompressionStream("gzip"));
  }
  function downloadText(snapz, take, signal) {
    const url = partUrl(snapz, "text"), as = (kind) => url.replace(/snapz$/, `${kind}.snapz`);
    return download(lastName(url), () => decoded(as("br"), as("gz"), signal), textBytes, take, signal, (n) => count(n * (textSent / textBytes)));
  }
  /** The runtime's slices, two at a time, into the memory the page made for them, where the
   * checker's worker reads each while it arrives (scripts/lean-worker-fetch.js). One that does
   * not come it fetches itself. */
  function downloadRuntime({ memory, chunks }) {
    const { signal } = new AbortController();
    const line = async () => {
      for (let c = chunks.shift(); c; c = chunks.shift()) {
        const mark = new Int32Array(memory, c.mark, 2), tell = (word, value) => { Atomics.store(mark, word, value); Atomics.notify(mark, 0); };
        await download(lastName(c.url), () => decoded(c.url, c.gzip, signal), c.bytes, (chunk, at) => {
          new Uint8Array(memory, c.at + at, chunk.length).set(chunk);
          tell(0, at + chunk.length);
        }, signal, () => {}).catch(() => tell(1, 1));
      }
    };
    return Promise.all([line(), line()]);
  }

  /** How many parts may come at once: each gate lets one line of requests start. */
  const gates = Array.from({ length: ABREAST }, () => { let open; const opened = new Promise((resolve) => { open = resolve; }); return { open, opened }; });
  const abreast = (n) => { for (const gate of gates.slice(0, n)) gate.open(); };
  if (!hand) abreast(ABREAST);
  /** The page's own files are here: a part at a time beside the runtime, then as many as ever. */
  const go = async (runtime) => { abreast(1); if (runtime) await downloadRuntime(runtime); abreast(ABREAST); };
  let store;
  const loaded = new Promise((resolve) => { store = resolve; });

  /** The small head at once, then the strings, which every segment has some of, and the
   * segments: `take(i, chunk, at)` gets the bytes of part `i`, 0 for the head and TEXT for the
   * strings; rejects with the first failure. */
  const TEXT = -1;
  function downloads(snapz, take, signal) {
    let next = 0;
    const fetchPart = (i) => (i === TEXT ? downloadText : (...rest) => downloadPart(rest[0], i, ...rest.slice(1)))(snapz, (chunk, at) => take(i, chunk, at), signal);
    const line = async () => { while (next < parts && !signal.aborted) await fetchPart(next++ || TEXT); };
    return Promise.all([fetchPart(0), ...gates.map((gate) => gate.opened.then(line))]);
  }

  /** The decoder: the head read, the memory laid out, the workers started. */
  async function decoder(head, module) {
    const align = (n) => Math.ceil(n / 16) * 16;
    // The head tells how much memory the rest takes: read it in a small memory first.
    const layout = (memory) => {
      const x = new WebAssembly.Instance(module, { env: { memory } }).exports;
      const at = { head: align(x.__heap_base.value) };
      at.headPart = at.head + HEAD_ROOM;
      new Uint8Array(memory.buffer, at.headPart, head.length).set(head);
      if (x.read_head(at.head, HEAD_ROOM, at.headPart, head.length) >>> 0 !== bytes || x.segments(at.head) !== parts - 1) throw new NoParts("the head part is not one this page reads");
      return { x, at };
    };
    const headPages = Math.ceil((HEAD_ROOM + head.length) / PAGE) + 32;
    const { x: probe, at: small } = layout(new WebAssembly.Memory({ initial: headPages, maximum: headPages, shared: true }));
    // One core stays with the page, which compiles the checker meanwhile.
    const threads = Math.max(1, Math.min(hand ? 8 : 6, (self.navigator.hardwareConcurrency || 2) - (hand ? 0 : 1), parts - 1));
    const work = align(probe.work_bytes(small.head));
    let top = align(small.headPart + head.length);
    const take = (n) => { const a = top; top = align(top + n); return a; };
    const mark = take(8), region = take(bytes), addr = take(4 * probe.objects(small.head) + 8), slots = Array.from({ length: threads }, () => ({ stack: take(PAGE) + PAGE, work: take(work + EXCEPTIONS) }));
    const here = take(4 * parts), part = sizes.map((size) => take(size)), text = take(textBytes);
    const pages = Math.ceil(top / PAGE);
    if (pages > PAGE) throw new NoParts("the region does not fit a 32-bit memory");
    const memory = new WebAssembly.Memory({ initial: pages, maximum: pages, shared: true });
    const { x, at } = layout(memory);
    x.write_header(at.head, region, at.headPart);
    return { x, memory, head: at.head, mark, region, addr, slots, here, part, text };
  }

  /** The region, segment after segment. */
  async function* decode(snapz, signal, workers) {
    // What arrives before there is a decoder is kept, and the head part, which lays the decoder out.
    let d, here, headed, letters = 0, news = [];
    const tellHere = () => { for (const told of news.splice(0)) told(); }, somethingNew = () => new Promise((resolve) => { news.push(resolve); });
    const early = [];
    const head = new Uint8Array(sizes[0]), headHere = new Promise((resolve) => { headed = resolve; });
    const take = (i, chunk, at) => {
      if (i === 0) { head.set(chunk, at); if (at + chunk.length === head.length) headed(); return; }
      if (!d) { early.push([i, chunk, at]); return; }
      new Uint8Array(d.memory.buffer, (i === TEXT ? d.text : d.part[i]) + at, chunk.length).set(chunk);
      if (i === TEXT) { letters = at + chunk.length; tellHere(); return; }
      Atomics.store(here, i, at + chunk.length);
      Atomics.notify(here, i);
    };
    let fail;
    const failed = new Promise((_, reject) => { fail = reject; });
    failed.catch(() => {});
    downloads(snapz, take, signal).catch(fail);
    const module = orNoParts("the codec", async () => { const r = await get("/region-codec.wasm", { signal }); if (!r.ok) throw new Error(`HTTP ${r.status}`); return WebAssembly.compile(await r.arrayBuffer()); });
    module.catch(fail);
    await Promise.race([headHere, failed]);
    const compiled = await module;
    d = await orNoParts("the decoder", () => decoder(head, compiled));
    here = new Int32Array(d.memory.buffer, d.here, parts);
    for (const [i, chunk, at] of early.splice(0)) take(i, chunk, at);
    const settle = [], decoded = Array.from({ length: parts - 1 }, () => new Promise((resolve) => { settle.push(resolve); }));
    let next = 0;
    await orNoParts("the decoders", () => { for (const slot of d.slots) start(slot); });
    function start(slot) {
      const worker = new Worker(`${self.location.pathname}?decoder`);
      workers.push(worker);
      worker.onmessage = ({ data: m }) => {
        if (m.error) return fail(new NoParts(`a decoder failed: ${m.error}`));
        if (m.segment !== undefined) settle[m.segment]();
        if (next >= parts - 1) return worker.terminate();
        const segment = next++;
        worker.postMessage({ segment, part: d.part[segment + 1], size: sizes[segment + 1], here: d.here + 4 * (segment + 1) });
      };
      worker.onerror = (e) => { e.preventDefault?.(); fail(new NoParts(`a decoder failed: ${e.message}`)); };
      worker.postMessage({ module: compiled, memory: d.memory, at: { ...slot, room: EXCEPTIONS, head: d.head, region: d.region, addr: d.addr } });
    }
    // The segments are finished in order, whoever takes them and however fast.
    const mark = new Int32Array(d.memory.buffer, d.mark, 2);
    const tell = (word, value) => { Atomics.store(mark, word, value); Atomics.notify(mark, 0); };
    const checked = (what, work) => orNoParts(what, async () => { if (!work()) throw new Error("it decodes to other bytes"); });
    let end = 0;
    const finished = (async () => {
      for (let i = 0, text = 0, textEnd = 0; i < parts - 1; i++, text = textEnd) {
        await Promise.race([decoded[i], failed]);
        textEnd = text + d.x.text_bytes(d.head, i);
        if (textEnd > textBytes) throw new NoParts("the head part has other strings");
        while (letters < textEnd) await Promise.race([somethingNew(), failed]);
        await checked(`segment ${i}`, () => d.x.finish(d.head, d.region, d.addr, i, d.text + text));
        const last = i === parts - 2;
        if (last) await checked("the tail", () => d.x.finish_tail(d.head, d.region));
        end = last ? bytes : d.x.segment_at(d.head, i + 1) >>> 0;
        tell(0, end);
        tellHere();
      }
    })();
    finished.catch(() => tell(1, 1));
    if (hand) { post({ status: "region", memory: d.memory, at: d.region, mark: d.mark }); await finished; await Promise.race([loaded, new Promise((resolve) => setTimeout(resolve, STORE_MS))]); }
    for (let at = 0; at < bytes;) {
      while (at === end) await Promise.race([finished, somethingNew()]);
      // copies: shared memory is not something every reader of a stream takes
      const n = Math.min(HANDED_ON, end - at);
      yield new Uint8Array(d.memory.buffer, d.region + at, n).slice();
      at += n;
    }
  }

  /** qed64's one fetch: a Response over the region, or the .snapz's own. */
  self.fetch = async (url, init) => {
    const snapz = String(url);
    if (!useParts) return get(snapz, init);
    const abort = new AbortController(), workers = [];
    const stop = () => { live = false; abort.abort(); for (const w of workers) w.terminate(); };
    const chunks = decode(snapz, abort.signal, workers);
    let first;
    live = true;
    try {
      first = await chunks.next();
    } catch (error) {
      stop();
      if (!(error instanceof NoParts)) throw error;
      console.warn(`[snapshot-parts] ${error.message}: fetching the .snapz instead`);
      return get(snapz, init);
    }
    const pass = (c, r) => { if (r.done) { stop(); c.close(); } else c.enqueue(r.value); };
    return new Response(new ReadableStream({
      start(c) { pass(c, first); },
      async pull(c) {
        try {
          pass(c, await chunks.next());
        } catch (error) {
          stop();
          if (error instanceof NoParts) {
            console.warn(`[snapshot-parts] ${error.message}: fetching the .snapz instead, from the start`);
            useParts = false;
            again = true;
          }
          throw error;
        }
      },
      cancel: stop,
    }, { highWaterMark: 0 }), { headers: { "Content-Type": "application/octet-stream" } });
  };
  importScripts("/workers/snapshot-prefetch.worker.js");
  begin = self.onmessage;
  self.onmessage = (e) => { if (e.data?.go) return void go(e.data.runtime); if (e.data?.store) return store(); request = e; return begin(e); };
}
