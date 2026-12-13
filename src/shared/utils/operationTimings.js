const { performance } = require('node:perf_hooks');
const logger = require('./logger');

function operationTimings(operation) {
  const start = performance.now();
  let last = start;
  const phases = {};
  return {
    mark(name) {
      const now = performance.now();
      phases[name] = Math.round(now - last);
      last = now;
    },
    finish(context) {
      logger.info(operation, { ...context, totalMs: Math.round(performance.now() - start), phases });
    },
  };
}

module.exports = operationTimings;
