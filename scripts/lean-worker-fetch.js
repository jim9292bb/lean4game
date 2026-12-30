"use strict";
/* The checker's two downloads as this site has them, staged at the top of qed64's
 * lean.worker.js (scripts/stage-workers.sh). Both go through its one fetch.
 *
 * The runtime's brotli parts (client/src/wasm/runtime-brotli.ts). The browser has decoded a
 * response that says `Content-Encoding: br`; qed64's worker, which verifies a part as it was
 * served, refuses one that says so, and gets the decoded bytes without it. A server that
 * says something else sent something else: then the gzip twin named in the manifest is read.
 * A part the page has begun to load carries `ahead`, the place in shared memory where it
 * arrives; if it does not, qed64's worker asks again, and then it is fetched.
 *
 * The region a page hands its checker (client/src/wasm/snapshot-parts.ts). The checker
 * loads a region from the browser's storage, or, where that has none, as it comes from the
 * network: one fetch, whose body it copies into its heap as it arrives. The second is what
 * it does here, with a body that comes from the memory the region is being decoded into
 * (client/public/snapshot-parts.worker.js), not from the network.
 *
 * The page puts { memory, at, mark } in the `transferBytes` of its loadSnapshot message (a
 * number otherwise, and qed64's worker looks at nothing else there). */
{
  const get = self.fetch.bind(self);
  const CHUNK = 8 << 20;
  let handed = null;
  const gzip = new Map(), ahead = new Map(); // by a brotli part's url: its gzip twin's, where it arrives
  const decoded = (body) => ({ ok: true, status: 200, redirected: false, headers: new Headers(), body });
  /** `bytes` bytes at `at` in shared memory, as they get there. `words`: where two words say
   * how many are there, and whether no more will be. */
  function arriving(memory, at, bytes, words) {
    const mark = new Int32Array(memory, words, 2);
    let taken = 0;
    return new ReadableStream({
      async pull(c) {
        for (;;) {
          const here = Atomics.load(mark, 0);
          if (here >>> 0 > taken) {
            const n = Math.min(CHUNK, (here >>> 0) - taken);
            c.enqueue(new Uint8Array(memory, at + taken, n));
            taken += n;
            if (taken === bytes) c.close();
            return;
          }
          if (Atomics.load(mark, 1)) throw new Error("what the page was loading for the checker ended early");
          await Atomics.waitAsync(mark, 0, here, 1000).value;
        }
      },
    }, { highWaterMark: 0 });
  }
  async function runtimePart(url, init) {
    const a = ahead.get(url);
    if (a && ahead.delete(url)) return decoded(arriving(a.memory, a.at, a.bytes, a.mark));
    const br = await get(url, init);
    if (br.ok && br.headers.get("content-encoding") === "br") return decoded(br.body);
    void br.body?.cancel();
    const gz = await get(gzip.get(url), init);
    return gz.ok && gz.body ? decoded(gz.body.pipeThrough(new DecompressionStream("gzip"))) : gz;
  }
  self.addEventListener("message", ({ data }) => {
    for (const file of Object.values(data?.config?.runtime?.files ?? {})) for (const c of file?.chunks ?? []) if (c?.gzip) {
      gzip.set(c.url, c.gzip);
      if (c.ahead) ahead.set(c.url, { ...c.ahead, bytes: c.bytes });
    }
    const input = data?.type === "loadSnapshot" ? data.input : null;
    handed = input && typeof input.transferBytes === "object" ? { url: input.url, bytes: input.expectedBytes, ...input.transferBytes } : null;
  });
  self.fetch = (url, init) => {
    if (gzip.has(url)) return runtimePart(url, init);
    if (!handed || url !== handed.url) return get(url, init);
    const { memory, at, mark, bytes } = handed;
    handed = null;
    return Promise.resolve(decoded(arriving(memory.buffer, at, bytes, mark)));
  };
}
