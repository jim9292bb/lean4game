/* scripts/stage-workers.sh, the runtime-schema check (QED64's review, M3):
 * `node --test scripts/stage-workers.test.mjs`.
 *
 * The real script runs in this tree, so it needs the install (npm ci) and the
 * earlier checks must pass. STAGE_WORKERS_RECORD and STAGE_WORKERS_CLOSURE
 * point its floor and schema checks at temp copies of the pinned record and
 * closure, with the two keys under test set per case, so the cases do not
 * depend on what the current pin lists. Refusals exit before staging; every
 * accepting case runs with --check, which writes nothing, and the one that
 * stages does it into a temp directory (STAGE_WORKERS_PUB).
 */
import test, { after, before } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import vm from "node:vm";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const V1 = "org.lean-browser64.runtime/v1", V2 = "org.lean-browser64.runtime/v2", V9 = "org.lean-browser64.runtime/v9";
let tmp, RECORD, CLOSURE;

before(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), "l4g-stage-workers-"));
  RECORD = JSON.parse(fs.readFileSync(path.join(root, "wasm/lean4-wasm64-release.json"), "utf8"));
  const pkg = path.dirname(createRequire(path.join(root, "client/package.json")).resolve("qed64/package.json"));
  CLOSURE = JSON.parse(fs.readFileSync(path.join(pkg, "embedding/closure.json"), "utf8"));
});
after(() => { if (tmp) fs.rmSync(tmp, { recursive: true, force: true }); });

const script = (args, env = {}) => spawnSync("bash", ["scripts/stage-workers.sh", ...args], { cwd: root, encoding: "utf8", env: { ...process.env, ...env } });

/** The script on copies with these runtime keys set (undefined: absent). */
function check({ schema, manifestSchemas, minKernelPatch, gzipSchema }, args = ["--check"]) {
  const rec = structuredClone(RECORD), clo = structuredClone(CLOSURE);
  delete rec.runtime.schema;
  delete clo.runtime.manifestSchemas;
  if (schema !== undefined) rec.runtime.schema = schema;
  if (manifestSchemas !== undefined) clo.runtime.manifestSchemas = manifestSchemas;
  if (minKernelPatch !== undefined) clo.runtime.minKernelPatch = minKernelPatch;
  const STAGE_WORKERS_RECORD = path.join(tmp, "release.json"), STAGE_WORKERS_CLOSURE = path.join(tmp, "closure.json"), STAGE_WORKERS_GZIP_MANIFEST = path.join(tmp, "gzip.json");
  fs.rmSync(STAGE_WORKERS_GZIP_MANIFEST, { force: true });
  if (gzipSchema !== undefined) fs.writeFileSync(STAGE_WORKERS_GZIP_MANIFEST, JSON.stringify({ schema: gzipSchema }));
  fs.writeFileSync(STAGE_WORKERS_RECORD, JSON.stringify(rec));
  fs.writeFileSync(STAGE_WORKERS_CLOSURE, JSON.stringify(clo));
  return script(args, { STAGE_WORKERS_RECORD, STAGE_WORKERS_CLOSURE, STAGE_WORKERS_GZIP_MANIFEST });
}

test("the pin as installed passes --check, floor and schema", () => {
  const r = script(["--check"]);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /meets their floor/);
  assert.match(r.stdout, /they read runtime schema org\.lean-browser64\.runtime\/v/);
});

for (const [name, keys, served] of [
  ["no schema in the record, no list in the closure (v1 on both sides)", {}, V1],
  ["a v1 record, no list", { schema: V1 }, V1],
  ["no schema in the record, a v1 list", { manifestSchemas: [V1] }, V1],
  ["no schema in the record, a list of v1 and v2", { manifestSchemas: [V1, V2] }, V1],
  ["a v1 record, a list of v1 and v2", { schema: V1, manifestSchemas: [V1, V2] }, V1],
  ["a v2 record, a list of v1 and v2", { schema: V2, manifestSchemas: [V1, V2] }, V2],
]) {
  test(`accepted: ${name}`, () => {
    const r = check(keys);
    assert.equal(r.status, 0, r.stderr);
    assert.ok(r.stdout.includes(`they read runtime schema ${served} `), r.stdout);
  });
}

for (const [name, keys, schema] of [
  ["a v2 record, no list (an old worker reads v1 only)", { schema: V2 }, V2],
  ["a v2 record, a v1 list", { schema: V2, manifestSchemas: [V1] }, V2],
  ["a schema nobody reads", { schema: V9, manifestSchemas: [V1, V2] }, V9],
  ["a v1 record, a v2-only list", { schema: V1, manifestSchemas: [V2] }, V1],
  ["no schema in the record (v1), a v2-only list", { manifestSchemas: [V2] }, V1],
  ["an empty list", { schema: V1, manifestSchemas: [] }, V1],
  ["a list that is not a list", { schema: V1, manifestSchemas: V1 }, V1],
]) {
  test(`refused, exit 2: ${name}`, () => {
    const r = check(keys);
    assert.equal(r.status, 2, r.stdout + r.stderr);
    assert.match(r.stderr, /^stage-workers: the qed64 workers read runtime manifest schemas /);
    assert.ok(r.stderr.includes(`schema ${JSON.stringify(schema)} `), r.stderr);
    assert.match(r.stderr, /closure\.json runtime\.manifestSchemas/);
  });
}

