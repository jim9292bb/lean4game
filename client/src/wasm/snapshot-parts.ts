/**
 * A game's environment from the site's graph parts (infra/site-objects.mjs): the
 * index entry's `graphParts` lists their sizes, and the site's own prefetch worker
 * (client/public/snapshot-parts.worker.js) decodes them and stores the region where
 * qed64's prefetchRaw does. It falls back to the entry's .snapz; an entry without parts
 * downloads as it always did.
 *
 * Two ways lead to it:
 *  - `partsWorkerUrl`: prefetchRaw runs it in place of qed64's, and the checker loads
 *    the region once it is stored ("Prepare offline", and any session but the first);
 *  - `openParts`: the page runs it, and hands its first checker the memory it decodes
 *    into, so the checker need not wait for the browser to store a gigabyte and read it
 *    again. It is stored meanwhile, for the next visit.
 */
import type { BrotliChunk } from "./runtime-brotli";
import { PREFETCH_SILENCE_MS, isRawCached, prefetchRaw, probeMemory64, snapshotCacheKey, type LeanSession, type ProgressInfo, type RuntimeManifest, type SnapshotEntry, type StatusSink } from "qed64/embed";

type Entry = SnapshotEntry & { graphParts?: readonly number[]; graphText?: { bytes: number; br: number } };

/** The prefetch worker for an entry's parts, or undefined (qed64's own) when it
 * lists none, or this page may not share memory between workers. */
export function partsWorkerUrl(entry: Entry): string | undefined {
  const parts = entry.graphParts ?? [], text = entry.graphText;
  if (parts.length < 2 || !text || !globalThis.crossOriginIsolated) return undefined;
  return `/snapshot-parts.worker.js?parts=${parts.join()}&text=${text.bytes},${text.br}&bytes=${entry.bytes}`;
}

/** Start an entry's region from its parts, before the session that will load it
 * asks. The session's own prefetch (qed64 loadSnapshotForBoot, which offers no
 * worker to choose) then joins this one: prefetchRaw is single-flight in the page and
 * the worker is the first caller's. A region already cached, or another tab's, is
 * prefetchRaw's to find; a failure is the session's to report, or to try again when
 * it came before the session asked. Nothing starts in a browser that cannot run the
 * checker. */
export function startParts(entry: Entry): void {
  const workerUrl = partsWorkerUrl(entry);
  if (workerUrl && probeMemory64()) void prefetchRaw(entry, { onBusy: "wait", workerUrl });
}

/** Where the checker finds the region: lean-worker-fetch.js reads this. */
interface Region { memory: WebAssembly.Memory; at: number; mark: number }

/** A region on its way to the page's first checker. */
export interface HandedParts {
  /** What qed64's loader does for a session, from the decoder's memory: resolves whether
   * the checker has the region. False is no failure of the session: the region then comes
   * the usual way. */
  load(session: LeanSession, ui: StatusSink): Promise<boolean>;
  /** The sink a session that loads by `load` reports to: the region's bytes are the
   * download's, which `load` reports, not those the checker has taken. */
  sink(ui: StatusSink): StatusSink;
  /** The runtime for that session: its slices come from the same worker, once decoded for
   * all, and start before there is a session to ask for them. */
  runtime: RuntimeManifest;
  /** Whether the region was stored; settles when the worker is done. */
  stored: Promise<boolean>;
}

/** A slice of the runtime on its way: lean-worker-fetch.js reads this too. */
interface Ahead { memory: SharedArrayBuffer; at: number; mark: number }
type AheadChunk = BrotliChunk & { ahead?: Ahead };

/** Room for the runtime's slices and, for each, two words: how many bytes are here, whether
 * no more will be. Null when they are not in brotli: qed64's worker then loads them. */
function runtimeRoom(runtime: RuntimeManifest) {
  const files = Object.entries(runtime.files) as unknown as [string, { chunks: AheadChunk[] }][], all = files.flatMap(([, f]) => f.chunks);
  if (!all.every((c) => c.gzip)) return null;
  const memory = new SharedArrayBuffer(8 * all.length + all.reduce((n, c) => n + c.bytes, 0)), chunks: (BrotliChunk & Ahead)[] = [];
  let mark = 0, at = 8 * all.length;
  const placed = (c: AheadChunk): AheadChunk => {
    const ahead = { memory, at, mark };
    chunks.push({ ...c, ...ahead });
    mark += 8;
    at += c.bytes;
    return { ...c, ahead };
  };
  const manifest = { ...runtime, files: Object.fromEntries(files.map(([name, f]) => [name, { ...f, chunks: f.chunks.map(placed) }])) } as unknown as RuntimeManifest;
  return {
    manifest,
    /** What the worker is asked for. */
    order: { memory, chunks } as { memory: SharedArrayBuffer; chunks: typeof chunks } | undefined,
    /** No more will come: whoever waits for some loads it itself. */
    end() { for (const c of chunks) { const words = new Int32Array(c.memory, c.mark, 2); if (words[0] !== c.bytes) { Atomics.store(words, 1, 1); Atomics.notify(words, 0); } } },
    /** A hundred megabytes: the checker has its own copy. */
    drop() {
      for (const f of Object.values(manifest.files) as unknown as { chunks: AheadChunk[] }[]) for (const c of f.chunks) delete c.ahead;
      chunks.length = 0;
      this.order = undefined;
    },
  };
}

