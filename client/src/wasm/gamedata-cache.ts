/**
 * In-memory copy of every game-data JSON the boot fetched (game.json and all
 * level__*.json — game-boot downloads them all to place them in the worker
 * FS). The UI's per-level queries consult it when the network is gone: the
 * checker itself runs in-tab, so once loaded the game is playable offline —
 * but a reload clears the query cache and the level texts would 404.
 * Keyed by URL pathname.
 */
const cache = new Map<string, unknown>();

const keyOf = (url: string): string => {
  try { return new URL(url, window.location.origin).pathname; } catch { return url; }
};

export function rememberGamedata(url: string, json: unknown): void {
  cache.set(keyOf(url), json);
}

export function cachedGamedata<T = unknown>(url: string): T | undefined {
  return cache.get(keyOf(url)) as T | undefined;
}

type Answer = { ok: boolean; status: number; json: unknown };
/** The requests under way. At a boot the page and the checker's side read game.json and
 * the level's file at the same time; a browser holds the second request for a URL until
 * the first is answered and then asks again, one more round trip before the level shows. */
const underWay = new Map<string, Promise<Answer>>();
function requestFile(url: string): Promise<Answer> {
  const key = keyOf(url);
  let answer = underWay.get(key);
  if (!answer) {
    answer = fetch(url).then(async (r) => ({ ok: r.ok, status: r.status, json: r.ok ? JSON.parse(await r.text()) as unknown : undefined })).finally(() => underWay.delete(key));
    underWay.set(key, answer);
  }
  return answer;
}

/** `/data/<id>` → its bundle.json, game.json and every level file by name
 * (scripts/bundle-levels.mjs): one request where there were 44, which over HTTP/1.1 held
 * the browser's connections while the runtime and the snapshot waited. Kept as long as the
 * page. Null where the site has none (the dev server) or it cannot be read: the files
 * themselves are then asked for, which the offline cache has. */
const bundles = new Map<string, Promise<Record<string, unknown> | null>>();
export function openBundle(dir: string): Promise<Record<string, unknown> | null> {
  let bundle = bundles.get(dir);
  if (!bundle) {
    bundle = requestFile(`${dir}/bundle.json`).then((r) => (r.json ?? null) as Record<string, unknown> | null, () => null);
    bundles.set(dir, bundle);
    void bundle.then((b) => { if (!b) bundles.delete(dir); });
  }
  return bundle;
}

/** GET, as JSON: from the game's bundle when this is a level's file, or game.json of a game
 * whose bundle was asked for; else from the request under way for this file, or a new one.
 * What a bundle holds is every reader's, to read only. */
export function requestGamedata(url: string): Promise<Answer> {
  const [, dir, file] = /^(.*)\/([^/]*)$/.exec(keyOf(url)) ?? [, "", ""];
  const bundle = file.startsWith("level__") ? openBundle(dir) : bundles.get(dir);
  if (!bundle) return requestFile(url);
  return bundle.then((b) => (b && file in b ? { ok: true, status: 200, json: b[file] } : requestFile(url)));
}

/** fetch + JSON with the cache as the offline fallback (network first: the
 * boot's copy and the server's file are the same bytes). */
export async function fetchGamedataJson<T = unknown>(url: string): Promise<T> {
  try {
    const res = await requestGamedata(url);
    if (res.ok) {
      const json = structuredClone(res.json) as T; // the page's own, as from a file of its own
      rememberGamedata(url, json);
      return json;
    }
  } catch {
    /* offline or blocked: fall through */
  }
  const hit = cachedGamedata<T>(url);
  if (hit !== undefined) return hit;
  throw new Error(`gamedata unavailable: ${url}`);
}
