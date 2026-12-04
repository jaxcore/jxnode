import dns, { lookup, promises } from 'node:dns';
import directPromises from 'node:dns/promises';

function check(condition, message) {
  if (!condition) throw new Error(message);
}

check(promises === directPromises, 'Promise import aliases should share one API');
const originalOrder = dns.getDefaultResultOrder();
promises.setDefaultResultOrder('ipv6first');
check(dns.getDefaultResultOrder() === 'ipv6first', 'Result order should be shared');
dns.setDefaultResultOrder(originalOrder);

let synchronous = true;
const callbackLookup = new Promise((resolve, reject) => {
  lookup('127.0.0.1', (error, address, family) => {
    if (error) return reject(error);
    check(!synchronous, 'IP literal callback ran synchronously');
    check(address === '127.0.0.1' && family === 4, 'Unexpected IPv4 result');
    resolve();
  });
});
synchronous = false;
await callbackLookup;

const ipv6 = await promises.lookup('::1', { all: true });
check(ipv6.length === 1 && ipv6[0].family === 6 && ipv6[0].address === '::1',
      'Unexpected IPv6 result');
const [local, addresses] = await Promise.all([
  promises.lookup('localhost', { family: 4, verbatim: true }),
  promises.lookup('localhost', { all: true, order: 'ipv4first' }),
]);
check(local.family === 4 && local.address.startsWith('127.'), 'Expected IPv4 loopback');
check(addresses.length && addresses[0].family === 4, 'Expected IPv4-first localhost results');
check((await promises.lookup(null, { all: true })).length === 0, 'Unexpected empty lookup result');

try {
  await promises.lookup('localhost', { family: 5 });
  throw new Error('Expected invalid family rejection');
} catch (error) {
  check(error.code === 'ERR_INVALID_ARG_VALUE', 'Unexpected validation error');
}
console.log('dns-ok');