const opened = new Map<string, Promise<HandedParts | null>>();
/** Start an entry's region from its parts for the checker about to boot, and the runtime
 * before it, once in the page; both wait for `first`, files of the page's own. Null when
 * the region is to come the usual way: it is cached, another tab or a Prepare fetches it,
 * the parts are no use here, or the device is small. While the worker lives this page holds
 * the lock prefetchRaw takes for a region being written, so everyone else waits for it as
 * for another tab's. */
export function openParts(entry: Entry, runtime: RuntimeManifest, first: Promise<unknown> = Promise.resolve()): Promise<HandedParts | null> {
  const key = snapshotCacheKey(entry), parts = opened.get(key) ?? open(entry, runtime, first);
  opened.set(key, parts);
  return parts;
}

/** For some seconds the region is there twice, in the decoder's memory and the checker's:
 * about 3.5 GB in all, where storing it in between keeps to 2.2. Chrome says 8 for "8 GB or
 * more", and other browsers nothing. */
const smallDevice = () => ((navigator as { deviceMemory?: number }).deviceMemory ?? 8) < 8;

async function open(entry: Entry, runtime: RuntimeManifest, first: Promise<unknown>): Promise<HandedParts | null> {
  const url = partsWorkerUrl(entry), key = snapshotCacheKey(entry);
  if (!url || smallDevice() || !probeMemory64() || !navigator.locks || !("waitAsync" in Atomics) || (await isRawCached(entry)) !== false) return null;
  return new Promise((opened) => {
    void navigator.locks.request(`qed64-raw:${key}`, { ifAvailable: true }, async (lock) => {
      if (!lock || (await isRawCached(entry)) !== false) return opened(null);
      const parts = run(entry, `${url}&hand=1`, key, first, runtime);
      opened(parts);
      await parts.stored;
    }).catch(() => opened(null));
  });
}

function run(entry: Entry, url: string, key: string, first: Promise<unknown>, manifest: RuntimeManifest): HandedParts {
  void Promise.resolve().then(() => navigator.storage.persist?.()).catch(() => { /* best effort, as prefetchRaw asks */ });
  const worker = new Worker(url), runtime = runtimeRoom(manifest);
  let region: Region | null = null, loaded = 0, report: (() => void) | undefined, silent: ReturnType<typeof setTimeout> | undefined;
  let laidOut!: () => void, end!: (stored: boolean) => void;
  // Not the region itself: a promise keeps what it resolved to, and this one a gigabyte.
  const known = new Promise<void>((r) => { laidOut = r; }), stored = new Promise<boolean>((r) => { end = r; });
  const settle = (done: boolean, why?: string) => {
    clearTimeout(silent);
    worker.onmessage = worker.onerror = null;
    worker.terminate();
    if (why) console.warn(`[snapshot-parts] ${why}`);
    // A checker still waiting for bytes is told there are no more.
    if (region && !done) { const mark = new Int32Array(region.memory.buffer, region.mark, 2); Atomics.store(mark, 1, 1); Atomics.notify(mark, 0); }
    region = null; // the checker's copy is its own
    runtime?.end();
    if (done) runtime?.drop();
    laidOut();
    end(done);
  };
  const heard = () => { clearTimeout(silent); silent = setTimeout(() => settle(false, `nothing heard for ${PREFETCH_SILENCE_MS / 1000} s`), PREFETCH_SILENCE_MS); };
  worker.onerror = (e) => { e.preventDefault?.(); settle(false, `the worker failed: ${e.message}`); };
  worker.onmessage = ({ data: m }: MessageEvent<{ status: string; bytes?: number; error?: string } & Region>) => {
    heard();
    if (m.status === "region") { region = { memory: m.memory, at: m.at, mark: m.mark }; laidOut(); }
    else if (m.status === "progress") { loaded = m.bytes ?? 0; report?.(); }
    else settle(m.status === "done" || m.status === "already-cached", m.error);
  };
  heard();
  void first.then(() => worker.postMessage({ go: true, runtime: runtime?.order }));
  worker.postMessage({ url: entry.url, cacheKey: key, rawBytes: entry.bytes, ...(entry.transfer ? { transferBytes: entry.transfer } : {}) });

  return {
    stored,
    runtime: runtime?.manifest ?? manifest,
    sink: (ui) => ({ ...ui, progress: (label: string, info?: ProgressInfo) => { if (info?.phase !== "snapshot") ui.progress(label, info); } }),
    async load(session, ui) {
      const step = { stage: "snapshot", subject: entry.name } as const;
      report = () => ui.progress(`preparing the ${entry.name} environment`, { phase: "snapshot", loaded, total: entry.bytes, unit: "bytes", ...step, step: "download" });
      report();
      try {
        await known;
        if (!region) return false;
        return (await session.loadSnapshot(entry.url, `${entry.name}.snap`, entry.bytes, undefined, entry.runtime, region as unknown as number)).success;
      } catch (e) {
        console.warn(`[snapshot-parts] ${(e as Error)?.message ?? e}: the region is loaded once it is stored`);
        return false;
      } finally { report = undefined; runtime?.drop(); worker.postMessage({ store: true }); }
    },
  };
}
