/**
 * A game's environment from the site's graph parts (infra/site-objects.mjs): the
 * index entry's `graphParts` lists their sizes, and qed64's prefetchRaw reads them
 * through the site's own prefetch worker (client/public/snapshot-parts.worker.js),
 * which falls back to the entry's .snapz. An entry without parts downloads as it
 * always did.
 */
import { prefetchRaw, probeMemory64, type SnapshotEntry } from "qed64/embed";
import { transferBytes } from "./sizes";

type Entry = SnapshotEntry & { graphParts?: readonly number[] };

/** The prefetch worker for an entry's parts, or undefined (qed64's own) when it
 * lists none, or this page may not share memory between workers. */
export function partsWorkerUrl(entry: Entry): string | undefined {
  const count = entry.graphParts?.length ?? 0;
  if (count < 2 || !globalThis.crossOriginIsolated) return undefined;
  return `/snapshot-parts.worker.js?parts=${count}&bytes=${entry.bytes}&transfer=${transferBytes(entry)}`;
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
