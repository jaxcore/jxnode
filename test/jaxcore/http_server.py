"""Exercise the HTTP listener through public JS APIs and a separate HTTP client."""
from http.client import HTTPConnection, HTTPResponse
from pathlib import Path
import json
import socket
import subprocess
import sys
import tempfile
import time

host = Path(sys.argv[1]).resolve()
source = """
import http, {createServer} from 'node:http';
import {createRequire} from 'node:module';
const require = createRequire(import.meta.url);
if (require('http') !== http || require('node:http').createServer !== createServer)
  throw Error('HTTP export mismatch');
const server = createServer((req, res) => {
  if (req.url.startsWith('/fields')) {
    res.end(JSON.stringify([req.method, req.url, req.httpVersion, req.headers,
                            Object.getPrototypeOf(req.headers) === null]));
    return;
  }
  if (req.url === '/done') server.close(() => console.log('closed'));
  setTimeout(() => res.writeHead(201, {'Content-Type': 'text/plain'}).end(
    req.method + ':' + req.headers['x-label'] + ':café'), 1);
});
server.listen(0, '127.0.0.1', () => {
  const port = server.address().port;
  const duplicate = createServer();
  duplicate.on('error', err => {
    if (err.code !== 'EADDRINUSE') throw err;
    console.log(port);
  });
  duplicate.listen(port, '127.0.0.1');
});
"""
with tempfile.TemporaryDirectory() as tmp:
    entry = Path(tmp) / 'listener.mjs'
    entry.write_text(source)
    proc = subprocess.Popen([host, entry], stdout=subprocess.PIPE, text=True)
    try:
        port = int(proc.stdout.readline())
        def request(method, path):
            conn = HTTPConnection('127.0.0.1', port, timeout=3)
            try:
                conn.request(method, path, headers={'X-Label': 'test'})
                reply = conn.getresponse()
                return reply.status, reply.getheader('Content-Length'), reply.read()
            finally:
                conn.close()

        body = 'GET:test:café'.encode()
        assert request('GET', '/') == (201, str(len(body)), body)
        assert request('HEAD', '/') == (201, str(len(body) + 1), b'')
        assert request('POST', '/')[0] == 405
        # Split the URL, a header name and a Latin-1 value across reads.
        # More than eight headers also exercises the overflow field storage.
        with socket.create_connection(('127.0.0.1', port), timeout=3) as raw:
            for fragment in (b'GET /fiel', b'ds?q=%2f HTTP/1.0\r\nX-La',
                             b'bel: \tcaf', b'\xe9\t\r\nx-label: more\r\nEmpty:\r\n'
                             b'__proto__: ordinary\r\n'):
                raw.sendall(fragment)
                time.sleep(0.01)
            extra = {f'x-{i}': str(i) for i in range(20)}
            raw.sendall(''.join(f'{k}: {v}\r\n' for k, v in extra.items()).encode() + b'\r\n')
            response = HTTPResponse(raw)
            response.begin()
            assert response.status == 200
            assert json.loads(response.read()) == [
                'GET', '/fields?q=%2f', '1.0',
                {'x-label': 'café, more', 'empty': '', '__proto__': 'ordinary', **extra}, True]
        with socket.create_connection(('127.0.0.1', port), timeout=3) as raw:
            raw.sendall(b'GET /fields HTTP/1.1\r\n\r\n')
            response = HTTPResponse(raw)
            response.begin()
            assert json.loads(response.read()) == ['GET', '/fields', '1.1', {}, True]
        with socket.create_connection(('127.0.0.1', port), timeout=3) as partial:
            partial.sendall(b'GET / HTTP/1.1\r\nHost: ')
            assert request('GET', '/done')[0] == 201
            assert partial.recv(1) == b''
        assert proc.communicate(timeout=5)[0].strip() == 'closed'
        assert proc.returncode == 0
    finally:
        if proc.poll() is None:
            proc.kill()
            proc.wait()
