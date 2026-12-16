const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const mongoose = require('mongoose');
const { MongoMemoryServer } = require('mongodb-memory-server');

jest.mock('../../src/modules/media/public', () => ({ storeAsset: jest.fn(), withAssetLocalReadFile: jest.fn() }));
jest.mock('../../src/modules/order/public', () => ({ findItemByFinanceIdentity: jest.fn(), findByExternalIdentity: jest.fn() }));
jest.mock('../../src/modules/audit/public', () => ({ record: jest.fn() }));

const media = require('../../src/modules/media/public');
const order = require('../../src/modules/order/public');
const ledger = require('../../src/modules/finance/models/marketplaceSettlementLedgerLine.model');
const settlement = require('../../src/modules/finance/models/marketplaceSettlement.model');
const fees = require('../../src/modules/finance/models/marketplaceFeeLine.model');
const batchModel = require('../../src/modules/finance/models/financeImportBatch.model');
const finance = require('../../src/modules/finance/services/financeImport.service');
const { getSettlement, listSettlements } = require('../../src/modules/finance/services/financeSettlement.service');
const { getCashFlow } = require('../../src/modules/finance/repositories/financeCashFlow.repository');
const { rewriteLedgerEvidence } = require('../../src/modules/finance/services/ledgerEvidenceRewrite.service');
const { getCashFlow: cashFlowDto } = require('../../src/modules/finance/services/financeCashFlow.service');
const ads = require('../../src/modules/finance/models/adsSpendDaily.model');
const { listImportedDataQuerySchema, listImportBatchesQuerySchema, listSettlementsQuerySchema } =
  require('../../src/modules/finance/validators/financeSnapshot.validator');
const { listCashFlowQuerySchema } = require('../../src/modules/finance/validators/financeCashFlow.validator');

afterEach(() => jest.restoreAllMocks());

test.each([listImportedDataQuerySchema, listImportBatchesQuerySchema, listSettlementsQuerySchema, listCashFlowQuerySchema])(
  'finance queries retain supported time zones and reject unknown zones %#', schema => {
    expect(schema.validate({ timeZone: 'America/Los_Angeles' }).error).toBeUndefined();
    expect(schema.validate({ timeZone: 'Asia/Ho_Chi_Minh' }).value.timeZone).toBe('Asia/Ho_Chi_Minh');
    expect(schema.validate({ timeZone: 'Europe/London' }).error).toBeDefined();
  },
);

