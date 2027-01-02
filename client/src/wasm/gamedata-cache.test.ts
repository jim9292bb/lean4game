// Run: node --import ./client/src/wasm/ts-resolve-hook.mjs client/src/wasm/gamedata-cache.test.ts
// The page and the boot read game.json and the level's file at the same time: one request
// serves both; once answered the next read asks again; a failure is each reader's own to
// treat (the page's falls back to what it has). A level's file comes from the game's bundle,
// asked for once and kept, and so does game.json where there is one; without a bundle, or
// for a file it lacks, the files are asked for as ever.
import assert from "node:assert/strict";
import { cachedGamedata, fetchGamedataJson, openBundle, rememberGamedata, requestGamedata } from "./gamedata-cache";

const g = globalThis as unknown as { window: unknown; fetch: unknown };
g.window = { location: { origin: "https://site.test" } };
const waiting: { url: string; answer: (r: Response) => void; fail: (e: Error) => void }[] = [];
g.fetch = (url: string) => new Promise<Response>((answer, fail) => { waiting.push({ url, answer, fail }); });
const json = (v: unknown) => new Response(JSON.stringify(v));

async function main(): Promise<void> {
  const page = fetchGamedataJson<{ n: number[] }>("https://site.test/data/g/a/b/game.json"), boot = requestGamedata("/data/g/a/b/game.json");
  assert.equal(waiting.length, 1, "one request for the two spellings of one file");
  const other = requestGamedata("/data/g/a/b/inventory.json");
  assert.equal(waiting.length, 2, "another file is another request");
  waiting[0].answer(json({ n: [1] })); waiting[1].answer(json({}));
  const own = await page, theirs = (await boot).json;
  assert.deepEqual([own, theirs, (await other).ok], [{ n: [1] }, { n: [1] }, true]);
  assert.notEqual(own, theirs, "the page's copy is its own");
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

  // The bundle: one request for every level's file and for game.json, for good.
  const before = waiting.length, asked = () => waiting.slice(before).map((w) => w.url), level = (n: number) => `/data/g/c/d/level__W__${n}.json`;
  const some = [fetchGamedataJson(`https://site.test${level(1)}`), requestGamedata(level(2)).then((a) => a.json), requestGamedata("/data/g/c/d/game.json").then((a) => a.json)];
  const missing = requestGamedata(level(3)).then((a) => a.status);
  assert.deepEqual(asked(), ["/data/g/c/d/bundle.json"]);
  waiting[before].answer(json({ "game.json": { n: 0 }, "level__W__1.json": { n: 1 }, "level__W__2.json": { n: 2 } }));
  assert.deepEqual(await Promise.all(some), [{ n: 1 }, { n: 2 }, { n: 0 }]);
  await new Promise((r) => setTimeout(r));
  assert.deepEqual(asked(), ["/data/g/c/d/bundle.json", level(3)], "what it lacks is asked for");
  waiting[before + 1].answer(new Response("no", { status: 404 }));
  assert.equal(await missing, 404);
  assert.deepEqual((await requestGamedata("/data/g/c/d/game.json")).json, { n: 0 });
  assert.equal(asked().length, 2, "kept");

  // No bundle: a site without one, a dev server that answers every address with its page, no link.
  for (const [i, end] of [(w: (typeof waiting)[0]) => w.answer(new Response("no", { status: 404 })), (w: (typeof waiting)[0]) => w.answer(new Response("<!doctype html>")), (w: (typeof waiting)[0]) => w.fail(new TypeError("Failed to fetch"))].entries()) {
    const at: number = waiting.length, url = `/data/g/none/${i}/level__W__1.json`, one = requestGamedata(url).then((a) => a.json);
    assert.equal(waiting[at].url, `/data/g/none/${i}/bundle.json`);
    end(waiting[at]);
    await new Promise((r) => setTimeout(r));
    assert.equal(waiting[at + 1].url, url);
    waiting[at + 1].answer(json({ n: i }));
    assert.deepEqual(await one, { n: i });
    void openBundle(`/data/g/none/${i}`);
    assert.equal(waiting.length, at + 3, "the next reader tries again");
  }
  console.log("ok - gamedata-cache");
}
main().catch((e) => { console.error(e); process.exit(1); });
