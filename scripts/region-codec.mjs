/* Runs wasm/region-codec (region-codec.c says what it does) in Node: a compacted
 * region to its graph parts and back, on every core. The browser's side is
 * client/public/snapshot-parts.worker.js. */
import { readFileSync } from "node:fs";
import { availableParallelism } from "node:os";
import { fileURLToPath } from "node:url";
import { Worker, isMainThread, parentPort, workerData } from "node:worker_threads";

const WASM = fileURLToPath(new URL("../client/public/region-codec.wasm", import.meta.url));
const PAGE = 65536, HEAD_ROOM = 96 << 20;
const align = (n) => Math.ceil(n / 16) * 16;

/** The codec does not take this region: the site keeps serving its .snapz. */
export class RegionRefused extends Error {}
const REASONS = { 1: "it is not a compacted region", 2: "it holds an object the codec does not know", 3: "it holds a pointer the codec does not know", 4: "its objects are not in the order the compactor writes", 5: "it is too large or too deep" };

/** An instance on a memory, its stack where the caller says. */
function instantiate(module, memory, stackTop) {
  const { exports } = new WebAssembly.Instance(module, { env: { memory } });
  if (stackTop) exports.__stack_pointer.value = stackTop;
  return exports;
}

/** Memory handed out from the front; it grows as needed and nothing is given back. */
class Space {
  constructor(module) {
    this.memory = new WebAssembly.Memory({ initial: 16, maximum: PAGE, shared: true });
    this.exports = instantiate(module, this.memory);
    this.top = align(this.exports.__heap_base.value);
  }
  take(bytes) {
    const at = this.top;
    this.top = align(at + bytes);
    const missing = Math.ceil((this.top - this.memory.buffer.byteLength) / PAGE);
    if (missing > 0) this.memory.grow(missing); // throws past 4 GiB
    return at;
  }
  bytes(at, length) { return new Uint8Array(this.memory.buffer, at, length); }
}

/** `run(exports, slot, i)` for every i below `count`, on `threads` threads. */
async function parallel(module, space, count, threads, job, onDone) {
  const next = new Int32Array(new SharedArrayBuffer(4));
  await Promise.all(Array.from({ length: Math.min(threads, count) }, (_, t) => new Promise((resolve, reject) => {
    const worker = new Worker(fileURLToPath(import.meta.url), { workerData: { module, memory: space.memory, next, count, job: { ...job, work: job.work[t], stack: job.stacks[t] } } });
    worker.on("message", onDone);
    worker.on("error", reject);
    worker.on("exit", resolve);
  })));
}

const module_ = () => new WebAssembly.Module(readFileSync(WASM));
const threadCount = (n) => n ?? Math.min(8, availableParallelism());

/** A region's graph copy: `parts`, the head part and then one part per about `slice` bytes,
 * and `text`, the bytes of all its strings. Throws RegionRefused for a region the codec does not take. `fill(view)` writes the region's
 * `bytes` bytes. With a `base` (a BigInt) the parts hold the region moved to that address,
 * where Lean uses it as it is. */
export async function encodeRegion(bytes, fill, { slice, threads, base } = {}) {
  const module = module_(), space = new Space(module), x = space.exports, n = threadCount(threads);
  const head = space.take(HEAD_ROOM), region = space.take(bytes);
  await fill(space.bytes(region, bytes));
  const refused = (base === undefined ? 0 : x.move_to(region, bytes, base)) || x.prepare(head, HEAD_ROOM, region, bytes, slice);
  if (refused) throw new RegionRefused(REASONS[refused] ?? `reason ${refused}`);
  const count = x.segments(head), rooms = Array.from({ length: count }, (_, i) => x.encode_bytes(head, i)), room = Math.max(...rooms);
  const parts = new Array(count + 1);
  const headAt = space.take(4 << 20);
  parts[0] = Buffer.from(space.bytes(headAt, x.write_head(head, region, headAt)));
  const letters = Array.from({ length: count }, (_, i) => x.text_bytes(head, i)).reduce((a, b) => a + b, 0), textAt = space.take(letters);
  const text = Buffer.from(space.bytes(textAt, x.write_text(head, region, textAt)));
  const slots = Array.from({ length: Math.min(n, count) }, () => ({ work: space.take(x.work_bytes(head) + room), stack: space.take(PAGE) + PAGE, out: space.take(slice * 2 + (32 << 20)) }));
  await parallel(module, space, count, n, { kind: "encode", head, region, room: slice * 2 + (32 << 20), work: slots, stacks: slots.map((s) => s.stack) }, ({ i, data }) => {
    if (!data) throw new RegionRefused(`segment ${i} does not get smaller`);
    parts[i + 1] = Buffer.from(data);
  });
  return { parts, text };
}

/** The region they decode to, as a view on shared memory, and `moveTo(base)`, which
 * gives it another base in place. Throws when they do not decode to what was encoded. */
export async function decodeRegion({ parts, text }, { threads } = {}) {
  const module = module_(), space = new Space(module), x = space.exports, n = threadCount(threads);
  const head = space.take(HEAD_ROOM), at = parts.map((p) => { const a = space.take(p.length + 8); space.bytes(a, p.length).set(p); return a; });
  const bytes = x.read_head(head, HEAD_ROOM, at[0], parts[0].length) >>> 0;
  if (!bytes) throw new Error("the head part is not one this codec reads");
  const count = x.segments(head);
  if (parts.length !== count + 1) throw new Error(`${parts.length - 1} parts for ${count} segments`);
  const texts = Array.from({ length: count }, (_, i) => x.text_bytes(head, i)), textAt = space.take(text.length);
  if (texts.reduce((a, b) => a + b, 0) !== text.length) throw new Error(`${text.length} bytes of strings, not what the head part says`);
  space.bytes(textAt, text.length).set(text);
  const region = space.take(bytes), addr = space.take(4 * x.objects(head) + 8);
  x.write_header(head, region, at[0]);
  const extra = Math.max(...parts.slice(1).map((p, i) => x.exception_bytes(at[i + 1], p.length)));
  const slots = Array.from({ length: Math.min(n, count) }, () => ({ work: space.take(x.work_bytes(head) + extra), stack: space.take(PAGE) + PAGE }));
  await parallel(module, space, count, n, { kind: "decode", extra, head, region, addr, at, lengths: parts.map((p) => p.length), work: slots, stacks: slots.map((s) => s.stack) }, () => {});
  for (let i = 0, t = textAt; i < count; t += texts[i++]) if (!x.finish(head, region, addr, i, t)) throw new Error(`segment ${i} decodes to other bytes`);
  if (!x.finish_tail(head, region)) throw new Error("the region's tail decodes to other bytes");
  return { region: space.bytes(region, bytes), moveTo(base) { const refused = x.move_to(region, bytes, base); if (refused) throw new RegionRefused(REASONS[refused]); } };
}

if (!isMainThread && workerData?.job) {
  const { module, memory, next, count, job } = workerData, x = instantiate(module, memory, job.stack);
  for (let i = Atomics.add(next, 0, 1); i < count; i = Atomics.add(next, 0, 1)) {
    if (job.kind === "decode") {
      x.decode_begin(job.head, job.work.work, i, job.at[i + 1], job.lengths[i + 1], 0, job.extra);
      while (x.decode_step(job.head, job.work.work, job.region, job.addr, i, 1 << 16));
      continue;
    }
    const size = x.encode(job.head, job.work.work, job.region, i, job.work.out, job.room) >>> 0;
    parentPort.postMessage({ i, data: size ? new Uint8Array(memory.buffer, job.work.out, size).slice() : null });
  }
}
