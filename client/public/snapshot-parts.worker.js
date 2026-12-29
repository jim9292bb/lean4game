/* The snapshot prefetch worker, reading the site's graph parts of the region.
 *
 * qed64's own worker (/workers/snapshot-prefetch.worker.js, unchanged, loaded
 * below) downloads an environment into OPFS with one fetch of its .snapz. This
 * one hands it the same region, decoded from the parts beside that file
 * (infra/site-objects.mjs, wasm/region-codec): under a quarter of the download. It
 * is a worker of its own because qed64's prefetchRaw takes a `workerUrl`
 * (client/src/wasm/snapshot-parts.ts gives it, for an entry that lists parts).
 *
 * The first part is the head: what the others share. Every other part is a segment
 * of the region and decodes by itself, so a few workers (this file again, as
 * ?decoder) decode them as they arrive, into one shared memory. Here the segments are
 * finished in order, checked, and handed on. The memory goes with this worker, which
 * qed64 ends when the region is stored: before the checker loads it.
 *
 * A cut costs a part: it is asked for again, and after a reload the browser's HTTP
 * cache has the ones that had arrived. Where the parts are no use (the site has
 * none, there is no memory for them, one decodes to other bytes) the .snapz is
 * fetched, and what was already handed on is skipped.
 *
 * ?parts=<how many>&bytes=<the region's>&transfer=<the parts' together>. */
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
      new Uint8Array(m.memory.buffer, at.input, m.part.length).set(m.part);
      if (x.exception_bytes(at.input, m.part.length) >>> 0 > at.room) throw new Error("more exceptions than there is room for");
      x.decode_begin(at.head, at.work, m.segment, at.input, m.part.length);
      while (x.decode_step(at.head, at.work, at.region, at.addr, m.segment, 1 << 15));
      self.postMessage({ segment: m.segment });
    } catch (error) {
      self.postMessage({ error: String(error?.message ?? error) });
    }
  };
} else {
  const params = new URL(self.location.href).searchParams;
  const parts = Number(params.get("parts")), bytes = Number(params.get("bytes")), transfer = Number(params.get("transfer"));
  /** The waits before a part is asked for again; as many failures in a row without a new byte are an outage, and qed64's to report. */
  const RETRY_MS = [500, 2000, 4000];
  /** Requests under way at once: a part is a few MB, so one at a time would leave the line idle between them. */
  const ABREAST = 3;
  const PAGE = 65536, HEAD_ROOM = 16 << 20, HANDED_ON = 8 << 20;
  const get = self.fetch.bind(self), post = self.postMessage.bind(self);
  const partUrl = (snapz, i) => snapz.replace(/\.snapz$/, `.g1-${String(i).padStart(3, "0")}.snapz`);

  /** The parts are no use here: take the .snapz. */
  class NoParts extends Error {}
  /** A step whose failure means that. */
  const orNoParts = async (what, work) => { try { return await work(); } catch (error) { throw error instanceof NoParts ? error : new NoParts(`${what}: ${error?.message ?? error}`); } };

  /* qed64 reports what it has written, which moves by whole segments. The page is told what
   * has arrived instead: it shows a download, and takes minutes without news for a dead one. */
  let arrived = 0, live = false, toldAt = 0;
  const progress = (written) => Math.max(written, Math.min(bytes - 1, Math.floor(bytes * (arrived / transfer))));
  self.postMessage = (m) => post(live && m?.status === "progress" ? { ...m, bytes: progress(m.bytes) } : m);
  function count(n) {
    arrived += n;
    if (n > 0 && Date.now() - toldAt >= 500) { toldAt = Date.now(); post({ status: "progress", bytes: progress(0), total: bytes, phase: "download", sourceTotal: transfer }); }
  }

  /** A part, through as many requests as it takes. */
  async function download(url, signal) {
    for (let failures = 0, most = 0; ;) {
      let got = 0;
      const chunks = [];
      try {
        // low: the page's own files, and the runtime that compiles meanwhile, go first
        const response = await get(url, { signal, redirect: "error", priority: "low" });
        if (response.status === 404) throw new NoParts(`${url}: HTTP 404`);
        if (!response.ok || !response.body) throw new Error(`HTTP ${response.status}`);
        const size = Number(response.headers.get("content-length")) || 0;
        const reader = response.body.getReader();
        for (let r = await reader.read(); !r.done; r = await reader.read()) { chunks.push(r.value); got += r.value.length; count(r.value.length); }
        if (got < size && !response.headers.get("content-encoding")) throw new Error(`the transfer of ${url.slice(url.lastIndexOf("/") + 1)} ended early: received ${got} of ${size} bytes`);
        const whole = new Uint8Array(got);
        let at = 0;
        for (const c of chunks) { whole.set(c, at); at += c.length; }
        return whole;
      } catch (error) {
        count(-got);
        if (got > most) { most = got; failures = 0; }
        if (error instanceof NoParts || signal.aborted || failures === RETRY_MS.length) throw error;
        await new Promise((resolve) => setTimeout(resolve, RETRY_MS[failures++]));
      }
    }
  }

  /** The parts, ABREAST at a time, each a promise from the start. */
  function downloads(snapz, signal) {
    const waiting = [], done = Array.from({ length: parts }, () => { let settle; const p = new Promise((resolve, reject) => { settle = { resolve, reject }; }); p.catch(() => {}); waiting.push(settle); return p; });
    let next = 0;
    const line = async () => { while (next < parts && !signal.aborted) { const i = next++; await download(partUrl(snapz, i), signal).then(waiting[i].resolve, waiting[i].reject); } };
    for (let k = 0; k < ABREAST; k++) void line();
    return done;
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
    const threads = Math.max(1, Math.min(6, (self.navigator.hardwareConcurrency || 2) - 1, parts - 1));
    const work = align(probe.work_bytes(small.head)), input = align(Math.max(1 << 20, Math.ceil(transfer / (parts - 1)) * 8)); // for a part, and for a segment's exceptions: parts differ in size, not that much
    let top = align(small.headPart + head.length);
    const take = (n) => { const a = top; top = align(top + n); return a; };
    const region = take(bytes), addr = take(4 * probe.objects(small.head) + 8), slots = Array.from({ length: threads }, () => ({ stack: take(PAGE) + PAGE, work: take(work + input), input: take(input) }));
    const pages = Math.ceil(top / PAGE);
    if (pages > PAGE) throw new NoParts("the region does not fit a 32-bit memory");
    const memory = new WebAssembly.Memory({ initial: pages, maximum: pages, shared: true });
    const { x, at } = layout(memory);
    x.write_header(at.head, region, at.headPart);
    return { x, memory, head: at.head, region, addr, slots, input };
  }

  /** The region, segment after segment. */
  async function* decode(snapz, signal, workers) {
    const part = downloads(snapz, signal);
    const module = orNoParts("the codec", async () => { const r = await get("/region-codec.wasm", { signal }); if (!r.ok) throw new Error(`HTTP ${r.status}`); return WebAssembly.compile(await r.arrayBuffer()); });
    module.catch(() => {});
    const head = await part[0], d = await orNoParts("the decoder", async () => decoder(head, await module));
    const settle = [], decoded = Array.from({ length: parts - 1 }, () => { const p = new Promise((resolve, reject) => { settle.push({ resolve, reject }); }); p.catch(() => {}); return p; });
    const fail = (error) => { for (const s of settle) s.reject(error); };
    let next = 0;
    const compiled = await module;
    await orNoParts("the decoders", () => { for (const slot of d.slots) start(slot); });
    function start(slot) {
      const worker = new Worker(`${self.location.pathname}?decoder`);
      workers.push(worker);
      const feed = async () => {
        if (next >= parts - 1) return worker.terminate();
        const segment = next++;
        let bytes;
        try { bytes = await part[segment + 1]; } catch (error) { settle[segment].reject(error); return; }
        if (bytes.length > d.input) return fail(new NoParts(`part ${segment + 1} is larger than the index says`));
        worker.postMessage({ memory: d.memory, segment, part: bytes }, [bytes.buffer]);
      };
      worker.onmessage = ({ data: m }) => {
        if (m.error) return fail(new NoParts(`a decoder failed: ${m.error}`));
        if (m.segment !== undefined) settle[m.segment].resolve();
        void feed();
      };
      worker.onerror = (e) => { e.preventDefault?.(); fail(new NoParts(`a decoder failed: ${e.message}`)); };
      worker.postMessage({ module: compiled, memory: d.memory, at: { ...slot, room: d.input, head: d.head, region: d.region, addr: d.addr } });
    }
    const checked = (what, work) => orNoParts(what, async () => { if (!work()) throw new Error("it decodes to other bytes"); });
    let at = 0;
    for (let i = 0; i < parts - 1; i++) {
      await decoded[i];
      await checked(`segment ${i}`, () => d.x.finish(d.head, d.region, d.addr, i));
      const last = i === parts - 2, end = last ? bytes : d.x.segment_at(d.head, i + 1) >>> 0;
      if (last) await checked("the tail", () => d.x.finish_tail(d.head, d.region));
      // copies: shared memory is not something every reader of a stream takes
      while (at < end) { const n = Math.min(HANDED_ON, end - at); yield new Uint8Array(d.memory.buffer, d.region + at, n).slice(); at += n; }
    }
  }

  /** The region from its .snapz, without its first `skip` bytes. */
  async function* inflated(snapz, skip, signal) {
    const response = await get(snapz, { signal });
    if (!response.ok || !response.body) throw new Error(`HTTP ${response.status}`);
    const size = Number(response.headers.get("content-length")) || 0;
    let got = 0;
    const whole = new TransformStream({
      transform(c, to) { got += c.length; to.enqueue(c); },
      flush() { if (got < size && !response.headers.get("content-encoding")) throw new Error(`the transfer of ${snapz.slice(snapz.lastIndexOf("/") + 1)} ended early: received ${got} of ${size} bytes`); },
    });
    const reader = response.body.pipeThrough(whole).pipeThrough(new DecompressionStream("gzip")).getReader();
    for (let r = await reader.read(); !r.done; r = await reader.read()) {
      const n = Math.min(skip, r.value.length);
      skip -= n;
      if (n < r.value.length) yield r.value.subarray(n);
    }
  }

  /** qed64's one fetch: a Response over the region, or the .snapz's own. */
  self.fetch = async (url, init) => {
    const snapz = String(url);
    if (!(parts > 1 && bytes > 0 && transfer > 0)) return get(snapz, init);
    const abort = new AbortController(), workers = [];
    const stop = () => { live = false; abort.abort(); for (const w of workers) w.terminate(); };
    let chunks = decode(snapz, abort.signal, workers), first, handed = 0;
    live = true;
    try {
      first = await chunks.next();
    } catch (error) {
      stop();
      if (!(error instanceof NoParts)) throw error;
      console.warn(`[snapshot-parts] ${error.message}: fetching the .snapz instead`);
      return get(snapz, init);
    }
    const hand = (c, r) => { if (r.done) { stop(); c.close(); } else { handed += r.value.length; c.enqueue(r.value); } };
    return new Response(new ReadableStream({
      start(c) { hand(c, first); },
      async pull(c) {
        let r;
        try {
          r = await chunks.next();
        } catch (error) {
          stop();
          if (!(error instanceof NoParts)) throw error;
          console.warn(`[snapshot-parts] ${error.message}: the rest comes from the .snapz`);
          chunks = inflated(snapz, handed, new AbortController().signal);
          r = await chunks.next();
        }
        hand(c, r);
      },
      cancel: stop,
    }, { highWaterMark: 0 }), { headers: { "Content-Type": "application/octet-stream" } });
  };
  importScripts("/workers/snapshot-prefetch.worker.js");
}
