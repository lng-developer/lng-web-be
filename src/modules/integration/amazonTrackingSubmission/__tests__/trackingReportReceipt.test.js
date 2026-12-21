const mongoose = require('mongoose');
const { createHash } = require('crypto');
const { MongoMemoryServer } = require('mongodb-memory-server');
const controller = require('../controllers/amazonTrackingSubmission.controller');
const service = require('../services/amazonTrackingSubmission.service');
const repository = require('../repositories/amazonTrackingSubmission.repository');
const shipment = require('../../../shipment/public');

jest.mock('../../../shipment/public', () => ({ updateMarketplaceConfirmation: jest.fn() }));
jest.setTimeout(90000);
let db;
beforeAll(async () => {
  db = await MongoMemoryServer.create();
  await mongoose.connect(db.getUri());
});
afterAll(async () => { await mongoose.disconnect(); await db?.stop(); });

const report = [
  'Number of records processed\t2', 'Number of records successful\t1',
  'original-record-number\torder-id\terror-type\terror-message',
  '2\tB\tError\tInvalid tracking',
].join('\n');

async function fixture() {
  shipment.updateMarketplaceConfirmation.mockReset();
  const [agentId, extensionTokenId, commandId, submissionId, a, b] =
    Array.from({ length: 6 }, () => new mongoose.Types.ObjectId());
  const leaseToken = 'test-lease';
  const clientId = String(agentId);
  const status = 'WAITING_AMAZON';
  const amazonBatchId = '56723020808';
  const commands = mongoose.connection.collection('extensioncommands');
  await mongoose.connection.collection('extensionagents').insertOne({ _id: agentId, extensionTokenId, clientId });
  await commands.insertOne({ _id: commandId, agentId, status, type: 'UPLOAD_TRACKING',
    leaseTokenHash: createHash('sha256').update(leaseToken).digest('hex') });
  const submissions = mongoose.connection.collection('amazontrackingsubmissions');
  await submissions.insertOne({ _id: submissionId, commandId, agentId, status, amazonBatchId, rowCount: 2,
    shipmentIds: [a, b], rows: [a, b].map((shipmentId, i) => ({
      shipmentId, externalOrderId: i ? 'B' : 'A', trackingNumber: 'T' + i,
    })) });
  async function send(result = {}, token = leaseToken) {
    const res = { status(code) { this.code = code; return this; }, json({ data }) { this.data = data; } };
    await controller.markTerminal({
      auth: { tokenType: 'EXTENSION', extensionTokenId },
      params: { commandId: String(commandId), submissionId: String(submissionId) },
      body: { leaseToken: token, clientId, label: 'agent', result: {
        receiveOnly: true, amazonBatchId, processingReport: report, feedHistory: 'Done', ...result,
      } },
    }, res);
    return res;
  }
  return { send, a, b, submissionId, submissions, command: () => commands.findOne({ _id: commandId }) };
}

test('receipt is durable before parsing, duplicate deliveries and concurrent workers are safe', async () => {
  const { send, a, b, submissionId, command } = await fixture();
  const receipts = await Promise.all([send(), send()]);
  for (const res of receipts) {
    expect(res.code).toBe(202);
    expect(res.data).toEqual({ status: 'REPORT_RECEIVED', amazonBatchId: '56723020808' });
  }
  expect(await repository.findById(submissionId)).toMatchObject({
    status: 'WAITING_AMAZON', reportJob: { processingReport: report, nextAttemptAt: expect.any(Date) },
  });
  expect(shipment.updateMarketplaceConfirmation).not.toHaveBeenCalled();
  await expect(repository.updateById(submissionId, { amazonBatchId: 'stale' })).resolves.toBeNull();
  await expect(send({ processingReport: 'different report' })).rejects.toMatchObject({ statusCode: 409 });
  await Promise.all([service.processPendingReports(), service.processPendingReports()]);
  expect(shipment.updateMarketplaceConfirmation).toHaveBeenCalledTimes(2);
  expect(shipment.updateMarketplaceConfirmation).toHaveBeenCalledWith([a], expect.objectContaining({ status: 'CONFIRMED' }));
  expect(shipment.updateMarketplaceConfirmation).toHaveBeenCalledWith([b], expect.objectContaining({ status: 'FAILED' }));
  expect(await command()).toMatchObject({ status: 'PARTIAL_FAILED', result: { importedCount: 1, failedCount: 1 } });
  const done = await repository.findById(submissionId);
  expect(done.result.processingReport).toBe(report);
  expect(done.reportJob).toBeUndefined();
  expect((await send()).data.status).toBe('REPORT_RECEIVED');
});

test('invalid lease, batch or downloaded login page cannot get a receipt', async () => {
  const { send, submissionId } = await fixture();
  await expect(send({}, 'invalid')).rejects.toMatchObject({ statusCode: 403 });
  await expect(send({ amazonBatchId: 'wrong' })).rejects.toMatchObject({ statusCode: 409 });
  await expect(send({ processingReport: '<html>login</html>' })).rejects.toMatchObject({ statusCode: 400 });
  expect((await repository.findById(submissionId)).reportJob).toBeUndefined();
});

test('a lost worker lease can resume shipment updates without another extension callback', async () => {
  const { send, submissionId, submissions, command } = await fixture();
  await send();
  shipment.updateMarketplaceConfirmation.mockRejectedValueOnce(new Error('interrupted'));
  await expect(service.processPendingReports()).rejects.toThrow('interrupted');
  expect((await command()).status).toBe('WAITING_AMAZON');
  const interrupted = await repository.findById(submissionId);
  expect(interrupted.result.processingReport).toBe(report);
  expect(interrupted.reportJob.processingReport).toBeUndefined();
  expect((await send()).code).toBe(202);
  await submissions.updateOne({ _id: submissionId }, { $set: { 'reportJob.nextAttemptAt': new Date(0) } });
  await service.processPendingReports();
  expect((await command()).status).toBe('PARTIAL_FAILED');
});

test('an incomplete report remains available for review without guessing shipment results', async () => {
  const { send, command, submissionId } = await fixture();
  const incomplete = 'Number of records processed\t1\nNumber of records successful\t1';
  expect((await send({ processingReport: incomplete })).code).toBe(202);
  await service.processPendingReports();
  expect(await command()).toMatchObject({ status: 'FAILED', errorMessage: expect.stringMatching(/review/i) });
  expect((await repository.findById(submissionId)).result.processingReport).toBe(incomplete);
  expect(shipment.updateMarketplaceConfirmation).not.toHaveBeenCalled();
});
