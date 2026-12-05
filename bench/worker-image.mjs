// Usage: jxnode bench/worker-image.mjs gray8.raw width height
// Prepare the input with: ffmpeg -i image.jpg -f rawvideo -pix_fmt gray gray8.raw
import { Worker, isMainThread, workerData } from 'node:worker_threads';

const headerBytes = 4 * Int32Array.BYTES_PER_ELEMENT; // width, height, next stripe, worker count

function sobel(buffer, firstRow, endRow) {
  const [width, height] = new Int32Array(buffer, 0, 2);
  const pixels = width * height;
  const src = new Uint8Array(buffer, headerBytes, pixels);
  const dst = new Uint8Array(buffer, headerBytes + pixels, pixels);
  for (let y = firstRow; y < endRow; y++) {
    const start = y * width;
    if (y === 0 || y === height - 1) {
      dst.fill(0, start, start + width);
      continue;
    }
    dst[start] = dst[start + width - 1] = 0;
    for (let i = start + 1; i < start + width - 1; i++) {
      const top = i - width, bottom = i + width;
      const tl = src[top - 1], tr = src[top + 1];
      const bl = src[bottom - 1], br = src[bottom + 1];
      const gx = tr + br - tl - bl + 2 * (src[i + 1] - src[i - 1]);
      const gy = bl + br - tl - tr + 2 * (src[bottom] - src[top]);
      dst[i] = Math.min(255, Math.abs(gx) + Math.abs(gy));
    }
  }
}

async function run() {
  const [path, w, h] = process.argv.slice(2);
  const width = Number(w), height = Number(h);
  if (![width, height].every(n => Number.isSafeInteger(n) && n >= 3))
    throw Error('Usage: jxnode bench/worker-image.mjs gray8.raw width height');
  const { readFile } = await import('node:fs/promises');
  const input = await readFile(path);
  const pixels = width * height;
  if (input.length !== pixels) throw Error('Expected one byte per pixel');
  const buffer = new SharedArrayBuffer(headerBytes + 2 * pixels);
  const header = new Int32Array(buffer, 0, 4);
  header.set([width, height, 0]);
  new Uint8Array(buffer, headerBytes, pixels).set(input);
  const output = new Uint8Array(buffer, headerBytes + pixels, pixels);
  const reference = new Uint8Array(pixels);
  const modes = [[1, "single"], [2, "twoWorkers"], [4, "fourWorkers"], [8, "eightWorkers"]];
  const times = Object.fromEntries(modes.map(([, name]) => [name, []]));

  function startWorker() {
    const worker = new Worker(import.meta.filename, {workerData: buffer});
    return new Promise((resolve, reject) => {
      worker.on('error', reject);
      worker.on('exit', code => code === 0 ? resolve() : reject(Error('Worker exit ' + code)));
    });
  }

  for (let round = -1; round < 10; round++) {
    // Warm up in baseline-first order, then rotate the starting mode each round.
    const offset = (round + 1) % modes.length;
    for (const [count, name] of [...modes.slice(offset), ...modes.slice(0, offset)]) {
      output.fill(count === 1 ? 0xaa : 0x55);
      header.set([0, count], 2);
      const start = performance.now();
      if (count === 1) sobel(buffer, 0, height);
      else await Promise.all(Array.from({length: count}, startWorker));
      const elapsed = performance.now() - start;
      if (round >= 0) times[name].push(elapsed);
      if (round === -1 && count === 1) reference.set(output);
      else {
        for (let i = 0; i < pixels; i++)
          if (output[i] !== reference[i]) throw Error('Pixel mismatch at ' + i);
      }
    }
  }
  console.log(JSON.stringify({width, height, milliseconds: times}));
}

if (isMainThread) await run();
else {
  const header = new Int32Array(workerData, 0, 4);
  const stripe = Atomics.add(header, 2, 1);
  const height = header[1], count = header[3];
  sobel(workerData, Math.floor(stripe * height / count), Math.floor((stripe + 1) * height / count));
}
