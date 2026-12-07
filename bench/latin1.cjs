// Exercise the public encoder with the response prefix used by the HTTP benchmark.
const header = 'HTTP/1.1 200 OK\r\ncontent-type: text/plain\r\ncontent-length: 12\r\nconnection: close\r\n\r\n';
const n = 100000;
let expected = 0;
for (let i = 0; i < n; i++) expected += header.charCodeAt(i % header.length);
function batch() {
  let sum = 0;
  for (let i = 0; i < n; i++) {
    const bytes = Buffer.from(header, 'latin1');
    sum += bytes[i % header.length];
  }
  if (sum !== expected) throw Error('incorrect encoded bytes');
}
batch();
for (let i = 0; i < 5; i++) {
  const start = Date.now();
  batch();
  console.log(n * 1000 / (Date.now() - start));
}
