/* Reading and writing the two artifacts on disk, for the scripts that make copies of them:
 * the runtime's files from their parts, a snapshot's region from its .snapz and back.
 * Nothing is handed on that is not what its manifest or its index entry says. */
import { createHash } from "node:crypto";
import fs from "node:fs";
import { availableParallelism } from "node:os";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { promisify } from "node:util";
import zlib from "node:zlib";

export const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");

/** The bytes of a runtime manifest's file, from its parts (`read(url)` gives one's bytes);
 * throws when a part or the whole is not what the manifest says. */
export async function assemble(manifest, name, read, decode) {
  const f = manifest.files[name];
  const parts = await Promise.all(f.chunks.map(async (c) => {
    const bytes = read(c.url);
    if (bytes.length !== c.bytes || sha256(bytes) !== c.sha256) throw new Error(`${c.url} is not the ${c.bytes} bytes its manifest names`);
    return decode ? decode(bytes) : bytes;
  }));
  const whole = Buffer.concat(parts);
  if (whole.length !== f.bytes || sha256(whole) !== f.sha256) throw new Error(`the parts of ${name} do not make the file its manifest names`);
  return whole;
}

/** The region in the .snapz at `file`, handed to `each(chunk, offset)`; throws at its end
 * unless it is the one the entry `e` describes. */
export async function eachChunk(file, e, each) {
  const hash = createHash("sha256");
  let served = 0, total = 0;
  async function* counted(source) { for await (const chunk of source) { hash.update(chunk); served += chunk.length; yield chunk; } }
  async function* read(source) {
    for await (const chunk of source) {
      if (total + chunk.length > e.bytes) throw new Error(`${e.url} does not hold the ${e.bytes} bytes the index says`);
      each(chunk, total);
      total += chunk.length;
    }
  }
  await pipeline(fs.createReadStream(file, { highWaterMark: 1 << 20 }), counted, zlib.createGunzip({ chunkSize: 1 << 20 }), read);
  if (total !== e.bytes) throw new Error(`${e.url} does not hold the ${e.bytes} bytes the index says`);
  const digest = `sha256:${hash.digest("hex")}`;
  if (served !== e.transfer || digest !== e.digest) throw new Error(`${e.url} is not the .snapz the index names (${served} bytes, ${digest})`);
}

const deflate = promisify(zlib.deflateRaw);
/** 8 and 9 take four and seven times as long for one percent. */
const LEVEL = 7;
const PIECE = 16 << 20, WINDOW = 32 << 10;

/** Writes `region` to `file` as one gzip member, its pieces compressed side by side (each
 * knows the 32 KB before it, so the size is that of one stream); the bytes do not depend on
 * how many cores there are. Returns `{ transfer, digest }`, the index entry's. */
export async function writeSnapz(file, region) {
  const hash = createHash("sha256");
  let transfer = 0, crc = 0;
  async function* stream() {
    yield Buffer.from([0x1f, 0x8b, 8, 0, 0, 0, 0, 0, 2, 0xff]); // no name, no date
    const under = [], pieces = Math.max(1, Math.ceil(region.length / PIECE)), abreast = availableParallelism() + 1;
    for (let i = 0; i < pieces; i++) {
      for (let k = under.length; k < abreast && i + k < pieces; k++) {
        const from = (i + k) * PIECE, last = i + k === pieces - 1;
        const work = deflate(region.subarray(from, from + PIECE), { level: LEVEL, dictionary: from ? region.subarray(from - WINDOW, from) : undefined, finishFlush: last ? zlib.constants.Z_FINISH : zlib.constants.Z_SYNC_FLUSH });
        work.catch(() => {}); // reported when it is awaited
        under.push(work);
      }
      crc = zlib.crc32(region.subarray(i * PIECE, (i + 1) * PIECE), crc);
      yield await under.shift();
    }
    const end = Buffer.alloc(8);
    end.writeUInt32LE(crc, 0);
    end.writeUInt32LE(region.length % 2 ** 32, 4);
    yield end;
  }
  async function* counted(source) { for await (const chunk of source) { hash.update(chunk); transfer += chunk.length; yield chunk; } }
  await pipeline(Readable.from(stream()), counted, fs.createWriteStream(file));
  return { transfer, digest: `sha256:${hash.digest("hex")}` };
}
