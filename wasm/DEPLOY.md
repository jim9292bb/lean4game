# Deploying the wasm64 game to Cloudflare

Same shape as the QED64 editor (`qed64/docs/DEPLOY.md`): the app shell is a
**Cloudflare Worker with static assets**, the multi-GB artifacts stream from
**R2**, one origin, cross-origin isolation headers on every response
(`infra/worker.js`; `client/public/_headers` is the defensive copy). Free
tier: R2 10 GB with zero egress, Workers 100 k requests/day.

`infra/worker.js` is QED64's edge-worker library, `qed64/edge` from the
pinned `qed64` package (QED64 `docs/DEPLOY.md`, "Using qed64/edge in your
own Worker", since the QED64 `385a1ac` pin): `createWorker({ r2Prefix:
"lean4game/", release, isImmutable, decorate, extraRoutes })` with the
hardened defaults on (`siteWorker(record)` builds it; the default export is
`siteWorker()` for `wasm/lean4-wasm64-release.json`). The site adds the
SEC1 `Content-Security-Policy` (`decorate`), vite's hashed `/assets/`
bundles as immutable (`isImmutable` is the library's own `isImmutable`,
imported, plus that one rule) and its two indexes from the deploy's assets
(`extraRoutes`, "Deploy, in order" below); everything else below (routing,
caching, ranges, HEAD) is the library's. Wrangler bundles it from the workspace's hoisted
`node_modules/qed64` (`infra/worker.test.mjs` checks it is the client's
install). Next to the pre-library worker it is stricter or adds in four
places: GET and HEAD only on artifacts (anything else 405 with `Allow: GET,
HEAD`, no-store); a binding that throws or is missing answers 500
"internal error" with the isolation headers, the CSP and no-store instead
of Cloudflare's error page; a full artifact GET states its
`Content-Length`, and an asset HEAD gets the length a GET would (one extra
GET to the assets binding); the release record is checked by the
library's rules (a re-cut `-r<N>` id is accepted).

| Piece | Where | Size |
|---|---|---|
| App shell (`client/dist` minus artifact dirs) and the site's two indexes (`/snapshots/index.json`, `/profiles/index.json`) | Workers static assets, `wasm/out/deploy` | ~127 MB, ~2,200 files, largest 22.9 MiB (cap 25 MiB) |
| Lean runtime chunks, Lean core pack (`/runtime/*`, `/profiles/*`) | R2 bucket `qed64-artifacts`, prefix `lean4-wasm64/<release id>/`: the lean4 fork's toolchain release, shared with the QED64 editor and the widgets showcase, uploaded once by the release owner | runtime 110 MB, core pack 120 MB (Lean 4.36) |
| Compressed copies of the two downloads ("Compressed copies" below) | the gzip runtime manifest in the deploy; its parts and the snapshots' graph parts in R2, prefix `lean4game/snapshots/` | runtime 10 MB (brotli; 17 MB more in gzip); `lag` 58 MB for its 270 MB |
| Game snapshots (`/snapshots/*.snapz`, digest-named) | R2 bucket `qed64-artifacts`, prefix `lean4game/` | ten slim game snapshots ~2.3 GB on the wire at Lean 4.36, `lag` trimmed and pruned ("Trimmed snapshots" below; each game is downloaded only when first played) |

Two owners, two prefixes (the release's hosting rules,
`wasm64-build/js/formats/HOSTING.md` in the lean4 fork). The release id and
the mapping come from `wasm/lean4-wasm64-release.json`, the release record
the bake pins: `infra/worker.js` imports it, maps `/runtime/*` and
`/profiles/*` onto the release's `runtime/` and `profiles/`
(`hosting.mount`), keeps `hosting.siteOwned` (`/profiles/index.json`,
`/snapshots/*`) off the release, and reads site-owned objects under
`lean4game/`. The browser only sees this origin; the release prefix is proxied,
never linked. A toolchain bump is therefore one file (the record) plus a
rebake, or the record alone for a tools re-cut of the same runtime and packs
(`<id>-r<N>`); the worker follows it on the next deploy. The bucket is shared with the
editor; the `lean4game/` prefix keeps the two sites' objects apart and lets the
existing bucket-scoped upload token serve both.

### Compressed copies

A first visit downloads the runtime and one game's snapshot. The site can hold a
smaller copy of each, made by `scripts/compress-artifacts.mjs` from the files under
`client/public`; `infra/site-objects.mjs` defines the names. The bytes a boot ends up
with are the same, checked by the same digests and sizes. Every copy is optional.

| | As published | The site's copy | Named by |
|---|---|---|---|
| Runtime (`lean.js`, `lean.wasm`) | 110 MB, plain 16 MiB parts, the release's | 10 MB, the same slices in brotli; and as gzip members, 17 MB | `client/public/runtime/runtime-manifest.gzip.json` (runtime/v2, tracked, in the deploy) |
| A game's snapshot | `<name>.<digest>.snapz`, gzip | under a quarter of that: the object graph itself, about 40 MB of the region per part, and its strings as one text (`wasm/region-codec`) | `graphParts` and `graphText` in its entry of the tracked `client/public/snapshots/index.json` |

- **The runtime.** The Worker answers `/runtime/runtime-manifest.json` with the
  deploy's gzip manifest when there is one, else with the release's. The parts are
  `/runtime/chunks/<file>.<digest>.gz.part-NNN`, stored at
  `lean4game/snapshots/runtime/` because `/runtime/*` belongs to the release. Each has
  a `.br.part-NNN` twin (next point), named by its `brotli` field: that is what the page
  reads (`client/src/wasm/runtime-brotli.ts`), and qed64's worker verifies the decoded
  slice. The gzip ones are for a page from before, and for a server that loses the header
  (`scripts/lean-worker-fetch.js`). The release's manifest file, its plain parts and
  `scripts/fetch-artifacts.mjs` are as before.
- **Brotli.** A page cannot decode it by script; the browser does, where the response says
  `Content-Encoding: br`. So the objects are stored compressed and the server has to say
  it for exactly `/runtime/chunks/*.br.part-NNN` and `/snapshots/*.g3-text.br.snapz`
  (`isBrotli` in `infra/site-objects.mjs`): `infra/worker.js` does, with
  `encodeBody: "manual"`, and so does `scripts/serve-dist.mjs`. Another host needs the
  same rule. Without it everything works from the gzip twins, at 9 MB more.
- **The snapshots.** A `.snapz` is a memory image: for `lag`, tens of millions of objects and the
  pointers between them. gzip sees bytes; `wasm/region-codec` walks the objects in the
  order the compactor wrote them, predicts what each points to, and leaves out the
  hashes Lean can compute (`wasm/region-codec/README.md`). The page reads
  `<name>.<digest>.g3-NNN.snapz` and `.g3-text.br.snapz` through `client/public/snapshot-parts.worker.js`,
  which wraps qed64's prefetch worker and decodes on up to eight threads, each part while
  it arrives. The region it stores is the same but for its base: the pointers are for the
  address the checker loads it at (next point). Every segment carries a checksum, and the
  script decodes what it made, moves it back and compares it with the `.snapz` byte for
  byte before it keeps it.
- **The address.** Lean uses a region as it is when it lies at the base in its header, and
  else rewrites every pointer in it first: 74 million for `lag` as baked, 0.7 s at every boot. In
  the browser a region goes to memory Lean's allocator hands out, the same address at
  every boot of one runtime. `LOADED_AT` in `scripts/compress-artifacts.mjs` has it by build
  id. For a new runtime: boot a game, set a breakpoint or a log in `lean.worker.js` where it
  allocates the region's buffer, and add the number; without one the script says so and the
  region keeps its base. Checked by the runtime's own line in the page's console,
  `[WASM PROFILE] region relocation walk: 0 ms`. A wrong or missing address costs those 0.7 s
  and nothing else. A region stored before 2027 keeps its old base until it is fetched again.
- **The `.snapz` stays.** It answers as before, and is what the page takes when a part is
  missing, a segment decodes to other bytes or there is no memory to decode in (from the
  start: its pointers are for another base), and what the checker streams
  without OPFS. A region the codec does not know (a new Lean's layout) gets no parts, and
  the script says so.
- **The first visit.** The page's first checker does not wait for the store: it copies the
  region from the memory it is decoded into, while it is decoded
  (`client/src/wasm/snapshot-parts.ts`, `scripts/lean-worker-fetch.js`), and the region is
  stored after that, for the next visit. The same worker loads the runtime, before the
  region. Both start with the page (`client/src/entry.ts`), behind the page's own files.
  A reload before the region is stored (some seconds after the goal shows) decodes it
  again, from the HTTP cache. For `lag` before it was pruned (below) the goal showed after
  13 s at 50 Mbit/s and 8 s at 100, on four server cores; it was 17 s and 11 s when the
  checker waited for the store, the runtime was gzip and both began with the boot.
- **What it costs.** For a region of 900 MB (`lag` before it was pruned) decoding takes about
  10 s of one 2.1 GHz server core, 2.5 s on four, and the memory of the region and an eighth
  more. On a first visit the browser's peak is then about 3.5 GB, for some seconds, and it
  frees the decoder's gigabyte some 15 s after that. A device that reports less than 8 GB (`navigator.deviceMemory`) stores the
  region first and then loads it, which peaks at 2.2 GB.
- **Why parts.** They decode side by side, and a cut costs only the parts under way, 2 to
  6 MB each: a reload finds the others in the HTTP cache.
- **Another format, or another address.** Raise `FORMAT` in `region-codec.c` and `GRAPH_FORMAT` in
  `infra/site-objects.mjs`, and the `g3` in the page's worker: parts are cached for a year
  under their names.
- **Why the names end in `.snapz`.** Every service worker of this site, installed
  ones too, leaves those requests to the network. Any other name it would cache a
  second time.

A visitor who already has the snapshot downloads nothing again: the OPFS key comes
from the `.snapz`'s digest. The runtime's parts have new names, so a returning visitor
fetches those 10 MB once.

### Trimmed snapshots

A region holds everything the imported modules carry, and a player pays for each
megabyte four times: it is downloaded, decoded, stored and read back into Lean at every
boot. For a game whose row in `wasm/catalog.json` has `"trim": true` (now `lag`),
`scripts/trim-snapshots.mjs` takes out what no level can use and puts the smaller
`.snapz` in the bake's place. `scripts/trim-region.mjs` has the rules and why each is
safe. In short:

| What goes | `lag` |
|---|---|
| The interpreter's code of Lean functions that `lean.wasm` has as machine code (the name stays, the body goes) | 227,090 bodies |
| The compiler's helpers in Lean's core that nothing left names | 272,401 |
| The compiler's intermediate code that is only there to inline | 8,008 lists |
| Source positions of declarations | 5,360 lists |

Every definition, theorem, instance, `simp` lemma, tactic, notation and docstring stays, so
`exact?` and the like find what they found. That is where it ends for a game without a file
in `wasm/trim`; for `lag` more goes (next section), and the snapshot served is the last
column's:

| `lag` | As baked | Trimmed | and pruned |
|---|---|---|---|
| Region (unpacked, in browser storage and in memory) | 1,229 MB | 899 MB | 450 MB |
| Declarations | 393,333 | 393,333 | 156,402 |
| `.snapz` | 357 MB | 270 MB | 124 MB |
| Graph parts and strings (what a first visit downloads) | 85 MB | 58 MB | 26 MB |
| First visit until the goal shows, 50 Mbit/s | | 13.2 s | 8.2 s |
| The same at 100 Mbit/s | | 8.0 s | 6.1 s |

(Medians of five visits each, in turns, 40 ms round trip, a four-core server's Chromium. The 85 MB
are from before the strings were a file of their own.)

- **What was compared**, trimmed only: the reference solutions of the game's 44 levels all
  proved with the same messages, the hover cards of five levels' goals read the same in the
  page, and of 125 tactic cases one message differed: with a `sorry` written inside `run_tac`
  code, "cannot evaluate code because …" names another declaration, for Lean no longer
  inlines there.
- **What it cannot do.** `set_option interpreter.prefer_native false`, which asks for the
  bodies that are gone, aborts the checker when the code after it runs; as baked it works. No
  game sets or teaches it, and the game's rules refuse `set_option`. A player who has
  switched the rules off gets the page's "The checker stopped after repeated crashes" card,
  and a reload brings the level back.
- **The index entry** has the trimmed file's `url`, `digest`, `bytes` and `transfer`, then
  `region`, the sha256 it must unpack to, and `baked`, the bake's own file. The bake's own
  stays in `wasm/out/baked` (untracked), and is not uploaded or deployed.
- **The same everywhere.** Bake, runtime and rules decide the region; the script stops when it
  gets another one than the entry names. gzip bytes could differ with another zlib than
  the one in Node 22 and 24: then the file has another name, and the index says so.
- **After a rebake or a new runtime** nothing is assumed: the entry starts as baked, the
  script trims it anew, and a region of a shape the rules do not know, or a runtime whose
  table of native functions is not found, fails there, and the game can be served as baked.
  Run the comparison (`node scripts/compare-snapshots.mjs <snapshot>`: tactic cases, right and
  wrong ones, on both snapshots), the one in the browser (`node scripts/e2e/compare-sites.mjs`,
  below) and, with its documents, the all-level sweep
  (`wasm/PORTING.md` §7) before it ships. After a change of the rules: the script with
  `--renew`, then the same.
- **Another game** needs only `"trim": true` in its row, the script, and that comparison. The
  others are served as baked: none was compared.

### Pruned snapshots

Mathlib is one library, and importing linear algebra brings topology, category theory,
number theory, and of Lean's own the time and date library, bit vectors, HTTP. A player of
the Linear Algebra Game meets none of it. For a game with a file in `wasm/trim` (now
`wasm/trim/lag.json`) `scripts/trim-snapshots.mjs` therefore goes on after the trimming:
`scripts/prune-region.mjs` keeps what a goal of the game can come to speak of, and what
that needs. It decides declaration by declaration and lemma by lemma, not by file, starting
from the game's levels, its source, the files that are its subject and the tactics, and
following what they name. The script's header has the rules; the file in `wasm/trim` says
what this game is about.

The measure is that **what has to do with the game answers as before, and the rest may
not**. What stays of `lag`, by where it comes from:

| | Declarations that stay |
|---|---|
| `Mathlib/LinearAlgebra` | all 11,451 |
| Mathlib | 48% |
| of it `Topology`, `RingTheory`, `CategoryTheory`, `Tactic` | 6%, 7%, 2%, 35% |
| `Init`, `Lean`, `Std` | 53%, 17%, 5% |
| GameServer, Aesop, the game | all |

Compiled code is a matter of its own. What the interpreter runs was a sixth of the region, and
most of it nothing in the game can run: a declaration that stays does not need its code when
only its statement is looked at. A function stays when an initializer, a table that Lean or
the editor looks names up in, a closure in Lean's state, code compiled in a proof, or another
function that stays can call it. And the code of tactics, commands and linters that players
have no use for goes with what Lean's state holds of them: `tools` in `wasm/trim/lag.json`
lists the modules, such as those for category theory, for deriving instances, for translating
lemmas, for widgets. Linters whose hints a player can see stay ("Try this: rwa [h]").

- **It cannot make a wrong proof pass.** What stays is Mathlib's own, unchanged; what Lean
  proves with it, it proves with everything. The other way is possible: a name that is
  unknown, a tactic that does not find its lemma.
- **What was compared**, with the snapshot as baked: `node scripts/compare-snapshots.mjs lag
  --levels <levels.json>`. Of 4,443 inputs (the reference proofs of the 44 levels,
  183 cases, right and wrong ones, 150 proofs with steps that do nothing or that Lean has a
  hint about, and 50 tactics each on every level's goal and half way through its proof) none
  passes as baked and fails now. The messages are the same but for 31: when `grind` fails, 28
  of its reports lack a lemma about intervals in the list of what it tried, and an error in
  Mathlib's own index that `rw?` shows as baked is gone. The 35 cases aside (`run_tac` code,
  `trace`, `native_decide`, `continuity`, `fun_prop`, `plausible`) are not held to that, and
  most differ.
- **And in the browser**, with the site that serves it only trimmed:
  `node scripts/e2e/compare-sites.mjs`. That one asks Lean what the page and an editor ask,
  types the levels' proofs into the page and opens a new browser on each. The same but for
  hover cards, which lose the note on how names spell a notation, and completions, which
  offer what is there. It exists because the first pruned version passed the comparison
  above and yet answered every request for code actions (the editor's light bulb) with
  "internal exception #3": two tables of the same contents are one array, and what only the
  second one needed went with the first.
- **It brings a proof nearer to the end of the stack**: V8's first version of a function takes
  more stack than the optimized one, and with less to search, `exact?` ends sooner, so that what
  comes after it runs before that is ready. `exact?`, then `simp?`, then `rw [h]` as a new
  browser's first text stopped with "stack is exhausted". It passes since Lean has more:
  "Lean's stack in a browser", below.
- **What is known to differ.** Of 594 names sampled from the subject's files and those next to it,
  17 are gone, such as `Set.preimage_rangeSplitting`, `List.alternatingProd_cons` and
  `IsUnital.toCommSemiring`: Lean says "Unknown constant". `run_tac` code that uses other parts of
  Lean, `native_decide`, `continuity`, `fun_prop` and `plausible` can fail where they worked,
  and so does `trace "…"`; the game teaches none of them. `exact?`, `apply?` and `rw?` look through what is there.
- **A player who needs a name that is gone** is the sign to add it, or its module, to the
  rules file: `names`, or `subject`; for a tactic that no longer runs, take its module out of
  `tools`. Then `--renew`, both comparisons and `scripts/compress-artifacts.mjs`.
- **After a change of the game's source**: `node scripts/trim-snapshots.mjs --only lag --renew
  --names <the game's Lean source>` writes `names` anew: the declarations that its proofs,
  statements and hints name, which the region itself does not hold. When a rebake has fewer
  than nine in ten of the listed ones, the script stops and says so.
- **Another game** needs a file of its own; `wasm/trim/lag.json` is the example. Without one it
  is only trimmed.

A visitor who has a game's earlier region downloads the new one once, and the old one is
removed from browser storage at that boot.

### Lean's stack in a browser

WebAssembly runs on the engine's own stack, of which Chrome gives a Worker 500 KiB. Lean asks
before it recurses and stops with "the WebAssembly runtime's stack is exhausted" when fewer than
128 KiB are left. `scripts/lean-worker-stack.js`, staged in `lean.worker.js`, starts each
thread of Lean through `WebAssembly.promising` (JavaScript Promise Integration; Chrome and Edge
from 137 on), which gives it a second stack of 945 KiB, and answers Lean's question for that
one. The runtime, its build id and the snapshots are the same files. A browser without it
works as before.

- **What it gives**: about 750 KiB for a proof in place of 370. It is not without end: `decide` over
  40 by 40 cases still stops with that error, and some 80 calls in one another, which Lean goes
  through without asking, still pause the checker.
- **The second stack cannot be measured**, only estimated: from the number of open calls, at 272 bytes
  each, and between two counts from what Lean's other stack has grown. These are measurements
  of one build of Lean in one V8. If they are too low, a proof that is too deep pauses the checker
  where it would have been an error; too high, and the error comes early.
- **After a new runtime (every Lean import), or a change of that file**: `node scripts/e2e/stack.mjs
  --origin <the site, from scripts/serve-dist.mjs>`, about a minute. It measures them again on the
  first stack, and tries proofs that need the second, that are too deep for it, and that
  overflow it. `scripts/lean-worker-stack.test.mjs` fails when the runtime's glue starts a thread in
  another way than that file does.
- **What it costs**: nothing where Lean stays shallow. A proof that is near the limit throughout, such
  as `ring` on `(a + b + c + d) ^ 10`, took 8.2 s in place of 6.7.

### The levels in one file, and the goal before Lean

`npm run build:client` runs `scripts/bundle-levels.mjs`: each game's `game.json` and level files
in one, `data/<id>/bundle.json`, which the page asks for with its own script (`client/src/wasm/gamedata-cache.ts`).
For `lag` that is 1 request of 38 KB in place of 44 of 260 KB. Over HTTP/1.1 those held the
browser's six connections for up to a second while the runtime and the snapshot waited. The files
themselves stay: the offline cache holds them, and a page without a bundle (the dev server) reads them.

A level in the bundle also has its `firstState` where one is recorded: what Lean says of the
level before the first step, goals and hints, as text. The typewriter shows it until Lean has
answered (`firstStateAtom`), and takes a first step: entered before Lean is there, it stays in
the input and runs when Lean is. Not for a level with a saved proof, nor in editor mode. Lean itself
reads the level's file as before, without it.

- **What it gives** (`lag`, a first visit, HTTP/2 at 40 ms, four server cores): the goal
  shows after 0.8 s at 100 Mbit/s, 0.9 at 50 and 1.6 at 20, where it was 4.6, 7.7 and 17.3; the input takes a
  step after 1.1, 1.6 and 3.6 s. When Lean checks it is as before; over HTTP/1.1 it is
  0.4 to 1.1 s sooner.
- **Recording**: `client/public/data/<id>/first-states.json`, so far for `lag` alone. After a change of its
  levels, and after every Lean import: build, serve it (`scripts/serve-dist.mjs`) and run
  `node scripts/e2e/record-first-states.mjs <site> lag`, half a minute. With `--check` it compares
  the file with what Lean says, and exits 1 when a level differs. A record of another level file or Lean
  release is left out of the bundle, with a warning, and that level waits for Lean as it did;
  `scripts/bundle-levels.test.mjs` fails until it is recorded again.

### What a clone fetches

A clone reads this origin too: `scripts/fetch-artifacts.mjs` GETs the runtime
chunks and `.snapz` a checkout's tracked manifest and index name, for local play
(`wasm/KERNEL.md`, "Rebuilding from a clone"). No other copy of the snapshots is
published. When the origin has no trimmed file yet, the script fetches the bake's own
to `wasm/out/baked` and names the command that trims it. It works for a checkout of what is live: once a deploy moves the Worker
to another release, an older checkout's chunk names answer 404, and the script tells
that person to `git pull`.

## Deploy, in order

One `wrangler deploy` carries everything a boot reads that is not
digest-named: the shell (`client/dist`), the Worker with the release record it
bundles (`wasm/lean4-wasm64-release.json`), and the site's two indexes,
`/snapshots/index.json` and `/profiles/index.json`. Workers static assets are
versioned with the Worker, so a deploy switches the three together (QED64's
architecture review D2; its `docs/DEPLOY.md` "Atomic deploys" is the model).
This replaced the two-step upload of 2026-10-08 (`wasm/UX-PARITY.md`, "Atomic
deploys"). An upload changes nothing a deployed shell reads: a new `.snapz` is
inert in R2 until the deploy of the index that names it.

0. **The toolchain release in R2** (once per release, by its owner): the
   staged release directory under `lean4-wasm64/<release id>/`, with the
   three `rclone copy` commands the lean4 fork's
   `wasm64-build/stage-release.sh` prints (HOSTING.md, "Where a release
   lives"; immutable, digest-named objects first, `release.json` last).
   Step 1 refuses to run until it is there. The release must also be
   **published on GitHub** before the branch that pins it reaches
   `wasm64-port`: the root devDependency `lean4-wasm64` is the release's
   GitHub tgz, and `.github/workflows/deploy.yml` runs `npm ci` on every
   push there (`wasm/KERNEL.md`, "The pin"). The Lean 4.36 pin
   `lean-v4.36.0-e4ef493` was published on 2026-11-22, and QED64's live
   editor serves it from the shared prefix; step 1 still checks R2's
   `release.json` byte for byte.
   Then, after a new release or a rebake, `node scripts/trim-snapshots.mjs` ("Trimmed
   snapshots" above) and `node scripts/compress-artifacts.mjs` (the
   bundle lane runs both): the second writes the compressed copies, the gzip manifest and
   `graphParts`; commit the two tracked files with the index. A minute or two each for the
   largest snapshot on four cores, in about 4 GB of memory; parts that still prove right
   are kept.
1. `scripts/upload-artifacts.sh` — **before the push**. Preflights
   `client/public` (`scripts/preflight-artifacts.mjs`: every chunk, profile
   part and snapshot present and paired to the manifest's build id), checks
   that the served runtime is the release record's and that R2's
   `lean4-wasm64/<release id>/release.json` is byte-identical to
   `wasm/lean4-wasm64-release.json` (else it prints the release upload and
   stops), then `rclone copy` (never sync) of the gzip and brotli runtime parts into
   `lean4game/snapshots/runtime/` and of every `.snapz`, the graph parts among them,
   into `lean4game/snapshots/`, and nothing else: no index. Needs the
   `qed64-r2` rclone remote (R2 API token scoped to the bucket, see the
   QED64 doc). Later runs transfer only changed snapshots.
2. `scripts/deploy-app.sh`, which is what a push to `wasm64-port` runs in CI —
   stages the worker scripts the qed64 package's
   `embedding/closure.json` names into `client/public/workers/` (gitignored, generated;
   `scripts/stage-workers.sh` — a clean checkout has none and a shell
   deployed without them hangs at "starting Lean"), builds the client, copies
   `client/dist` into `wasm/out/deploy` without `runtime/ profiles/ snapshots/`
   but for exactly `snapshots/index.json` and `profiles/index.json`, refuses
   (exit 3) a tree that lacks one of the two or holds other bytes than the
   tracked `client/public` file (a stale `SKIP_BUILD=1` tree) and files over 25
   MiB, runs the guard (`scripts/deploy-guard.mjs`, below) and runs `wrangler
   deploy` (wrangler 4.125.0 is a root dev dependency; `npx wrangler login`
   once). Live at `https://lean4game.<account>.workers.dev`.

Release first, then the `.snapz`, then the one deploy: a shell only ever
references objects that already exist, and the indexes never change ahead of
the shell that pairs with them. `infra/worker.js` answers a GET or HEAD of
exactly those two index paths from `ASSETS` (one `extraRoutes` entry); any
other method, an overlay's own `/snapshots/<dir>/index.json` and R2's frozen
files stay on the artifact route. The boot reads the fixed names:
`/runtime/runtime-manifest.json`, which the Worker answers from the deploy's gzip
manifest or, without one, from the release it bundles, and `/snapshots/index.json`. No pinned manifest and no per-build copy:
the build defines no `__QED64_BUILD_ID__`, the option-less `qed64` loaders then
read only those names (QED64 EMBEDDING §6.1), and `client/src/wasm/boot-params.test.ts`
pins it. The service worker precaches the two indexes and the runtime manifest
at install, so the offline path finds them (`scripts/build-sw.mjs`).

A tab left open across a runtime deploy mostly plays on, and where it cannot, a
reload is the cure. Seen in a browser on the real Worker under local workerd with
a simulated second runtime (2026-11-02). Both sides had the same bundle and worker
scripts, so a lazy chunk gone from the new deploy and QED64's worker revision check
(the stale-page card) did not come into it; those are still read from the code.

- A tab already playing goes on. A restart after a stack pause reads the outgoing
  chunks from the service worker or the browser's HTTP cache, and the new Worker is
  not asked.
- A tab that resolved its manifest and index (memoised per page; the landing page
  does it) boots the outgoing runtime and plays, if this browser holds its chunks.
  If nothing does (a first visit still on the landing page), the new Worker's release
  answers 404: three tries in about 3 s, nothing on the world map, then on a level
  "Lean could not start in your browser: lean.js chunk 0: HTTP 404" with Reload,
  which boots the new runtime.
- A tab that resolved neither reads the new manifest and the new index, which pair,
  and boots the new runtime on its old page code.

A tab of a shell from before this scheme, across a later runtime deploy: from the
code, not seen, it reads R2's frozen per-runtime copy and refuses "not published for
this build" with its Reload button.

Shell-only changes (this repo's client code) need step 2 alone. A snapshot
rebake or a new game for the SAME runtime takes steps 1 and 2, and is visible
at the deploy. A runtime rebuild needs all of 0-2, and so does **any other change
to the release record**, even one with the same runtime and no rebake (a tools
re-cut, `<id>-r<N>`). The Worker maps `/runtime/*` and `/profiles/*` by the
record's id, so a push before that release is in R2 answers 404 to every runtime
manifest fetch and takes down every boot. With no new `.snapz` the guard passes
it: step 1 is the only check that R2 holds the release, and nothing on the push
path repeats it. The user decided on 2026-11-03 to keep this documented rule for
R19a's release half, rather than add a check of the release to the push path.

`.github/workflows/deploy.yml` runs step 2 on every push to `wasm64-port`
when the fork has the `CLOUDFLARE_API_TOKEN` (Workers Scripts: Edit only)
and `CLOUDFLARE_ACCOUNT_ID` secrets; without them it logs a skip. A fork with
its own Worker also sets the repository variable `LEAN4GAME_DEPLOY_ORIGIN` to
its origin, or the guard asks this site's. The workflow has no R2 credentials,
so it can neither run step 1 nor check the release in R2: finish step 1 BEFORE the push. A push that names a `.snapz` before step 1 has
sent it deploys nothing (the guard refuses; after the upload, 'Re-run failed
jobs' on the refused run, or a new push).

**The guard** (`scripts/deploy-guard.mjs`, QED64's review R19a; also under
`--dry-run`, and in CI, which deploys through `deploy-app.sh`). First, with no
network, the pairing: `wasm/lean4-wasm64-release.json`'s `runtime.buildId`,
`client/public/runtime/runtime-manifest.json`'s `buildId`,
`client/public/profiles/index.json`'s `runtime.buildId` and every entry's
`runtime` in `client/public/snapshots/index.json` must be one id, and that index
must name a snapshot; otherwise exit 1 and nothing deploys. These files ride in
one deploy, so a mispaired commit (a partial revert, a record bump pushed without
its rebake) would make every boot refuse every game. Keep them in one commit.
`scripts/deploy-guard.test.mjs` runs the same check on the tracked files, so the
test job catches it first.

Then, before the deploy, one HEAD on the live origin for every `.snapz` and graph part
that the tracked index names and every part of the gzip runtime manifest. A 404, a size other than the index's, or a 5xx or network
error after three tries (2 s, then 4 s) refuses, exit 1, and nothing deploys:
upload, then re-run the deploy ('Re-run failed jobs' in CI: the refused run's
commit is still the head). `LEAN4GAME_DEPLOY_ORIGIN=<url>` or `--origin <url>`
asks another origin, and `none` skips this live check, never the pairing (a first
deploy to a new origin). It checks only site-owned files, which every Worker of this site serves from
the same key under `lean4game/`. Release-mapped files (`/runtime/*`,
`/profiles/<not index.json>`) are never checked through the live origin: the
live Worker maps them into its own release, so a new release's chunks would 404
and its fixed-name manifests would give a false pass. That check is step 1's
(R2's `release.json` against the record). A release adopted with a rebake has new
`.snapz` names, so the guard also refuses it when pushed before its upload; with
no rebake (see above) the guard passes it, in R2 or not.
Tests: `scripts/deploy-guard.test.mjs`, `scripts/deploy-app.test.mjs`.

The workflow's test job runs first and needs no secrets: `npm ci` and
`scripts/test-all.sh`, every `*.test.ts` and `*.test.mjs` under `client/src`,
`infra` and `scripts` (found there, so a new file needs no list). The deploy
job `needs:` it, so a failing test deploys nothing. Deploys go one at a time,
in push order: the runs of `wasm64-port` share one concurrency group
(`lean4game-deploy-<ref>`, `cancel-in-progress: false`), so a run waits for the
deploy before it, a newer push replaces a run still waiting, and a running deploy
is never cancelled midway. A run on another branch sits in its own group and
deploys nothing. GitHub offers 'Run workflow' only for a workflow on the default
branch, and `main` has `test.yml` but not `deploy.yml`, so re-run a refused deploy
with 'Re-run failed jobs' or a new push. Should the file reach `main`, a manual
run still deploys only on `wasm64-port`. Just before
`scripts/deploy-app.sh` a one-line `git ls-remote` check refuses unless the
run's commit is still that branch's head. So a 'Re-run jobs' of an older run
never deploys over a newer commit, and it is no way to roll back ("Rollback"
below). It does join the group and can replace the head's waiting run: if the
head's run shows cancelled, re-run it. With the indexes inside the
deploy, an older commit deployed over a newer one would serve the older index,
which is why this matters.

### R2's frozen indexes and the per-runtime copies

From the two-step upload (2026-10-08 to 2026-11), R2 still holds, under
`lean4game/`:

| Key | What it was |
|---|---|
| `snapshots/index.json`, `profiles/index.json` | the mutable pointers |
| `snapshots/index.<buildId>.json`, `snapshots/profiles-index.<buildId>.json` | the per-runtime copies (QED64 HARDENING #64) |

- Only a Worker version from before the change reads the two pointers, and only
  a shell from before it reads the copies. Nothing writes them any more
  (`scripts/upload-artifacts.sh` sends `.snapz` alone and takes no arguments), and
  they stay **frozen** while such a version is a rollback target. Never run an
  `upload-artifacts.sh` from before the change: it would rewrite them.
- Locally nothing writes the copies either: `scripts/stage-snapshots.py` and
  the bundle lane stopped, and the next staging removes leftovers. QED64's bake
  still writes `index.<buildId>.json` beside its index in the staging dir; it
  is never staged or uploaded. `.gitignore` keeps the names for such leftovers.
  `runtime/runtime-manifest.<buildId>.json` is the release's own file: it stays
  in the release, and a `?runtime=<id>` override reads it, but this site neither
  copies it nor reads it otherwise.
- Caching: `qed64/edge`'s rule keeps revalidating the frozen copies despite the
  hex in their names, and QED64 keeps `resolveRuntimeManifest`'s
  `pinnedBuildId`, `loadSnapshotIndex`'s `pairedBuildId` and that rule until this
  site and the showcase have retired their copies.

### R2 clean-up

Nothing in this repo deletes from R2; a delete is the user's, by exact keys only
(`rclone delete --files-from-raw <list> --dry-run` first), and only of keys no
rollback-target version names. A version from this change on names its `.snapz`
in `git show <commit>:client/public/snapshots/index.json`; a version from before
names them through R2's frozen `snapshots/index.json`.

The Worker version that was live when this change was first pushed stays a
rollback target until the next runtime adoption after it is live and stable
(QED64's default, chosen 2026-11-01). Then the four kinds of key in the table
above can go, which leaves only digest-named `.snapz` under `lean4game/`.
Superseded `.snapz` (their graph parts too, and `snapshots/runtime/` parts no tracked
gzip manifest names) are garbage-collected the same way, deliberately, once no
rollback needs them.

### The first deploy of this scheme

The live Worker is the pre-change one (`wasm64-port` `1771ed3`, or whatever is
live by then).

1. Before pushing, both commands must print nothing:

   ```bash
   curl -s https://lean4game.fawadworkaddress.workers.dev/snapshots/index.json | cmp - client/public/snapshots/index.json
   curl -s https://lean4game.fawadworkaddress.workers.dev/profiles/index.json | cmp - client/public/profiles/index.json
   ```

   If one differs, R2 serves an uncommitted pairing: resolve it before pushing.
   (Checked by HEAD on 2026-11-02: both ETags are the tracked files' MD5.) Note
   the live commit and its Worker version (`npx wrangler deployments list`, or the
   "Current Version ID" line in that commit's deploy run): it is the pre-change
   rollback target. `wrangler rollback` takes a version id. With none it picks the
   deployment before the current one, which stops being this one at the next deploy.
2. No upload is needed (the same pairing).
3. Push the guard, `deploy.yml`'s fixes and this change in one push. The guard
   checks the ten `.snapz` through the old Worker; the key is the same under both
   Workers (run on 2026-11-02: 10 of 10 live, sizes equal).
4. Run the live checks below.
5. From then on, upload only with an `upload-artifacts.sh` from this change on.

Seen in a local simulation (2026-11-02): 1771ed3's own Worker and shell over a local
R2 holding its pointers, copies and pinned manifest, then this Worker and deploy tree
over the same R2, with no upload at any switch. Tabs of the old shell left open keep
playing, boot another game, and one that had read nothing boots. A reload gets the
new shell, which asks for no copy, and plays, offline too. The old Worker back, as
`wrangler rollback` would restore it, serves R2's frozen index and the old shell and
plays; forward again plays.

**Live checks** (`…` is `https://lean4game.fawadworkaddress.workers.dev`,
`<snapz>` the file name in an entry's `url` in `client/public/snapshots/index.json`,
such as `testgame.8c34115c6d4b983f.snapz`):

- `curl -sI …/snapshots/index.json`, `curl -sI …/profiles/index.json`: 200,
  `public, max-age=0, must-revalidate`, `application/json`, COOP, COEP, CORP
  and the CSP. `curl -s` of each, `cmp` with the tracked file: no output.
- `curl -sI "…/snapshots/index.json?probe=1"`: 200 (the page's network probe).
- `curl -s -o /dev/null -w '%{http_code}\n' -X POST …/snapshots/index.json`: 405.
- `curl -sI …/snapshots/<snapz>`: 200, immutable, `content-length` the entry's
  `transfer`; `curl -s -o /dev/null -w '%{http_code}\n' -r 0-9 …/snapshots/<snapz>`: 206.
- `curl -sI …/snapshots/x.0123456789abcdef.snapz`: 404, `no-store`.
- `curl -sI …/runtime/chunks/x.part-000`: 404, `no-store`.
- Open a level on a fresh profile, then reload it offline ("The service worker").

## A test site on Vercel

For trying a branch on real networks and other browsers without a Cloudflare
account: `vercel.json` and `scripts/build-vercel.sh` make a plain static site that
holds the Linear Algebra Game alone. No Worker, no R2, no secrets. Every other game's
tile is there and its snapshot is not, so it does not start.

The build fetches the runtime and `lag` from the live site (0.47 GB, verified), trims
and prunes the snapshot, makes the compressed copies and proves them, builds the client, and puts the
compressed runtime's manifest at the URL a boot reads. What `infra/worker.js` answers is
written out in `vercel.json`, the `Content-Encoding: br` of the brotli files too;
`infra/vercel.test.mjs` compares the two. The parts go out as `application/gzip` because
Vercel compresses `application/octet-stream`, and a gzip or graph part has to arrive as it
is stored. It has to be a build from git: the CLI uploads at most 100 MB on the free plan,
and the site is 0.31 GB.

The free plan's 100 GB a month is about 2,300 first visits. This is not the live site:
how Cloudflare caches and sends the same files is not measured here.

## Adding a game

The catalog (`wasm/catalog.json`) is the only place a game is named; the
port itself — survey, source pin and patch, options, probe, languages — is
`wasm/PORTING.md`. The publish order for a finished port:

1. **Catalog row**, `node scripts/games-manifest.mjs --check` exits 0.
2. **Build lanes** (Docker, `wasm/build-from-source.sh`; flags per its
   header): once per toolchain release `--lanes preflight,release,trees`
   (fetch and verify the pinned release, unpack its packs, compile
   lean-i18n and GameServer), then `--lanes games,bake --games <snapshot>
   --verify-snapshots`: compiles the game with the release's native
   compiler, overlays its slim tree, bakes `<snapshot>.<digest>.snapz` into
   `wasm/out/staging/<runtime build id>/snapshots` and probes it (every
   catalog probe of the row — the document the browser sends,
   `games-manifest.mjs --probe` — through the wasm runtime on the snapshot
   and natively on the same tree, each closing with no message, plus a
   negative control that must fail on both); record the
   printed raw size in the row's `expectedRaw`. Run each bake under the
   host's browser lock (`with-browser-lock.sh lean4game …`), one game per
   hold.
3. **Stage**: `--lanes bundle`, i.e. `scripts/stage-snapshots.py
   wasm/out/staging/<build id>/snapshots <snapshot>` (copies the `.snapz` and
   upserts `client/public/snapshots/index.json`), `scripts/trim-snapshots.mjs` (for a
   row with `"trim"`), `scripts/compress-artifacts.mjs` (its graph parts), `scripts/stage-game-assets.sh`
   (`client/public/{data,i18n}/<id>` and `api/games` for every catalog
   row) and the client build. Smoke it locally with
   `node /Users/fawadhaider/code/wasm64-lean-fable/qed64/work/games-smoke.mjs http://localhost:3006`
   (the script lives in the QED64 checkout's `work/`, not in this repo)
   over `scripts/serve-dist.mjs`. Its goals can then be recorded, to show before Lean is there
   ("The levels in one file, and the goal before Lean"). Commit locally, do not push.
4. **Upload, before the deploy**: `scripts/upload-artifacts.sh` — the new
   `.snapz`; nothing a visitor reads changes.
5. **Deploy**: `scripts/deploy-app.sh` (or the push) — refuses a tree that lacks
   `api/games` or any listed game's `game.json`
   (`games-manifest.mjs --required-files`), and, through the guard, an index
   naming a `.snapz` that is not live yet. The game list, its level data and the
   index that names its snapshot switch together.
6. **Verify** with the smoke against the live URL (below).

## Rollback

**Revert and push.** One deploy restores an earlier commit's shell, release
record and indexes together. Nothing is uploaded: R2 is copy-only (`rclone copy`,
never `sync`), so every previously published digest-named object is still
there, the guard finds the old `.snapz` live, and the release's owner keeps its
immutable prefix.

- **In an emergency**, `npx wrangler rollback [<version-id>]` restores a Worker
  version's own assets, record and indexes in seconds (no id: the deployment before
  the current one). Follow it with a revert and push, so
  `wasm64-port` is what is live and the next push does not undo the rollback.
- **If the live Worker is what broke** (`/snapshots/*` answers 404 or 5xx), the
  guard asks that same Worker and refuses the revert, and a 404 says "upload it
  first", which is not the fault here. Run `npx wrangler rollback` first (the
  guard then passes), or deploy the revert from a checkout with
  `LEAN4GAME_DEPLOY_ORIGIN=none scripts/deploy-app.sh` (the pairing check still
  runs).
- **A version from before this scheme** (see "The first deploy of this scheme")
  serves R2's frozen indexes, which still name its pairing.
- **Revert this scheme's commits together** (the deploy change and the clean-ups
  after it). Reverting the Worker change alone, after a later pairing was
  deployed, would put the old route in front of R2's indexes frozen at the
  old pairing.
- **Roll forward** the same way: from the fixed commit, the upload if a
  `.snapz` changed, then the push.

## Verify a deploy

- `curl -sI https://lean4game.<account>.workers.dev/ | grep -i cross-origin`
  → COOP `same-origin`, COEP `require-corp`.
- `curl -sI …/runtime/runtime-manifest.json` → 200 (the deploy's gzip
  manifest, `runtime/v2`; the release's when the deploy has none) with `cache-control: public, max-age=0, must-revalidate`;
  a chunk URL from the manifest → `immutable`; `curl -s
  …/runtime/runtime-manifest.json | grep buildId` → the record's
  `runtime.buildId`. A missing object is `404` with `no-store` (errors are
  never cached, so a URL requested before its upload landed recovers).
- `curl -s …/snapshots/index.json | cmp - client/public/snapshots/index.json`
  from the deployed commit → no output (the deploy's index, not R2's), and
  `curl -sI` of it → `must-revalidate`.
- `curl -s -o /dev/null -D - …/snapshots/<name>.<digest>.g3-000.snapz` → 200,
  `content-length` the first number of the entry's `graphParts`, no `content-encoding`;
  a gzip runtime part neither. With `-H 'Accept-Encoding: br'`, `….g3-text.br.snapz` and
  a `.br.part-NNN` → `content-encoding: br`.
- Open `/#/g/hhu-adam/NNG4/world/Tutorial/level/1`: first visit downloads
  the runtime plus the game's snapshot (the loading pane shows the phases),
  later visits boot in ~10–20 s. The headless check for every listed game
  is `node /Users/fawadhaider/code/wasm64-lean-fable/qed64/work/games-smoke.mjs https://lean4game.<account>.workers.dev`
  (each catalog row's probe level and proof; a fresh profile is the cold
  first visit, a reused profile dir the return visit; exit 1 on any FAIL).

## The service worker

`client/dist/sw.js` (generated by `scripts/build-sw.mjs` after `vite build`;
the deploy script refuses a tree without it) precaches the app shell, the
runtime manifest and the two indexes, and caches the runtime chunks on first
use, so a reload with the network off still boots (the snapshots and library
pack live in OPFS). The indexes count in its version, so a deploy that changes
one reaches returning visitors.
It must be served `must-revalidate`, which `infra/worker.js` does for
every non-digest path, so a new build's worker (new version hash) replaces
the old one on the next online load; the old shell cache is deleted on
activation.
The `warm` message contract (`{type: "warm", urls}` on a MessageChannel,
reply `{cached, pruned, total}`) is unchanged; since 2026-09-11 the landing
page's "Prepare offline" sends it too (`client/src/wasm/game-cache.ts`),
so a prepared game's runtime is cached before any boot.

## Caching and compression

Digest-named files (`*.part-NNN`, `*.snapz`, 16+ hex in the name) and
vite's hashed `/assets/*` are `immutable`; `runtime-manifest*.json`,
every `index.json` and R2's frozen per-runtime copies (`index.<buildId>.json`,
`profiles-index.<buildId>.json`, despite the hex in their names) revalidate.
The chunks are `application/octet-stream`,
so the edge never recompresses them and the client's SHA-256 verification
sees the bytes as uploaded (the local `scripts/serve-dist.mjs` exists for
the same reason: vite's preview gzip broke the digests). The site's gzip runtime
parts are sent as `application/octet-stream` whatever type their upload gave them; no
response has a `Content-Encoding` of the Worker's own.

## Range requests

`infra/worker.js` honours single-range GETs on the R2-served paths
(`/runtime/`, `/profiles/`, `/snapshots/`; `qed64/edge`'s `ranges`
default, the same rules as this site's pre-library worker): every artifact response carries
`Accept-Ranges: bytes`; a `Range: bytes=…` request (`a-b`, `a-`, `-n`) is
handed to R2 as `get(key, { range: request.headers })` and answered `206`
with `Content-Range` and the partial `Content-Length`; `If-Range` is
compared with the object's etag and a mismatch (or a date / weak validator)
gets the full `200`; a range past the end gets `416` with
`Content-Range: bytes */<size>` (`no-store`); multi-range and malformed
headers are ignored (full `200`), and HEAD is answered as before. What this
enables today is the browser's own resume: a snapshot download cut by a
reload, a closed tab or an outage leaves a truncated entry in Chrome's HTTP
cache (`.snapz` requests bypass the service worker), and the next fetch
sends `Range` + `If-Range` for the missing tail only — before this the
origin answered `200` and the whole 150–280 MB crossed the network again.
A snapshot read from its graph parts does not need it: a cut costs the parts under way
("Compressed copies").
For a `.snapz` the client does **not** resume yet: `snapshot-prefetch.worker.js` still
discards its `.raw.partial` and re-inflates from byte 0 (the partial is the
inflated stream, so a byte-range resume of it would need saved inflater
state); only the compressed bytes already fetched now come from disk. It
ships with the shell (`scripts/deploy-app.sh`), nothing is re-uploaded to
R2. Tests: `node --test infra/worker.test.mjs`; after a deploy,
`curl -s -o /dev/null -D - -H 'Range: bytes=1000000-1000099' <a .snapz URL>`
→ `206`, `content-range: bytes 1000000-1000099/<size>`, `content-length: 100`.