test("the site's own gzip manifest: its schema must be one the workers read too, and the refusal names the file", () => {
  const ok = check({ schema: V1, manifestSchemas: [V1, V2], gzipSchema: V2 });
  assert.equal(ok.status, 0, ok.stderr);
  assert.ok(ok.stdout.includes(`they read runtime schema ${V2} (${path.join(tmp, "gzip.json")})`), ok.stdout);
  for (const manifestSchemas of [undefined, [V1]]) {
    const r = check({ schema: V1, manifestSchemas, gzipSchema: V2 });
    assert.equal(r.status, 2, r.stdout + r.stderr);
    assert.match(r.stderr, /^stage-workers: the qed64 workers read runtime manifest schemas .*gzip\.json is "org\.lean-browser64\.runtime\/v2"/);
  }
});

test("a build refuses too, before it stages anything", () => {
  const r = check({ schema: V2 }, []);
  assert.equal(r.status, 2, r.stdout + r.stderr);
  assert.match(r.stderr, /read runtime manifest schemas/);
  assert.doesNotMatch(r.stdout, /staged workers/);
});

test("the floor still reads the same closure, and refuses first", () => {
  const r = check({ schema: V2, minKernelPatch: "9999" });
  assert.equal(r.status, 2, r.stdout + r.stderr);
  assert.match(r.stderr, /need kernel patch 9999 or newer/);
});

test("lean.worker.js is staged with its siblings in it: it asks the site for none of them, and for anything else as before", () => {
  const pub = path.join(tmp, "pub"), r = script([], { STAGE_WORKERS_PUB: pub });
  assert.equal(r.status, 0, r.stderr);
  const pkg = path.join(path.dirname(createRequire(path.join(root, "client/package.json")).resolve("qed64/package.json")), "public/workers");
  const own = (dir, f) => fs.readFileSync(path.join(dir, f), "utf8");
  for (const f of fs.readdirSync(path.join(pub, "workers"))) if (f !== "lean.worker.js") assert.equal(own(path.join(pub, "workers"), f), own(pkg, f), `${f}: as qed64 ships it`);
  /** The worker as a browser starts it: what it asks for, says and publishes. */
  const start = (dir) => {
    const asked = [], said = [];
    const self = { fetch: async () => {}, postMessage: (m) => said.push(m), addEventListener() {}, setTimeout, clearTimeout, setInterval, clearInterval, console, URL, atob, TextEncoder, TextDecoder, WebAssembly, performance, navigator: { hardwareConcurrency: 4 }, location: new URL("https://site.test/workers/lean.worker.js") };
    self.self = self;
    const context = vm.createContext(self);
    self.importScripts = (...urls) => { for (const u of urls) { asked.push(u); if (fs.existsSync(path.join(dir, u))) vm.runInContext(own(dir, u), context); } };
    vm.runInContext(own(dir, "lean.worker.js"), context);
    return { asked, said: JSON.stringify(said), published: Object.keys(self).filter((k) => k.startsWith("Qed64")).sort(), context };
  };
  const before = start(pkg), now = start(path.join(pub, "workers"));
  assert.ok(before.asked.length >= 3 && before.asked.every((u) => fs.existsSync(path.join(pkg, u))), before.asked.join(" "));
  assert.deepEqual(now.asked, []);
  assert.equal(now.said, before.said, "it starts, and says the same");
  for (const name of before.published) assert.ok(now.published.includes(name), name);
  assert.match(before.said, /"type":"boot"/);
  vm.runInContext('importScripts("lsp-front-door.js", "blob:https://site.test/glue"); importScripts("/other.js")', now.context);
  assert.deepEqual(now.asked, ["blob:https://site.test/glue", "/other.js"]);

  // A thread's script is qed64's, and after it what scripts/lean-worker-stack.js adds in a browser that has a second stack.
  const thread = ({ context }, WebAssembly) => { context.WebAssembly = WebAssembly; return vm.runInContext('pthreadPrelude("id", "blob:https://site.test/glue")', context); };
  let calls = 0;
  const second = { Module: class {}, Instance: class { exports = { f() { calls = 1000; }, n: () => calls, z() {} }; }, promising: () => async () => { calls = 2000; } };
  const theirs = thread(before, {}), ours = thread(now, second);
  assert.match(theirs, /importScripts/);
  assert.equal(thread(now, {}), theirs);
  assert.ok(ours.startsWith(theirs) && ours.slice(theirs.length).startsWith("(function onSecondStack("), ours.slice(theirs.length, theirs.length + 80));
});
