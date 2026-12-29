/* The snapshot prefetch worker, reading the site's zstd copy of the region.
 *
 * qed64's own worker (/workers/snapshot-prefetch.worker.js, unchanged, loaded
 * below) downloads an environment into OPFS with one fetch of its .snapz. This
 * one hands it the same region from the zstd parts beside that file
 * (infra/site-objects.mjs), decoded by the browser: a fifth less to download. It
 * is a worker of its own because qed64's prefetchRaw takes a `workerUrl`
 * (client/src/wasm/snapshot-parts.ts gives it, for an entry that lists parts).
 *
 * A cut costs a part, not the region. The part is asked for again and what was
 * already handed on is skipped; the parts before it are not touched, and after a
 * reload the browser's HTTP cache has them. A browser never resumes a response with
 * a Content-Encoding by itself.
 *
 * Where the parts are no use (the site has none, or the browser did not decode
 * them) the .snapz is fetched as before.
 *
 * ?parts=<how many>&slice=<bytes each decodes to>&bytes=<the region's>. */
"use strict";
(() => {
  const params = new URL(self.location.href).searchParams;
  const parts = Number(params.get("parts")), slice = Number(params.get("slice")), bytes = Number(params.get("bytes"));
  /** The waits before a part is asked for again; as many failures in a row without a new byte are an outage, and qed64's to report. */
  const RETRY_MS = [500, 2000, 4000];
  const MAGIC = [0x6f, 0x6c, 0x65, 0x61, 0x6e]; // "olean", how every region starts
  const get = self.fetch.bind(self);
  const partUrl = (snapz, i) => snapz.replace(/\.snapz$/, `.zst-${String(i).padStart(3, "0")}.snapz`);

  /** The parts are no use here: take the .snapz. */
  class NoParts extends Error {}

  async function open(url, signal) {
    const response = await get(url, { signal, redirect: "error" });
    if (response.status === 404) throw new NoParts(`${url}: HTTP 404`);
    if (!response.ok || !response.body) throw new Error(`HTTP ${response.status}`);
    return response;
  }

  /** The bytes part `i` decodes to, through as many requests as it takes. */
  async function* decoded(url, i, response, signal) {
    const size = i < parts - 1 ? slice : bytes - slice * (parts - 1);
    let at = 0, failures = 0;
    while (at < size) {
      let passed = 0;
      try {
        const reader = (await (response ?? open(url, signal))).body.getReader();
        response = null;
        for (let r = await reader.read(); !r.done; r = await reader.read()) {
          if (i === 0 && passed === 0 && MAGIC.some((b, k) => r.value[k] !== b)) throw new NoParts(`${url} was not decoded`);
          const chunk = r.value.subarray(Math.max(0, at - passed)); // what an earlier request brought is not handed on twice
          passed += r.value.length;
          if (passed > size) throw new NoParts(`${url} decodes to more than its ${size} bytes`);
          if (!chunk.length) continue;
          at += chunk.length;
          failures = 0;
          yield chunk;
        }
        if (at < size) throw new Error(`the transfer of ${url.slice(url.lastIndexOf("/") + 1)} ended early: received ${passed} of ${size} bytes`);
      } catch (error) {
        response = null;
        if (error instanceof NoParts || signal.aborted || failures === RETRY_MS.length) throw error;
        await new Promise((resolve) => setTimeout(resolve, RETRY_MS[failures++]));
      }
    }
  }

  /** The region, part after part; the next one is under way before it is needed. */
  async function* region(snapz, signal) {
    const start = (i) => { const r = open(partUrl(snapz, i), signal); r.catch(() => {}); return r; };
    let next = start(0);
    for (let i = 0; i < parts; i++) {
      const response = next;
      next = i + 1 < parts ? start(i + 1) : null;
      yield* decoded(partUrl(snapz, i), i, response, signal);
    }
  }

  /** qed64's one fetch: a Response over the region, or the .snapz's own. */
  self.fetch = async (url, init) => {
    const snapz = String(url);
    if (!(parts > 0 && slice > 0 && bytes > slice * (parts - 1) && bytes <= slice * parts)) return get(snapz, init);
    const abort = new AbortController(), chunks = region(snapz, abort.signal);
    let first;
    try {
      first = await chunks.next();
    } catch (error) {
      abort.abort();
      if (!(error instanceof NoParts)) throw error;
      console.warn(`[snapshot-parts] ${error.message}: fetching the .snapz instead`);
      return get(snapz, init);
    }
    return new Response(new ReadableStream({
      start(c) { c.enqueue(first.value); },
      async pull(c) {
        const r = await chunks.next();
        if (r.done) c.close(); else c.enqueue(r.value);
      },
      cancel() { abort.abort(); },
    }), { headers: { "Content-Type": "application/octet-stream" } });
  };
})();
importScripts("/workers/snapshot-prefetch.worker.js");
