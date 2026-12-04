import { createRequire } from 'node:module';
import { Readable, Transform, Writable, promises } from 'node:stream';
import { finished, pipeline } from 'node:stream/promises';

const require = createRequire(import.meta.url);
if (require('stream/promises') !== promises || promises.pipeline !== pipeline)
  throw new Error('Expected the same stream promise helpers through both loaders');

let text = '';
const sink = new Writable({
  write(chunk, _encoding, done) {
    text += chunk.toString();
    done();
  },
});
const uppercase = new Transform({
  transform(chunk, _encoding, done) {
    done(null, chunk.toString().toUpperCase());
  },
});
await pipeline(Readable.from(['a', 'b']), uppercase, sink, { end: false });
await pipeline(Readable.from(['c']), sink, { end: false });
if (text !== 'ABc' || sink.writableEnded) throw new Error('Incorrect pipeline end behavior');
const done = finished(sink);
sink.end();
await done;

const failure = new Error('intentional pipeline failure');
try {
  await pipeline(Readable.from(['x']), new Writable({
    write(_chunk, _encoding, next) { next(failure); },
  }));
  throw new Error('Expected the pipeline to reject');
} catch (error) {
  if (error !== failure) throw error;
}
console.log('pipeline-ok');
