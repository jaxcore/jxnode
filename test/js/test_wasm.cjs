async function check() {
  try {
    await WebAssembly.compile(Buffer.from([0]));
    throw Error('Invalid Wasm was accepted');
  } catch (error) {
    if (!(error instanceof WebAssembly.CompileError)) throw error;
  }

  // (module (func (export "answer") (result i32) i32.const 42))
  const bytes = Buffer.from([
    0, 97, 115, 109, 1, 0, 0, 0, 1, 5, 1, 96, 0, 1, 127, 3, 2, 1, 0,
    7, 10, 1, 6, 97, 110, 115, 119, 101, 114, 0, 0, 10, 6, 1, 4, 0, 65, 42, 11
  ]);
  const module = await WebAssembly.compile(bytes);
  const instance = await WebAssembly.instantiate(module);
  if (instance.exports.answer() !== 42) throw Error('Unexpected Wasm result');
  console.log('wasm-ok');
}
check().catch(error => { console.error(error); process.exitCode = 1; });
