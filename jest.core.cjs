const { jest: config } = require('./package.json');
const { postmanTests } = require('./.github/scripts/draft-test-scope.cjs');

module.exports = {
  ...config,
  testPathIgnorePatterns: [...config.testPathIgnorePatterns, postmanTests.source],
};
