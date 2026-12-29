/**
 * A game's environment from the site's zstd copy (infra/site-objects.mjs): the
 * index entry's `zstdParts` lists the parts' sizes, and qed64's prefetchRaw reads
 * them through the site's own prefetch worker (client/public/
 * snapshot-parts.worker.js), which falls back to the entry's .snapz. An entry
 * without parts downloads as it always did.
 */
import { prefetchRaw, probeMemory64, type SnapshotEntry } from "qed64/embed";

/** What a part decodes to, the last one apart: SNAPSHOT_SLICE of infra/site-objects.mjs (snapshot-parts.test.ts holds the two equal). */
export const SNAPSHOT_SLICE = 64 * 1024 * 1024;

type Entry = SnapshotEntry & { zstdParts?: readonly number[] };

/** The prefetch worker for an entry's parts, or undefined (qed64's own) when it
 * lists none that fit it. */
export function partsWorkerUrl(entry: Entry): string | undefined {
  const count = entry.zstdParts?.length;
  if (!count || count !== Math.ceil(entry.bytes / SNAPSHOT_SLICE)) return undefined;
  return `/snapshot-parts.worker.js?parts=${count}&slice=${SNAPSHOT_SLICE}&bytes=${entry.bytes}`;
}

/** Start an entry's region from its parts, before a session that will load it is
 * made. The session's own prefetch (qed64 loadSnapshotForBoot, which offers no
 * worker to choose) then joins this one: prefetchRaw is single-flight in the page and
 * the worker is the first caller's. A region already cached, or another tab's, is
 * prefetchRaw's to find; a failure is the session's to report, or to try again when
 * it came before the session asked. Nothing starts in a browser that cannot run the
 * checker. */
export function startParts(entry: Entry): void {
  const workerUrl = partsWorkerUrl(entry);
  if (workerUrl && globalThis.crossOriginIsolated && probeMemory64()) void prefetchRaw(entry, { onBusy: "wait", workerUrl });
}
