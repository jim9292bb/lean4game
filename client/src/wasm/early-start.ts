/**
 * A page opened at a game downloads the game's environment and the runtime from the
 * start, while the app itself (some megabytes of script, and then what it does before it
 * boots Lean) is still on its way. entry.ts calls this; the boot (game-boot.ts) finds
 * the download under way and takes it over.
 *
 * It decides nothing: whatever is not as a first visit expects, a game the catalog does
 * not have, an environment for another runtime, an address with a dev override, a region
 * that is cached, is left to the boot, which looks at all of it again and says so.
 */
import { bootParams } from "./boot-params";
import { openBundle } from "./gamedata-cache";
import { fallbackSnapshotName, fetchSnapshotIndexOnce, findApiGame, findSnapshotEntry, resolveRuntimeManifest, routedGameId } from "./games-api";
import { openParts } from "./snapshot-parts";
// The editor waits for its font before it shows (lean4monaco's own copy: one file on the site).
import editorFont from "../../../node_modules/lean4monaco/dist/fonts/JuliaMono-Regular.ttf?url";

/** Settles when a file the document names is here, or failed. */
const here = (link: HTMLLinkElement | null): Promise<unknown> => (!link || performance.getEntriesByName(link.href).length
  ? Promise.resolve()
  : new Promise((resolve) => { link.onload = link.onerror = resolve; }));

/** What the page shows a level with comes first: the app, then the editor's font. */
async function pageFirst(): Promise<void> {
  await here(document.querySelector<HTMLLinkElement>('link[rel="modulepreload"]'));
  const font = document.createElement("link");
  Object.assign(font, { rel: "preload", as: "font", crossOrigin: "anonymous", href: editorFont });
  document.head.append(font);
}

export async function startEarly(): Promise<void> {
  try {
    const gameId = routedGameId(), { refused, snapshots, runtime } = bootParams();
    if (gameId) void openBundle(`/data/${gameId}`); // the levels' texts: some kilobytes, which the page shows first
    if (!gameId || refused.length || snapshots || runtime) return;
    const [row, manifest, index] = await Promise.all([findApiGame(gameId), resolveRuntimeManifest(), fetchSnapshotIndexOnce()]);
    const entry = row && findSnapshotEntry(index, row.snapshot ?? fallbackSnapshotName(gameId));
    if (entry && entry.runtime === manifest.buildId) await openParts(entry, manifest, pageFirst());
  } catch { /* the boot meets it too, and reports it */ }
}
