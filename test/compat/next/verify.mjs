import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';

const [runtime = process.execPath, ...runtimeArgs] = process.argv.slice(2);
const port = process.env.PORT || '3197';
const server = spawn(runtime, [
  ...runtimeArgs, 'node_modules/next/dist/bin/next', 'start', '-H', '127.0.0.1', '-p', port
], { stdio: 'inherit', env: { ...process.env, NEXT_TELEMETRY_DISABLED: '1' } });
const closed = once(server, 'close');

async function check(signal) {
  const base = 'http://127.0.0.1:' + port;
  for (;;) {
    try {
      const response = await fetch(base, { signal });
      await response.text();
      break;
    } catch (error) {
      if (error.cause?.code !== 'ECONNREFUSED') throw error;
      await delay(50, undefined, { signal });
    }
  }

  const values = [randomUUID(), randomUUID()];
  await Promise.all(values.map(async value => {
    const response = await fetch(base + '/?value=' + value, { signal });
    assert.equal(response.status, 200);
    assert.ok((await response.text()).includes('<p id="request-value">' + value + '</p>'));
  }));
  console.log('Both responses rendered their own request value.');
}

const controller = new AbortController();
const timeout = setTimeout(() => controller.abort(), 15000);
try {
  await Promise.race([
    check(controller.signal),
    closed.then(([code, signal]) => { throw Error('Server exited: ' + (signal || code)); })
  ]);
} finally {
  clearTimeout(timeout);
  controller.abort();
  server.kill();
  await closed;
}
