const { init, parse } = require('es-module-lexer');

async function check() {
  await init;
  const [imports, exports] = parse(
    "import value from './dep.js'; export { value }; export async function later() { return import('./lazy.js'); }"
  );
  const names = [imports.map(entry => entry.n), exports.map(entry => entry.n)];
  if (JSON.stringify(names) !== JSON.stringify([['./dep.js', './lazy.js'], ['value', 'later']])) {
    throw new Error('Unexpected lexer result: ' + JSON.stringify(names));
  }
  console.log(JSON.stringify(names));
}
check().catch(error => { console.error(error); process.exitCode = 1; });
