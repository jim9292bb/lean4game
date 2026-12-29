import express from 'express';
import fs from 'fs';
import path from 'path';

/** The compressed files which `client/scripts/compress.mjs` creates, best compression first */
const ENCODINGS = [
  { name: 'br', extension: '.br' },
  { name: 'gzip', extension: '.gz' },
];

/** Vite adds a hash of the content to the names of these files, so they never change */
const HASHED_FILE = /^assets[\\/].*-[\w-]{8}\.\w+$/;

/**
 * Serves the files of the built client. If there is a compressed version of a file, the browser gets
 * that one. This matters a lot for new players, as they have to download the editor (10 MB) first.
 */
export function serveClient(dir: string): express.RequestHandler {
  const root = path.resolve(dir);

  const serveFile = express.static(root, {
    setHeaders: (res: express.Response, served: string) => {
      const encoding = ENCODINGS.find(({ extension }) => served.endsWith(extension));
      const file = encoding ? served.slice(0, -encoding.extension.length) : served;
      if (encoding) {
        res.setHeader('Content-Encoding', encoding.name);
        res.type(path.extname(file));
      }
      res.vary('Accept-Encoding');
      if (HASHED_FILE.test(path.relative(root, file))) {
        res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
      }
    }
  });

  return (req, res, next) => {
    const url = req.url;
    const file = req.path.endsWith('/') ? `${req.path}index.html` : req.path;
    const encoding = ENCODINGS.find(({ name, extension }) =>
      req.acceptsEncodings(name) && isFile(root, file + extension));
    if (encoding) req.url = file + encoding.extension;
    serveFile(req, res, error => {
      req.url = url;
      next(error);
    });
  };
}

/** `urlPath` comes from the client and might be anything */
function isFile(root: string, urlPath: string): boolean {
  try {
    const file = path.join(root, decodeURIComponent(urlPath));
    return file.startsWith(root + path.sep) && fs.statSync(file).isFile();
  } catch {
    return false;
  }
}
