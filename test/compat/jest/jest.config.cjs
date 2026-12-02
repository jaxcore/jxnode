module.exports = {
  testEnvironment: 'node',
  cacheDirectory: require('path').join(require('os').tmpdir(), 'jxnode-jest-compat'),
  transform: {},
  haste: {forceNodeFilesystemAPI: true},
  watchman: false,
};
