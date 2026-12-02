test('adds two numbers in Jaxcore JS', async () => {
  expect(process.versions.quickjs).toBeTruthy();
  expect(process.versions.v8).toBeUndefined();
  await expect(Promise.resolve(6 + 7)).resolves.toBe(13);
});

test('reports an intentional mismatch', () => {
  expect(6 + 7).toBe(14);
});
