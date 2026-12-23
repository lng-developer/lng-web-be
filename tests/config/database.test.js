jest.mock('mongoose', () => ({
  connect: jest.fn(),
  disconnect: jest.fn(),
  model: jest.fn(),
  modelNames: jest.fn(),
  set: jest.fn(),
}));
const { EventEmitter } = require('node:events');
const mongoose = require('mongoose');
const config = require('../../src/config');
const { connectDatabase, disconnectDatabase, initializeModels } = require('../../src/config/database');

describe('database startup', () => {
  test('passes the selected runtime pool limits to Mongoose', async () => {
    const pool = jest.replaceProperty(config, 'database', {
      ...config.database, minPoolSize: 1, maxPoolSize: 20, maxIdleTimeMS: 300000,
    });
    try {
      await connectDatabase();
      expect(mongoose.connect).toHaveBeenCalledWith(config.database.uri, expect.objectContaining({
        minPoolSize: 1, maxPoolSize: 20, maxIdleTimeMS: 300000, maxConnecting: 2,
        serverSelectionTimeoutMS: 10000,
      }));
    } finally {
      pool.restore();
    }
  });

  test('detaches pool monitoring after failed startup and shutdown, without duplicate listeners', async () => {
    const client = new EventEmitter();
    mongoose.connection = { getClient: () => client };
    mongoose.connect.mockRejectedValueOnce(new Error('db unavailable'));
    await expect(connectDatabase({ monitorPool: true })).rejects.toThrow('db unavailable');
    expect(client.eventNames()).toEqual([]);
    await connectDatabase({ monitorPool: true });
    await connectDatabase({ monitorPool: true });
    expect(client.listenerCount('connectionCheckedOut')).toBe(1);
    await disconnectDatabase();
    expect(client.eventNames()).toEqual([]);
  });

  test('waits for every registered model to initialize', async () => {
    let releaseSecond;
    const first = { init: jest.fn().mockResolvedValue() };
    const second = { init: jest.fn(() => new Promise((resolve) => { releaseSecond = resolve; })) };
    mongoose.modelNames.mockReturnValue(['First', 'Second']);
    mongoose.model.mockImplementation((name) => (name === 'First' ? first : second));

    let settled = false;
    const initializing = initializeModels().then((result) => {
      settled = true;
      return result;
    });
    await Promise.resolve();

    expect(settled).toBe(false);
    expect(first.init).toHaveBeenCalledTimes(1);
    expect(second.init).toHaveBeenCalledTimes(1);

    releaseSecond();
    await expect(initializing).resolves.toBe(2);
  });
});
