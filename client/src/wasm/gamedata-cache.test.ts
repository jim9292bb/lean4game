// Run: node --import ./client/src/wasm/ts-resolve-hook.mjs client/src/wasm/gamedata-cache.test.ts
// The page and the boot read game.json and the level's file at the same time: one request
// serves both, each with its own copy; once answered the next read asks again; a failure
// is each reader's own to treat (the page's falls back to what it has).
import assert from "node:assert/strict";
import { cachedGamedata, fetchGamedataJson, rememberGamedata, requestGamedata } from "./gamedata-cache";

const g = globalThis as unknown as { window: unknown; fetch: unknown };
g.window = { location: { origin: "https://site.test" } };
const waiting: { url: string; answer: (r: Response) => void; fail: (e: Error) => void }[] = [];
g.fetch = (url: string) => new Promise<Response>((answer, fail) => { waiting.push({ url, answer, fail }); });
const json = (v: unknown) => new Response(JSON.stringify(v));

async function main(): Promise<void> {
  const page = fetchGamedataJson<{ n: number[] }>("https://site.test/data/g/a/b/game.json"), boot = requestGamedata("/data/g/a/b/game.json");
  assert.equal(waiting.length, 1, "one request for the two spellings of one file");
  const other = requestGamedata("/data/g/a/b/level__W__1.json");
  assert.equal(waiting.length, 2, "another file is another request");
  waiting[0].answer(json({ n: [1] })); waiting[1].answer(json({}));
  const own = await page, text = (await boot).text;
  assert.deepEqual([own, JSON.parse(text), (await other).ok], [{ n: [1] }, { n: [1] }, true]);
  assert.equal(cachedGamedata("/data/g/a/b/game.json"), own);

  const again = fetchGamedataJson("/data/g/a/b/game.json");
  assert.equal(waiting.length, 3, "answered: the next read asks the site again");
  waiting[2].answer(json({ n: [2] }));
  assert.deepEqual(await again, { n: [2] });

  for (const end of [(w: (typeof waiting)[0]) => w.fail(new TypeError("Failed to fetch")), (w: (typeof waiting)[0]) => w.answer(new Response("no", { status: 503 }))]) {
    const at = waiting.length, one = fetchGamedataJson("/data/g/a/b/game.json"), two = requestGamedata("/data/g/a/b/game.json").then((r) => r.status, (e) => String(e));
    const unknown = fetchGamedataJson("/data/g/a/b/never.json").catch((e) => String(e));
    end(waiting[at]); end(waiting[at + 1]);
    assert.deepEqual(await one, { n: [2] }, "the page keeps what it has");
    assert.ok([503, "TypeError: Failed to fetch"].includes(await two), "the boot hears of it");
    assert.equal(await unknown, "Error: gamedata unavailable: /data/g/a/b/never.json");
  }
  rememberGamedata("https://site.test/data/x.json", 7);
  assert.equal(cachedGamedata("/data/x.json"), 7);
  console.log("ok - gamedata-cache");
}
main().catch((e) => { console.error(e); process.exit(1); });
