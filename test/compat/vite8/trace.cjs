// Preload for a separate diagnostic build. Only count the pinned lexer's exact bytes.
const fs = require('node:fs');
const source = fs.readFileSync(require.resolve('es-module-lexer'), 'utf8');
const encoded = source.match(/AGFzbQ[A-Za-z0-9+/=]+/)[0];
const expected = Buffer.from(encoded, 'base64');
const wasm = globalThis.WebAssembly;
const modules = new WeakSet();
const compile = wasm.compile.bind(wasm);
const instantiate = wasm.instantiate.bind(wasm);
wasm.compile = async function (bytes) {
  const module = await compile(bytes);
  if (Buffer.from(bytes).equals(expected)) {
    modules.add(module);
    console.log('Stock lexer compiled (' + expected.length + ' bytes)');
  }
  return module;
};
wasm.instantiate = async function (source, imports) {
  const result = await instantiate(source, imports);
  if (modules.has(source)) console.log('Stock lexer instantiated');
  return result;
};
