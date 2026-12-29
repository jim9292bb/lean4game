import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import zlib from 'node:zlib';
import express from 'express';
import { serveClient } from '../dist/src/staticFiles.js';

const compress = fileURLToPath(new URL('../../client/scripts/compress.mjs', import.meta.url));
const CODE = 'console.log("Lean ∀ ε > 0");\n'.repeat(200);

describe('files of the client', () => {
  let root, server, port;

  before(async () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'lean4game static-'));
    const dist = path.join(root, 'dist');
    const write = (file, content) => {
      fs.mkdirSync(path.dirname(path.join(dist, file)), { recursive: true });
      fs.writeFileSync(path.join(dist, file), content);
    };
    write('index.html', `<html>${CODE}</html>`);
    write('assets/index-EhgthvzR.js', CODE);
    write('assets/onig-Du5p_r-Y.wasm', Buffer.alloc(5000, 7));
    write('assets/codicon.ttf', Buffer.alloc(5000, 8));
    write('assets/bg-CPDFLCNw.jpg', Buffer.alloc(5000, 9));
    write('small.js', '1');
    write('with space.js', CODE);
    fs.writeFileSync(path.join(root, 'secret.js'), CODE);
    fs.writeFileSync(path.join(root, 'secret.js.br'), 'secret');
    execFileSync(process.execPath, [compress, dist]);

    const app = express().use(serveClient(dist)).use((req, res) => res.status(404).send(`next: ${req.url}`));
    server = http.createServer(app);
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    port = server.address().port;
  });

  after(() => {
    server.close();
    fs.rmSync(root, { recursive: true });
  });

  /** Doesn't normalize the path or decompress the response, unlike `fetch` */
  const get = (url, headers = {}, method = 'GET') => new Promise((resolve, reject) => {
    http.request({ port, path: url, headers, method }, res => {
      const chunks = [];
      res.on('data', chunk => chunks.push(chunk));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
    }).on('error', reject).end();
  });

  test('are sent with the best compression the browser supports', async () => {
    const url = '/assets/index-EhgthvzR.js';
    for (const [accept, encoding, decompress] of [
      ['gzip, deflate, br, zstd', 'br', zlib.brotliDecompressSync],
      ['gzip, deflate', 'gzip', zlib.gunzipSync],
      ['br;q=0, gzip', 'gzip', zlib.gunzipSync],
      ['identity', undefined, body => body],
      [undefined, undefined, body => body],
    ]) {
      const { status, headers, body } = await get(url, accept ? { 'accept-encoding': accept } : {});
      assert.equal(status, 200);
      assert.equal(headers['content-encoding'], encoding, `for ${accept}`);
      assert.equal(headers['content-type'], 'text/javascript; charset=utf-8');
      assert.equal(headers.vary, 'Accept-Encoding');
      assert.equal(Number(headers['content-length']), body.length);
      assert.equal(decompress(body).toString(), CODE);
      if (encoding) assert.ok(body.length < CODE.length / 10);
    }
  });

  test('have the type of the original file', async () => {
    const accept = { 'accept-encoding': 'br' };
    for (const [url, type, encoding] of [
      ['/', 'text/html; charset=utf-8', 'br'],
      ['/index.html?x=1', 'text/html; charset=utf-8', 'br'],
      ['/assets/onig-Du5p_r-Y.wasm', 'application/wasm', 'br'],
      ['/assets/codicon.ttf', 'font/ttf', 'br'],
      ['/with%20space.js', 'text/javascript; charset=utf-8', 'br'],
      ['/small.js', 'text/javascript; charset=utf-8', undefined],
      ['/assets/bg-CPDFLCNw.jpg', 'image/jpeg', undefined],
    ]) {
      const { status, headers } = await get(url, accept);
      assert.deepEqual([status, headers['content-type'], headers['content-encoding']], [200, type, encoding], url);
    }
  });

  test('are only cached forever if their name changes with the content', async () => {
    const cacheControl = async (url, encoding) => (await get(url, { 'accept-encoding': encoding })).headers['cache-control'];
    for (const encoding of ['br', 'identity']) {
      for (const url of ['/assets/index-EhgthvzR.js', '/assets/onig-Du5p_r-Y.wasm', '/assets/bg-CPDFLCNw.jpg']) {
        assert.equal(await cacheControl(url, encoding), 'public, max-age=31536000, immutable', url);
      }
      for (const url of ['/', '/assets/codicon.ttf', '/small.js']) {
        assert.equal(await cacheControl(url, encoding), 'public, max-age=0', url);
      }
    }
  });

  test('are not sent again if they have not changed', async () => {
    const accept = { 'accept-encoding': 'br' };
    const { headers: { etag } } = await get('/', accept);
    assert.equal((await get('/', { ...accept, 'if-none-match': etag })).status, 304);
    // The versions are different
    assert.notEqual((await get('/')).headers.etag, etag);
    const head = await get('/', accept, 'HEAD');
    assert.deepEqual([head.status, head.headers['content-encoding'], head.body.length], [200, 'br', 0]);
  });

  test('are the only ones which can be read', async () => {
    const accept = { 'accept-encoding': 'br' };
    for (const url of ['/../secret.js', '/%2e%2e/secret.js', '/..%2fsecret.js', '/assets/..%2f..%2fsecret.js', '/%00.js', '/%E0%A4%A']) {
      const { status, body } = await get(url, accept);
      assert.notEqual(status, 200, url);
      assert.ok(!body.includes('secret\n') && body.toString() !== 'secret', url);
    }
    // The other routes get the original request
    const missing = await get('/data/g/acme/game/game.json?x=1', accept);
    assert.deepEqual([missing.status, missing.body.toString()], [404, 'next: /data/g/acme/game/game.json?x=1']);
    assert.equal(missing.headers['content-encoding'], undefined);
    assert.equal((await get('/index.html?x=1', accept, 'POST')).body.toString(), 'next: /index.html?x=1');
  });
});