test('distinguishes calendar dates from midnight timestamps in imported rows, settlements, ads and cash flow', async () => {
  const mongo = await MongoMemoryServer.create();
  try {
    await mongoose.connect(mongo.getUri('finance_calendar_dates'));
    const auth = { permissions: ['FINANCE:READ'] };
    const shopId = new mongoose.Types.ObjectId();
    const day = { shopId, timeZone: 'America/Los_Angeles',
      dateFrom: new Date('2026-03-08T08:00:00Z'), dateTo: new Date('2026-03-09T06:59:59.999Z') };
    const timestamp = new Date('2026-03-08T00:00:00Z');
    const next = new Date('2026-03-09T00:00:00Z');
    const tx = { shopId, postedAt: timestamp, ledgerCategory: 'TRANSACTION', currency: 'USD' };
    await ledger.collection.insertMany([
      { ...tx, amount: 1, rawReference: { raw: { 'date/time': 'Mar 8, 2026' } } },
      { ...tx, amount: 2, rawReference: { raw: { 'date/time': '3/8/2026' } } },
      { ...tx, amount: 4, rawReference: { raw: { 'date/time': timestamp.toISOString() } } },
      { ...tx, amount: 8, rawReference: { sourceRowHash: 'legacy' } },
      { ...tx, amount: 16, postedAt: next, rawReference: { raw: { 'date/time': '2026-03-09' } } },
      { ...tx, amount: 32, postedAt: next, rawReference: { raw: { 'posted-date': '2026-03-09', 'posted-date-time': next.toISOString() } } },
    ]);
    const result = await finance.listImportedData('transactions', day, auth);
    expect(result.total).toBe(3);
    expect(result.items.map(item => item.amount)).toEqual([32, 2, 1]);
    expect(result.items[0]).not.toHaveProperty('postedDate');
    expect(result.items[1]).toMatchObject({ postedAt: timestamp, postedDate: '2026-03-08' });
    const vn = await finance.listImportedData('transactions', { shopId, timeZone: 'Asia/Ho_Chi_Minh',
      dateFrom: new Date('2026-03-07T17:00:00Z'), dateTo: new Date('2026-03-08T16:59:59.999Z') }, auth);
    expect(vn.items.map(item => item.amount)).toEqual([8, 4, 2, 1]);
    expect(vn.items[0]).not.toHaveProperty('postedDate');
    expect(vn.items[1]).not.toHaveProperty('postedDate');
    await batchModel.collection.insertMany([{ shopId, createdAt: timestamp }, { shopId, createdAt: next }]);
    expect((await finance.listImportBatches(day, auth)).items).toMatchObject([{ createdAt: next }]);
    const midday = new Date('2026-03-08T12:00:00Z');
    await ads.collection.insertMany([timestamp, midday, next].map(reportDate => ({ shopId, reportDate })));
    expect((await finance.listImportedData('ads', day, auth)).items.map(row => row.reportDate)).toEqual([midday, timestamp]);
    await settlement.collection.insertOne({ shopId, settlementId: 'test', depositAt: timestamp, totalAmount: 345,
      currency: 'USD', rawReference: { raw: { 'deposit-date': '2026-03-08' } } });
    expect((await listSettlements(day, auth)).items).toMatchObject([{ depositDate: '2026-03-08' }]);
    const flow = await cashFlowDto(day, auth);
    expect(flow.summaryByCurrency).toMatchObject([{ transactionNetAmount: 35, settlementPayoutAmount: 345 }]);
    expect(flow.items[0]).not.toHaveProperty('occurredDate');
    expect(flow.items[1]).toMatchObject({ occurredDate: '2026-03-08', occurredAt: timestamp });
  } finally {
    await mongoose.disconnect();
    await mongo.stop();
  }
});

