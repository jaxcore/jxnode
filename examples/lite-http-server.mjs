import { createServer } from 'node:http';
import * as Module from 'node:module';

// JXNode embeds the desktop filesystem and path modules and enables them on demand.
Module.enableDesktopCompatibility?.();
const { readFileSync, realpathSync, statSync } = await import('node:fs');
const { extname, isAbsolute, join, relative, sep } = await import('node:path');

const entry = process.argv[1] === '--lite-http-server'
  ? '--lite-http-server'
  : 'examples/lite-http-server.mjs';
const usage = `Usage: jxnode ${entry} [--port 3000] [directory]`;
const maxFileBytes = 16 * 1024 * 1024;
const contentTypes = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json',
  '.map': 'application/json',
  '.wasm': 'application/wasm',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.txt': 'text/plain; charset=utf-8',
};

function parseArgs(args) {
  let port = 3000;
  let directory;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--port') {
      const value = args[++i];
      if (!/^[0-9]+$/.test(value) || Number(value) > 65535)
        throw Error('--port requires an integer from 0 to 65535');
      port = Number(value);
    } else if (arg.startsWith('-') || directory !== undefined) {
      throw Error('Expected one directory and an optional --port');
    } else {
      directory = arg;
    }
  }
  return { port, directory: directory ?? '.' };
}

function reply(res, status, message, headers = {}) {
  res.writeHead(status, { 'Content-Type': 'text/plain; charset=utf-8', ...headers });
  res.end(message + '\n');
}

function publicPath(root, candidate) {
  const file = realpathSync(candidate);
  const path = relative(root, file);
  // Canonicalize before checking the root so symlinks cannot point outside it.
  if (isAbsolute(path) || path.split(sep).some(part => part.startsWith('.')))
    throw Object.assign(Error('File is outside the public tree'), { code: 'EACCES' });
  return file;
}

function serve(root, req, res) {
  if (req.method !== 'GET' && req.method !== 'HEAD')
    return reply(res, 405, 'Method Not Allowed', { Allow: 'GET, HEAD' });

  const queryIndex = req.url.indexOf('?');
  const target = queryIndex < 0 ? req.url : req.url.slice(0, queryIndex);
  let path;
  try {
    path = decodeURIComponent(target);
  } catch {
    return reply(res, 400, 'Bad Request');
  }
  if (!path.startsWith('/') || path.startsWith('//') || /[\x00-\x1f\x7f\\:]/.test(path))
    return reply(res, 400, 'Bad Request');
  const parts = path.split('/');
  if (parts.some(part => part.startsWith('.'))) return reply(res, 403, 'Forbidden');

  try {
    let file = publicPath(root, join(root, path));
    let info = statSync(file);
    if (info.isDirectory()) {
      const index = publicPath(root, join(file, 'index.html'));
      info = statSync(index);
      if (!info.isFile()) return reply(res, 404, 'Not Found');
      if (!path.endsWith('/')) {
        const search = queryIndex < 0 ? '' : req.url.slice(queryIndex);
        const location = parts.map(encodeURIComponent).join('/') + '/' + search;
        return reply(res, 308, 'Permanent Redirect', { Location: location });
      }
      file = index;
    }
    if (!info.isFile()) return reply(res, 404, 'Not Found');
    if (info.size > maxFileBytes) return reply(res, 413, 'File Too Large');

    const type = contentTypes[extname(file).toLowerCase()] ?? 'application/octet-stream';
    const body = req.method === 'GET' ? readFileSync(file) : undefined;
    res.writeHead(200, {
      'Content-Type': type,
      'Content-Length': body?.length ?? info.size,
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
    });
    res.end(body);
  } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return reply(res, 404, 'Not Found');
    if (error.code === 'EACCES' || error.code === 'EPERM') return reply(res, 403, 'Forbidden');
    if (!res.headersSent) reply(res, 500, 'Internal Server Error');
    else throw error;
  }
}

function main(args) {
  if (args.length === 1 && (args[0] === '--help' || args[0] === '-h')) {
    console.log(usage);
    return;
  }
  const { port, directory } = parseArgs(args);
  const root = realpathSync(directory);
  if (!statSync(root).isDirectory()) throw Error('The root must be a directory');
  const host = '127.0.0.1';
  const server = createServer((req, res) => serve(root, req, res));
  server.on('error', error => {
    console.error(error.message);
    process.exitCode = 1;
  });
  server.listen(port, host, () => {
    console.log(`Serving ${root} at http://${host}:${server.address().port}/`);
  });
}

try {
  main(process.argv.slice(2));
} catch (error) {
  console.error(error.message);
  console.error(usage);
  process.exitCode = 1;
}
