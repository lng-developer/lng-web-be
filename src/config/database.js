const mongoose = require('mongoose');
const config = require('./index');
const { monitorMongoPool } = require('./mongoPoolMetrics');

let stopPoolMonitor;

async function connectDatabase({ monitorPool = false } = {}) {
  mongoose.set('strictQuery', true);

  const connecting = mongoose.connect(config.database.uri, {
    autoIndex: config.env !== 'production',
    maxPoolSize: config.database.maxPoolSize,
    maxIdleTimeMS: config.database.maxIdleTimeMS,
    minPoolSize: config.database.minPoolSize,
    maxConnecting: 2,
    serverSelectionTimeoutMS: 10000,
  });

  // Subscribe before the driver's initial handshake opens the first pooled connection.
  const client = monitorPool && mongoose.connection.getClient();
  if (client && !stopPoolMonitor) {
    stopPoolMonitor = monitorMongoPool(client, config.runtime.role, config.database.maxPoolSize);
  }
  try {
    await connecting;
    return mongoose.connection;
  } catch (error) {
    stopPoolMonitor?.();
    stopPoolMonitor = undefined;
    throw error;
  }
}

async function disconnectDatabase() {
  stopPoolMonitor?.();
  stopPoolMonitor = undefined;
  await mongoose.disconnect();
}

async function initializeModels() {
  const models = mongoose.modelNames().map((name) => mongoose.model(name));
  await Promise.all(models.map((model) => model.init()));
  return models.length;
}

async function getMongoConnectionTelemetry() {
  const client = mongoose.connection.getClient?.();
  const servers = [...(client?.topology?.description?.servers || new Map()).values()];
  const selectedServer = servers.find((server) => server.type === 'RSPrimary') || servers[0];
  const driverRoundTripMs = selectedServer?.roundTripTime ?? null;

  if (!mongoose.connection.db) {
    return { pingMs: null, driverRoundTripMs, errorCode: 'MONGO_NOT_CONNECTED' };
  }

  try {
    const startedAt = Date.now();
    await mongoose.connection.db.admin().command({ ping: 1 });
    return { pingMs: Date.now() - startedAt, driverRoundTripMs, errorCode: null };
  } catch (error) {
    return {
      pingMs: null,
      driverRoundTripMs,
      errorCode: String(error?.code || 'MONGO_PING_FAILED').slice(0, 64),
    };
  }
}

module.exports = {
  connectDatabase,
  disconnectDatabase,
  getMongoConnectionTelemetry,
  initializeModels,
};