test('preserves money, settlement links and raw evidence through rewrite, reprocess and restore', async () => {
  const mongo = await MongoMemoryServer.create();
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'ledger-evidence-'));
  const env = { ...process.env, FINANCE_LEDGER_SOURCE_REFERENCE_WRITE: 'false' };
  jest.replaceProperty(process, 'env', env);
  const sourceFiles = new Map();
  const id = () => new mongoose.Types.ObjectId();
  try {
    await mongoose.connect(mongo.getUri('lng_web_be_develop'));
    await Promise.all([ledger.init(), fees.init(), settlement.init()]);
    media.storeAsset.mockImplementation(async ({ stream }) => {
      const assetId = id();
      const storedFile = path.join(directory, String(assetId));
      await fs.copyFile(stream.path, storedFile);
      stream.destroy();
      sourceFiles.set(String(assetId), storedFile);
      return { _id: assetId };
    });
    media.withAssetLocalReadFile.mockImplementation(async (assetId, callback) => callback({
      mediaAsset: { _id: assetId, provider: 'wasabi', uploadStatus: 'READY' }, localPath: sourceFiles.get(String(assetId)),
    }));
    const shopId = String(id());
    const orderId = id();
    const orderItemId = id();
    order.findItemByFinanceIdentity.mockImplementation(async ({ sku }) => sku === 'LINKED' ? { _id: orderItemId, orderId } : null);
    order.findByExternalIdentity.mockResolvedValue(null);

    const transactionPath = path.join(directory, 'transactions.csv');
    const settlementPath = path.join(directory, 'settlement.txt');
    await fs.writeFile(transactionPath, [
      'date/time,settlement id,type,order id,sku,description,total,selling fees',
      '2026-11-29,settlement-1,Order,114-1,TX-1,Print product from the November report,12.34,-1.25',
    ].join('\n'));
    await fs.writeFile(settlementPath, [
      'settlement-id\tsettlement-start-date\tsettlement-end-date\ttotal-amount\tcurrency\ttransaction-type\torder-id\tsku\tamount-type\tamount-description\tamount\tadjustment-id\tposted-date',
      'settlement-1\t2026-11-29\t2026-11-30\t5.10\tUSD\t\t\t\t\t\t\t\t',
      'settlement-1\t\t\t\tUSD\tOrder\t114-2\tLINKED\tItemPrice\tPrincipal\t6.10\t\t2026-11-29',
      'settlement-1\t\t\t\tUSD\tAdjustment\t\t\tAdjustment\tCorrection\t-1.00\tADJUSTMENT-1\t2026-11-30',
    ].join('\n'));
    const auth = { permissions: ['FINANCE:READ', 'FINANCE:WRITE'] };
    const scope = { shopId, salesChannelCode: 'AMAZON', marketplaceCode: 'US', dryRun: false };
    const tx = await finance.importTransactionsFromFile(transactionPath, { ...scope, sourceRef: 'transactions.csv' }, auth);
    const settlementBatch = await finance.importSettlementsFromFile(settlementPath, { ...scope, sourceRef: 'settlement.txt' }, auth);
    expect([tx.status, settlementBatch.status]).toEqual(['COMPLETED', 'COMPLETED']);
    const settlementId = (await settlement.findOne({ settlementId: 'settlement-1' }).lean())._id;
    const money = async () => ({
      settlement: await getSettlement(settlementId, { linkState: 'ALL' }, auth),
      unlinked: await getSettlement(settlementId, { linkState: 'UNLINKED' }, auth),
      cashFlow: await getCashFlow({ shopId }),
      ledger: await ledger.find({}).sort({ _id: 1 }).select('_id amount currency orderId orderItemId').lean(),
    });
    const baseline = await money();
    expect(baseline.settlement.settlement).toMatchObject({ periodStartDate: '2026-11-29', periodEndDate: '2026-11-30' });
    expect(baseline.settlement.ledger.items.map(item => item.postedDate)).toEqual(['2026-11-30', '2026-11-29']);
    expect(baseline.ledger.map(({ amount }) => amount)).toEqual([1234, 610, -100]);
    const stats = () => mongoose.connection.db.command({ collStats: ledger.collection.name });
    const before = await stats();
    expect(await rewriteLedgerEvidence()).toMatchObject({ verifiedBatches: 2, eligible: 2, keptInline: 1, written: 0 });
    expect(await rewriteLedgerEvidence({ dryRun: false })).toMatchObject({ eligible: 2, written: 2, conflicts: 0 });
    expect(await money()).toEqual(baseline);
    expect((await stats()).size).toBeLessThan(before.size);
    expect(await rewriteLedgerEvidence({ dryRun: false })).toMatchObject({ written: 0 });
    expect((await fees.findOne().lean()).rawReference).toHaveProperty('raw.total', '12.34');
    expect((await ledger.findOne({ amount: -100 }).lean()).rawReference.raw['adjustment-id']).toBe('ADJUSTMENT-1');
    expect(await rewriteLedgerEvidence({ restore: true, dryRun: false })).toMatchObject({ written: 2, mismatch: 0 });
    expect((await stats()).size).toBe(before.size);
    expect(await money()).toEqual(baseline);

    env.FINANCE_LEDGER_SOURCE_REFERENCE_WRITE = 'true';
    const replay = await finance.retryImportBatch(tx.importBatchId, auth);
    await finance.retryImportBatch(tx.importBatchId, auth);
    await finance.retryImportBatch(settlementBatch.importBatchId, auth);
    const saved = await ledger.findOne({ amount: 1234 }).lean();
    expect(saved.rawReference).toHaveProperty('sourceRowHash');
    const timeZone = 'America/Los_Angeles';
    const day = { timeZone, dateFrom: new Date('2026-11-29T08:00:00Z'), dateTo: new Date('2026-11-30T07:59:59.999Z') };
    const detail = await getSettlement(settlementId, day, auth);
    expect(detail.ledger.summary).toMatchObject({ lineCount: 1, netAmount: 610 });
    expect(detail.ledger.items[0]).toMatchObject({ postedDate: '2026-11-29' });
    const imported = await finance.listImportedData('transactions', { ...day, importBatchId: saved.importBatchId }, auth);
    expect(imported.items).toMatchObject([{ amount: 1234, postedDate: '2026-11-29' }]);
    expect(imported.items[0]).not.toHaveProperty('rawReference');
    const flow = await getCashFlow({ ...day, shopId });
    expect(flow.items.map(row => row.occurredDate)).toEqual(Array(3).fill('2026-11-29'));
    expect(flow.summaryByCurrency[0]).toMatchObject({ transactionNetAmount: 1234, feeAmount: -125 });
    expect(saved.rawReference).not.toHaveProperty('raw');
    expect(String(saved.importBatchId)).not.toBe(replay.importBatchId);
    expect(await ledger.countDocuments()).toBe(3);
    expect((await money()).ledger).toEqual(baseline.ledger);

    const correctedPath = path.join(directory, 'correction.csv');
    await fs.writeFile(correctedPath, (await fs.readFile(transactionPath, 'utf8')).replace('12.34', '13.34'));
    const corrected = await finance.importTransactionsFromFile(correctedPath, { ...scope, sourceRef: 'correction.csv' }, auth);
    const correctedRow = await ledger.findById(saved._id).lean();
    expect(correctedRow.amount).toBe(1334);
    expect(String(correctedRow.importBatchId)).toBe(corrected.importBatchId);
    expect(correctedRow.rawReference).toHaveProperty('sourceRowHash');
    expect(await ledger.countDocuments()).toBe(3);

    const originalBatch = await batchModel.findById(tx.importBatchId).lean();
    await fs.writeFile(sourceFiles.get(String(originalBatch.sourceAssetId)), await fs.readFile(correctedPath));
    await expect(finance.retryImportBatch(tx.importBatchId, auth)).rejects.toThrow(/checksum mismatch/i);
    expect(await ledger.findById(saved._id).lean()).toEqual(correctedRow);

    env.FINANCE_LEDGER_SOURCE_REFERENCE_WRITE = 'false';
    expect(await rewriteLedgerEvidence({ restore: true, dryRun: false })).toMatchObject({ written: 2, mismatch: 0 });
    expect((await ledger.findById(saved._id).lean()).rawReference).toHaveProperty('raw.total', '13.34');

    const header = 'date/time,settlement id,type,order id,sku,description,total,selling fees';
    const first = '2026-11-29,settlement-2,Order,114-3,TX-2,First item,12.34,-1.25';
    const second = '2026-11-29,settlement-2,Order,114-4,TX-3,Second item,13.45,-1.50';
    const reorderedContext = { ...scope, sourceRef: 'reordered.csv' };
    await fs.writeFile(transactionPath, [header, first, second].join('\n'));
    const original = await finance.importTransactionsFromFile(transactionPath, reorderedContext, auth);
    expect(original.status).toBe('COMPLETED');
    const reorderFilter = { sourceRef: reorderedContext.sourceRef };
    // Seed the positional keys written by previous versions before swapping the CSV rows.
    const legacyKey = { $rename: { 'rawReference.sourceRowKey': 'rawReference.importKey' } };
    await ledger.updateMany(reorderFilter, legacyKey);
    await fees.updateMany(reorderFilter, legacyKey);

    env.FINANCE_LEDGER_SOURCE_REFERENCE_WRITE = 'true';
    await fs.writeFile(transactionPath, [header, second, first].join('\n'));
    const reordered = await finance.importTransactionsFromFile(transactionPath, reorderedContext, auth);
    expect(reordered).toMatchObject({ status: 'COMPLETED', errors: [] });
    const lines = await ledger.find(reorderFilter).sort({ sku: 1 }).lean();
    expect(lines.map(line => line.rawReference.sourceRowKey)).toEqual(['transaction:3', 'transaction:2']);
    expect(lines.map(line => line.amount)).toEqual([1234, 1345]);
    const feeLines = await fees.find(reorderFilter).sort({ sku: 1 }).lean();
    expect(feeLines.map(line => line.totalFeeAmount)).toEqual([125, 150]);
    expect(feeLines.map(line => line.rawReference.sourceRowKey)).toEqual(['transaction:3:SELLING_FEES', 'transaction:2:SELLING_FEES']);
    expect(await rewriteLedgerEvidence({ batchIds: [reordered.importBatchId], restore: true, dryRun: false }))
      .toMatchObject({ written: 2, mismatch: 0 });
  } finally {
    await mongoose.disconnect();
    await mongo.stop();
    await fs.rm(directory, { recursive: true, force: true });
  }
});
