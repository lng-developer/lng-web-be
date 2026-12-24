const mongoose = require('mongoose');
const { startIsolatedMongo } = require('../../../helpers/isolatedMongo');
const outbox = require('../../../../src/modules/integration/teamsChat/repositories/teamsOutboundMessage.repository');
const Message = require('../../../../src/modules/integration/teamsChat/models/teamsOutboundMessage.model');

test('after re-enabling Teams, skip disabled backlog but claim normal retries and fresh messages', async () => {
  const mongo = await startIsolatedMongo('teams_outbox_pause_test');
  try {
    const message = () => ({
      lngMessageId: new mongoose.Types.ObjectId(),
      conversationId: new mongoose.Types.ObjectId(),
      body: 'test',
    });
    const disabled = await Message.create({
      ...message(), status: 'RETRY', lastError: 'DISABLED', attempts: 11927, nextAttemptAt: new Date(0),
    });
    const transient = await Message.create({
      ...message(), status: 'RETRY', lastError: 'timeout', attempts: 1, nextAttemptAt: new Date(1),
    });
    const fresh = await outbox.enqueue(message());
    expect((await outbox.claimDue())._id).toEqual(transient._id);
    expect((await outbox.claimDue())._id).toEqual(fresh._id);
    expect(await outbox.claimDue()).toBeNull();
    expect(await Message.findById(disabled._id).lean()).toMatchObject({
      status: 'RETRY', lastError: 'DISABLED', attempts: 11927,
    });
  } finally {
    await mongo.stop();
  }
}, 60000);
