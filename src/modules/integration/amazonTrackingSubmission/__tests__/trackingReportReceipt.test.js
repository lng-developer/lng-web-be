const mongoose = require('mongoose');
const { createHash } = require('crypto');
const { MongoMemoryServer } = require('mongodb-memory-server');
const controller = require('../controllers/amazonTrackingSubmission.controller');
const service = require('../services/amazonTrackingSubmission.service');
const repository = require('../repositories/amazonTrackingSubmission.repository');
const shipment = require('../../../shipment/public');
const media = require('../../../media/public');

jest.mock('../../../shipment/public', () => ({ updateMarketplaceConfirmation: jest.fn() }));
jest.mock('../../../media/public', () => ({ storeTrackingReport: jest.fn(), readTrackingReport: jest.fn() }));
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
  const objects = new Map();
  media.storeTrackingReport.mockReset().mockImplementation(async (id, sha, body) => objects.set(id + sha, Buffer.from(body)));
  media.readTrackingReport.mockReset().mockImplementation(async (id, file) => objects.get(id + file.sha256));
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
    await controller.receiveReport({
      auth: { tokenType: 'EXTENSION', extensionTokenId },
      params: { commandId: String(commandId), submissionId: String(submissionId) },
      body: { leaseToken: token, clientId, label: 'agent', amazonBatchId: result.amazonBatchId || amazonBatchId },
      file: { originalname: 'report.txt', buffer: Buffer.from(result.processingReport ?? report) },
    }, res);
    return res;
  }
  return { send, a, b, submissionId, submissions, objects, commandId, extensionTokenId, clientId, leaseToken,
    command: () => commands.findOne({ _id: commandId }) };
}

test('multipart preserves Amazon file bytes and returns only a receipt', async () => {
  const { commandId, submissionId, extensionTokenId, clientId, leaseToken, objects } = await fixture();
  const express = require('express');
  const auth = require('../../../auth/public');
  const pass = (_req, _res, next) => next();
  const authenticate = jest.spyOn(auth, 'authenticate').mockImplementation((req, _res, next) => {
    req.auth = { tokenType: 'EXTENSION', extensionTokenId };
    next();
  });
  const authorize = jest.spyOn(auth, 'authorizeAnyPermission').mockReturnValue(pass);
  const app = express();
  const bytes = Buffer.from('\ufeff' + report.replaceAll('\n', '\r\n'));
  try {
    app.use(require('../../extensionCommand/routes/extensionCommand.routes'));
    const response = await require('supertest')(app)
      .post(`/agent/commands/${commandId}/tracking-submissions/${submissionId}/report`)
      .field({ clientId, leaseToken, label: 'agent', amazonBatchId: '56723020808' })
      .attach('file', bytes, 'report.txt').timeout(5000).expect(202);
    expect(response.body.data).toEqual({ status: 'REPORT_RECEIVED', amazonBatchId: '56723020808' });
  } finally {
    authenticate.mockRestore();
    authorize.mockRestore();
  }
  expect([...objects.values()]).toEqual([bytes]);
  await service.processPendingReports();
  expect(shipment.updateMarketplaceConfirmation).toHaveBeenCalledTimes(2);
});

test('receipt is durable before parsing, duplicate deliveries and concurrent workers are safe', async () => {
  const { send, a, b, submissionId, commandId, command, objects } = await fixture();
  const receipts = await Promise.all([send(), send()]);
  for (const res of receipts) {
    expect(res.code).toBe(202);
    expect(res.data).toEqual({ status: 'REPORT_RECEIVED', amazonBatchId: '56723020808' });
  }
  expect(await repository.findById(submissionId)).toMatchObject({
    status: 'WAITING_AMAZON', reportJob: { nextAttemptAt: expect.any(Date) },
    reportFile: { sha256: createHash('sha256').update(report).digest('hex'), size: Buffer.byteLength(report) },
  });
  expect([...objects.values()]).toEqual([Buffer.from(report)]);
  expect(media.readTrackingReport).not.toHaveBeenCalled();
  expect(shipment.updateMarketplaceConfirmation).not.toHaveBeenCalled();
  await expect(repository.updateById(submissionId, { amazonBatchId: 'stale' })).resolves.toBeNull();
  await expect(send({ processingReport: 'different report' })).rejects.toMatchObject({ statusCode: 409 });
  await Promise.all([service.processPendingReports(), service.processPendingReports()]);
  expect(shipment.updateMarketplaceConfirmation).toHaveBeenCalledTimes(2);
  expect(shipment.updateMarketplaceConfirmation).toHaveBeenCalledWith([a], expect.objectContaining({ status: 'CONFIRMED' }));
  expect(shipment.updateMarketplaceConfirmation).toHaveBeenCalledWith([b], expect.objectContaining({ status: 'FAILED' }));
  expect(await command()).toMatchObject({ status: 'PARTIAL_FAILED', result: { importedCount: 1, failedCount: 1 } });
  const done = await repository.findById(submissionId);
  expect(JSON.stringify(done)).not.toContain('Number of records processed');
  expect((await service.getCommandTrackingResult(commandId, { system: true })).rows.map(r => r.status))
    .toEqual(['CONFIRMED', 'FAILED']);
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
  expect(interrupted.result.processingReport).toBeFalsy();
  expect(interrupted.reportFile.sha256).toBeTruthy();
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
  expect((await service.getSubmission(submissionId, { system: true })).result.processingReport).toBe(incomplete);
  expect(shipment.updateMarketplaceConfirmation).not.toHaveBeenCalled();
});

test('storage failure never acknowledges receipt and a corrupt read never changes shipments', async () => {
  const { send, submissionId, submissions } = await fixture();
  media.storeTrackingReport.mockRejectedValueOnce(new Error('write failed'));
  await expect(send()).rejects.toThrow('write failed');
  expect((await repository.findById(submissionId)).reportFile).toBeUndefined();
  expect((await send()).code).toBe(202);
  media.readTrackingReport.mockResolvedValueOnce(Buffer.from('damaged'));
  await expect(service.processPendingReports()).rejects.toThrow(/checksum/i);
  expect(shipment.updateMarketplaceConfirmation).not.toHaveBeenCalled();
  await submissions.updateOne({ _id: submissionId }, { $set: { 'reportJob.nextAttemptAt': new Date(0) } });
  await service.processPendingReports();
  expect(shipment.updateMarketplaceConfirmation).toHaveBeenCalledTimes(2);
});
