import { Worker, isMainThread, workerData } from 'node:worker_threads';

const increments = 100_000;

if (isMainThread) {
  const buffer = new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT);
  const counter = new Int32Array(buffer);
  function start() {
    const worker = new Worker(import.meta.filename, { workerData: buffer });
    return new Promise((resolve, reject) => {
      worker.on('error', reject);
      worker.on('exit', code => code === 0 ? resolve() : reject(Error('Worker exit ' + code)));
    });
  }

  await Promise.all([start(), start()]);
  const total = Atomics.load(counter, 0);
  if (total !== 2 * increments) throw Error('Unexpected shared counter: ' + total);
  console.log(total);
} else {
  if (!(workerData instanceof SharedArrayBuffer)) throw Error('Expected a shared buffer');
  const counter = new Int32Array(workerData);
  for (let i = 0; i < increments; i++) Atomics.add(counter, 0, 1);
}
