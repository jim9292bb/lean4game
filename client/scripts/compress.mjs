import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import zlib from 'node:zlib';

/*
Compresses the files of the built client, i.e. writes `file.br` and `file.gz` next to `file`. The relay
serves these to browsers which support it, see `relay/src/staticFiles.ts`.

Usage: node compress.mjs [FOLDER]
*/

const { BROTLI_PARAM_QUALITY, BROTLI_PARAM_SIZE_HINT } = zlib.constants;
const brotli = promisify(zlib.brotliCompress);
const gzip = promisify(zlib.gzip);

/** Images, and fonts in the format WOFF, are already compressed */
const EXTENSIONS = ['.css', '.html', '.js', '.json', '.svg', '.ttf', '.txt', '.wasm'];
const MIN_BYTES = 1024;
/** The best compression would take more than a minute for very large files */
const MAX_BYTES_FOR_BEST_QUALITY = 16 * 1024 * 1024;

const dir = process.argv[2] ?? path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'dist');

const files = fs.readdirSync(dir, { recursive: true })
  .map(file => path.join(dir, file))
  .filter(file => EXTENSIONS.includes(path.extname(file)))
  .map(file => ({ file, size: fs.statSync(file).size }))
  .filter(({ size }) => size >= MIN_BYTES)
  // Several files are compressed at the same time, so start with those which take the longest
  .sort((a, b) => b.size - a.size);

const total = { original: 0, br: 0, gz: 0 };

await Promise.all(files.map(async ({ file, size }) => {
  const content = await fs.promises.readFile(file);
  const quality = size > MAX_BYTES_FOR_BEST_QUALITY ? 9 : 11;
  const [br, gz] = await Promise.all([
    brotli(content, { params: { [BROTLI_PARAM_QUALITY]: quality, [BROTLI_PARAM_SIZE_HINT]: size } }),
    gzip(content, { level: 9 }),
  ]);
  await Promise.all([fs.promises.writeFile(`${file}.br`, br), fs.promises.writeFile(`${file}.gz`, gz)]);
  total.original += size;
  total.br += br.length;
  total.gz += gz.length;
}));

const mb = bytes => `${(bytes / 1e6).toFixed(1)} MB`;
console.log(`Compressed ${files.length} files: ${mb(total.original)} -> ${mb(total.br)} (brotli), ${mb(total.gz)} (gzip)`);
