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

type Answer = { ok: boolean; status: number; text: string };
/** The requests under way. At a boot the page and the checker's side read game.json and
 * the level's file at the same time; a browser holds the second request for a URL until
 * the first is answered and then asks again, one more round trip before the level shows. */
const underWay = new Map<string, Promise<Answer>>();

/** GET, as text: the request under way for this file when there is one, else a new one. */
export function requestGamedata(url: string): Promise<Answer> {
  const key = keyOf(url);
  let answer = underWay.get(key);
  if (!answer) {
    answer = fetch(url).then(async (r) => ({ ok: r.ok, status: r.status, text: r.ok ? await r.text() : "" })).finally(() => underWay.delete(key));
    underWay.set(key, answer);
  }
  return answer;
}

/** fetch + JSON with the cache as the offline fallback (network first: the
 * boot's copy and the server's file are the same bytes). */
export async function fetchGamedataJson<T = unknown>(url: string): Promise<T> {
  try {
    const res = await requestGamedata(url);
    if (res.ok) {
      const json = JSON.parse(res.text) as T;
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
