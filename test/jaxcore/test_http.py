"""Exercise the HTTP client using a loopback fixture independent of jxnode."""
from http.server import BaseHTTPRequestHandler, HTTPServer
from pathlib import Path
import shutil
import ssl
import subprocess
import sys
import tempfile
from threading import Thread


class Handler(BaseHTTPRequestHandler):
    protocol_version = 'HTTP/1.1'

    def do_GET(self):
        if self.path == '/redirect':
            status, body = 302, b''
        elif self.path == '/test?mode=probe' and self.headers.get('X-Jaxcore') == 'probe':
            status, body = 200, b'hello from the fixture'
        else:
            status, body = 404, b''
        self.send_response(status)
        self.send_header('Content-Length', str(len(body)))
        self.send_header('Connection', 'close')
        self.send_header('Set-Cookie', 'a=1')
        self.send_header('Set-Cookie', 'b=2')
        if status == 302:
            self.send_header('Location', '/test')
        self.end_headers()
        self.wfile.write(body)
        self.close_connection = True

    def log_message(self, *args):
        pass


source = r"""
import http, { get, STATUS_CODES } from 'node:http';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
if (require('http') !== http || STATUS_CODES[426] !== 'Upgrade Required')
  throw Error('Incorrect builtin exports');

const origin = 'http://127.0.0.1:' + process.argv[2];
function read(path) {
  return new Promise((resolve, reject) => {
    get(origin + path, {headers: {'X-Jaxcore': 'probe'}}, response => {
      let body = '';
      response.setEncoding('utf8');
      response.on('data', text => { body += text; });
      response.on('end', () => resolve({response, body}));
      response.on('error', reject);
    }).on('error', reject);
  });
}
const { response, body } = await read('/test?mode=probe');
if (response.statusCode !== 200 || response.statusMessage !== 'OK' ||
    response.httpVersion !== '1.1' || body !== 'hello from the fixture' ||
    response.headers['set-cookie'].join(';') !== 'a=1;b=2')
  throw Error('Incorrect HTTP response');
const redirect = await read('/redirect');
if (redirect.response.statusCode !== 302 || redirect.response.headers.location !== '/test')
  throw Error('Expected the original redirect response');
try {
  get(origin, {headers: {'X-Bad': 'ok\r\nInjected: 1'}});
  throw Error('Invalid header was accepted');
} catch (error) {
  if (error.code !== 'ERR_INVALID_CHAR') throw error;
}
console.log('http-ok');
"""

with tempfile.TemporaryDirectory() as temp, HTTPServer(('127.0.0.1', 0), Handler) as server:
    entry = Path(temp) / 'http.mjs'
    entry.write_text(source, encoding='utf8')
    host = Path(sys.argv[1]).resolve()
    thread = Thread(target=server.serve_forever, daemon=True)
    thread.start()
    try:
        result = subprocess.run([host, entry, str(server.server_port)],
                                capture_output=True, text=True, timeout=15)
    finally:
        server.shutdown()
        thread.join()
    if result.returncode or result.stdout.strip() != 'http-ok':
        raise SystemExit(result.stdout + result.stderr)
    print(result.stdout, end='')


tls_source = r"""
import http from 'node:http';
import https, { get } from 'node:https';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
if (require('https') !== https || typeof https.createServer !== 'function')
  throw Error('Incorrect HTTPS exports');
const authority = '127.0.0.1:' + process.argv[2];
for (const [client, protocol] of [[http, 'https'], [https, 'http']]) {
  try {
    client.get(protocol + '://' + authority);
    throw Error('Wrong protocol was accepted');
  } catch (error) {
    if (error.code !== 'ERR_INVALID_PROTOCOL') throw error;
  }
}
await new Promise((resolve, reject) => {
  get('https://' + authority + '/test', () => reject(Error('Accepted an untrusted certificate')))
    .on('error', error => {
      if (['ERR_TLS_CERTIFICATE_VERIFICATION_FAILED', 'DEPTH_ZERO_SELF_SIGNED_CERT'].includes(error.code))
        resolve();
      else reject(error);
    });
});
console.log('https-verification-ok');
"""

openssl = shutil.which('openssl')
https_available = subprocess.check_output(
    [host, '-e', "console.log(require('module').isBuiltin('https'))"], text=True,
).strip() == 'true'
if openssl and https_available:
    with tempfile.TemporaryDirectory() as temp, HTTPServer(('127.0.0.1', 0), Handler) as server:
        temp = Path(temp)
        cert, key = temp / 'cert.pem', temp / 'key.pem'
        subprocess.run([openssl, 'req', '-x509', '-newkey', 'rsa:2048', '-nodes',
                        '-subj', '/CN=127.0.0.1', '-days', '1', '-out', cert,
                        '-keyout', key], check=True, capture_output=True, timeout=15)
        context = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
        context.load_cert_chain(cert, key)
        server.socket = context.wrap_socket(server.socket, server_side=True)
        entry = temp / 'https.mjs'
        entry.write_text(tls_source, encoding='utf8')
        thread = Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            result = subprocess.run([host, entry, str(server.server_port)],
                                    capture_output=True, text=True, timeout=15)
        finally:
            server.shutdown()
            thread.join()
        if result.returncode or result.stdout.strip() != 'https-verification-ok':
            raise SystemExit(result.stdout + result.stderr)
        print(result.stdout, end='')
