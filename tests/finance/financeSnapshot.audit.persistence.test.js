const mongoose = require('mongoose');
const { MongoMemoryReplSet } = require('mongodb-memory-server');

jest.mock('../../src/modules/order/public', () => ({
  findById: jest.fn(),
  findItemById: jest.fn(),
  listItemsByOrder: jest.fn(),
  pageFinanceItems: jest.fn().mockResolvedValue([]),
  findItemsByIds: jest.fn().mockResolvedValue([]),
}));
jest.mock('../../src/modules/mapping/public', () => ({
  getFulfillmentPlanForOrderItem: jest.fn(),
}));
jest.mock('../../src/modules/shipment/public', () => ({
  getShipmentByOrderItem: jest.fn(),
}));
jest.mock('../../src/modules/auth/public', () => ({
  canAccessScope: jest.fn(),
}));
jest.mock('../../src/modules/hr/public', () => ({
  getEmployeeProfileByEmployeeCode: jest.fn(),
}));
jest.mock('../../src/modules/organization/public', () => ({
  listAccountOrganizationSummaries: jest.fn(),
}));
jest.mock('../../src/modules/finance/repositories/financeImport.repository', () => ({
  markImportBatchRecalculationCompleted: jest.fn(),
  sumFeesByOrderItem: jest.fn(),
  hasAllocatedFeesByOrderItem: jest.fn(),
  sumRefundsByOrderItem: jest.fn(),
}));

const AuditEvent = require('../../src/modules/audit/models/auditEvent.model');
const FinanceSnapshot = require('../../src/modules/finance/models/financeSnapshot.model');
const auditPublic = require('../../src/modules/audit/public');
const orderPublic = require('../../src/modules/order/public');
const mappingPublic = require('../../src/modules/mapping/public');
const shipmentPublic = require('../../src/modules/shipment/public');
const { selectCostRate, getBurgerprintsShipping } = require('../../src/modules/vendor/public');
const authPublic = require('../../src/modules/auth/public');
const hrPublic = require('../../src/modules/hr/public');
const financeImportRepository = require('../../src/modules/finance/repositories/financeImport.repository');
const service = require('../../src/modules/finance/services/financeSnapshot.service');

const requests = require('../../src/modules/finance/repositories/financeRecalculationRequest.repository');
const snapshotRepository = require('../../src/modules/finance/repositories/financeSnapshot.repository');

let database;
jest.setTimeout(120000);

describe('finance snapshot audit transaction', () => {
  beforeAll(async () => {
    database = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
    await mongoose.connect(database.getUri('lng_web_be_finance_audit_test'));
    await Promise.all([FinanceSnapshot.init(), AuditEvent.init()]);
  });

  afterAll(async () => {
    await mongoose.disconnect();
    await database.stop();
  });

  afterEach(async () => {
    jest.restoreAllMocks();
    await Promise.all([FinanceSnapshot.deleteMany({}), AuditEvent.deleteMany({})]);
  });

  test('packs history without changing historical shipping fees, CSV, or recalculation history', async () => {
    const env = { ...process.env, FINANCE_SNAPSHOT_HISTORY_PACKED_WRITE: 'false' };
    jest.replaceProperty(process, 'env', env);
    const id = () => new mongoose.Types.ObjectId();
    const rateChange = new Date('2026-04-01');
    const rateCard = { currency: 'USD', costRateHistory: [
      { version: 1, effectiveFrom: new Date('2026-01-01'), effectiveTo: new Date(rateChange - 1), baseCostAmount: 750,
        shippingRates: [{ countryCode: 'US', method: 'standard', economyAmount: 450, additionalAmount: 125 }] },
      { version: 2, effectiveFrom: rateChange, effectiveTo: null, baseCostAmount: 875,
        shippingRates: [{ countryCode: 'US', method: 'standard', economyAmount: 675, additionalAmount: 150 }] },
    ] };
    const shopId = id();
    const items = [new Date(rateChange - 1), rateChange, rateChange].map((orderedAt, index) => ({
      _id: id(), orderId: id(), shopId, orderedAt, salesChannelCode: 'AMAZON', marketplaceCode: 'US',
      sku: `OLD-RATE-${index}`, price: { itemPriceAmount: 5000, currency: 'USD' },
    }));
    const itemIds = items.map((item) => String(item._id));
    const plans = items.map((item, index) => {
      if (index === 2) return null;
      const rate = selectCostRate(rateCard, item.orderedAt);
      const ship = getBurgerprintsShipping({ shippingAddress: { countryCode: 'US' }, shippingService: { level: 'standard' } }, rate);
      const quantity = index + 1;
      const lines = [
        { code: 'BASE_COST', amount: rate.baseCostAmount * quantity },
        { code: 'SHIPPING_ECONOMY', amount: ship.economyAmount },
        { code: 'SHIPPING_ADDITIONAL', amount: ship.additionalAmount * (quantity - 1) },
      ];
      return { id: id(), costEstimate: { currency: 'USD', costRateVersion: rate.version, costRateEffectiveFrom: rate.effectiveFrom,
        totalAmount: lines.reduce((sum, line) => sum + line.amount, 0), lines } };
    });
    orderPublic.findItemById.mockImplementation(async (itemId) => items[itemIds.indexOf(String(itemId))]);
    mappingPublic.getFulfillmentPlanForOrderItem.mockImplementation(async (itemId) => plans[itemIds.indexOf(String(itemId))]);
    shipmentPublic.getShipmentByOrderItem.mockResolvedValue(null);
    hrPublic.getEmployeeProfileByEmployeeCode.mockResolvedValue(null);
    financeImportRepository.sumFeesByOrderItem.mockResolvedValue(275);
    financeImportRepository.sumRefundsByOrderItem.mockResolvedValue(null);
    const auth = { permissions: ['FINANCE:READ', 'FINANCE:WRITE'] };
    for (const itemId of itemIds) {
      await service.recalculateOrderItem(itemId, auth);
      const calculated = await FinanceSnapshot.findOne({ orderItemId: itemId }).lean();
      await FinanceSnapshot.updateOne({ _id: calculated._id }, { $set: {
        calculationHistory: Array.from({ length: 20 }, (_, day) => ({
          ...calculated.calculationHistory[0], calculatedAt: new Date(Date.UTC(2026, 10, 25 - day)),
        })),
      } });
    }
    const read = () => service.listSnapshotsByOrderItemIds(itemIds, auth);
    const before = await read();
    const beforeCsv = await service.exportSnapshotsCsv({ shopId: String(shopId) }, auth);
    expect(before.map(({ cost, revenue }) => [cost.totalCostAmount, revenue.feeAmount])).toEqual([[1200, 275], [2575, 275], [null, 275]]);
    const stats = () => mongoose.connection.db.command({ collStats: FinanceSnapshot.collection.name });
    const originalSize = (await stats()).size;
    expect(await snapshotRepository.rewriteCalculationHistory({ mode: 'pack' })).toMatchObject({ eligible: 3, written: 0 });
    expect(await snapshotRepository.rewriteCalculationHistory({ mode: 'pack', limit: 1, dryRun: false })).toMatchObject({ written: 1 });
    expect(await read()).toEqual(before);
    expect(await snapshotRepository.rewriteCalculationHistory({ mode: 'pack', dryRun: false })).toMatchObject({ written: 2 });
    expect(await read()).toEqual(before);
    expect(await service.exportSnapshotsCsv({ shopId: String(shopId) }, auth)).toEqual(beforeCsv);
    expect((await stats()).size).toBeLessThan(originalSize);
    expect(await snapshotRepository.rewriteCalculationHistory({ mode: 'pack', dryRun: false })).toMatchObject({ written: 0 });
    expect(await snapshotRepository.rewriteCalculationHistory({ mode: 'inline', dryRun: false })).toMatchObject({ written: 3 });
    expect(await read()).toEqual(before);
    expect((await stats()).size).toBe(originalSize);

    env.FINANCE_SNAPSHOT_HISTORY_PACKED_WRITE = 'true';
    for (const itemId of itemIds) await service.recalculateOrderItem(itemId, auth);
    const recalculated = await read();
    expect(await FinanceSnapshot.countDocuments({ _packedBson: { $exists: true }, calculationHistory: { $exists: false } })).toBe(3);
    for (const [index, snapshot] of recalculated.entries()) {
      expect(snapshot.cost).toEqual(before[index].cost);
      expect(snapshot.revenue).toEqual(before[index].revenue);
      expect(snapshot.calculationHistory).toHaveLength(20);
      expect(snapshot.calculationHistory.slice(1)).toEqual(before[index].calculationHistory.slice(0, 19));
    }

    const invoice = await service.updateActualVendorCost(itemIds[0], {
      vendorBaseCostAmount: 760, shippingAmount: 450, totalAmount: 1210, currency: 'USD', source: 'BURGERPRINTS',
      allocation: { vendorOrderId: 'BUNDLE-1', method: 'ESTIMATE_WEIGHTED' },
    });
    expect(invoice.actualVendorCost).toMatchObject({ totalAmount: 1210, shippingAmount: 450,
      allocation: { vendorOrderId: 'BUNDLE-1' } });
    expect(invoice.calculationHistory.slice(1)).toEqual(recalculated[0].calculationHistory.slice(0, 19));

    const persisted = await snapshotRepository.findByOrderItem(itemIds[0]);
    const { _id, orderItemId, ...payload } = persisted;
    const newItemId = id();
    await snapshotRepository.upsertByOrderItem(newItemId, { ...payload, orderItemId: newItemId });
    const raw = await FinanceSnapshot.findOne({ orderItemId: newItemId }).lean();
    expect(raw).toHaveProperty('_packedBson');
    expect(raw).not.toHaveProperty('calculationHistory');

    const rollbackHistory = JSON.parse(JSON.stringify(before[0].calculationHistory));
    expect(await snapshotRepository.compareAndSetCanonical(_id, persisted.updatedAt, { calculationHistory: rollbackHistory }))
      .toMatchObject({ modifiedCount: 1 });
    expect((await read())[0].calculationHistory).toEqual(before[0].calculationHistory);
    await expect(snapshotRepository.upsertByOrderItem(orderItemId, { calculationHistory: [
      { ...rollbackHistory[0], snapshotStatus: 'INVALID_STATUS' }, ...rollbackHistory.slice(1),
    ] })).rejects.toThrow(/snapshotStatus/);
  });

  test('rolls back the snapshot when its audit write fails', async () => {
    const orderId = new mongoose.Types.ObjectId();
    const orderItemId = new mongoose.Types.ObjectId();
    const shopId = new mongoose.Types.ObjectId();
    orderPublic.findItemById.mockResolvedValue({
      _id: orderItemId,
      orderId,
      shopId,
      salesChannelCode: 'AMAZON',
      marketplaceCode: 'AMAZON_US',
      sku: 'SKU-1',
      price: { itemPriceAmount: 5000, currency: 'USD' },
    });
    mappingPublic.getFulfillmentPlanForOrderItem.mockResolvedValue({
      id: new mongoose.Types.ObjectId(),
      costEstimate: { totalAmount: 2000, lines: [{ code: 'BASE_COST', amount: 2000 }] },
    });
    shipmentPublic.getShipmentByOrderItem.mockResolvedValue(null);
    authPublic.canAccessScope.mockReturnValue(true);
    hrPublic.getEmployeeProfileByEmployeeCode.mockResolvedValue(null);
    financeImportRepository.sumFeesByOrderItem.mockResolvedValue(null);
    financeImportRepository.sumRefundsByOrderItem.mockResolvedValue(null);
    jest.spyOn(auditPublic, 'record').mockRejectedValueOnce(new Error('audit unavailable'));

    await expect(service.recalculateOrderItem(String(orderItemId), {
      permissions: ['FINANCE:WRITE'],
    })).rejects.toThrow('audit unavailable');

    await expect(FinanceSnapshot.countDocuments({ orderItemId })).resolves.toBe(0);
    await expect(AuditEvent.countDocuments({})).resolves.toBe(0);
  });

  test('records unchanged automatic calculations on the batch and audits changes and manual runs', async () => {
    const orderId = new mongoose.Types.ObjectId();
    const orderItemId = String(new mongoose.Types.ObjectId());
    const batchId = String(new mongoose.Types.ObjectId());
    const item = {
      _id: orderItemId,
      orderId,
      shopId: new mongoose.Types.ObjectId(),
      salesChannelCode: 'AMAZON',
      marketplaceCode: 'AMAZON_US',
      sku: 'SKU-1',
      price: { itemPriceAmount: 5000, currency: 'USD' },
    };
    orderPublic.findItemById.mockResolvedValue(item);
    mappingPublic.getFulfillmentPlanForOrderItem.mockResolvedValue({
      id: String(new mongoose.Types.ObjectId()),
      costEstimate: { currency: 'USD', totalAmount: 2000, lines: [{ code: 'BASE_COST', amount: 2000 }] },
    });
    shipmentPublic.getShipmentByOrderItem.mockResolvedValue(null);
    financeImportRepository.sumFeesByOrderItem.mockResolvedValue(null);
    financeImportRepository.sumRefundsByOrderItem.mockResolvedValue(null);
    financeImportRepository.markImportBatchRecalculationCompleted.mockResolvedValue({ _id: batchId });
    const auditSpy = jest.spyOn(auditPublic, 'record');
    const runBatch = async () => {
      await requests.request({ orderItemId, importBatchId: batchId, reason: 'IMPORT' });
      await service.processRecalculationRequest(orderItemId);
    };

    await runBatch();
    expect(auditSpy).toHaveBeenCalledTimes(1);
    const firstSnapshot = await FinanceSnapshot.findOne({ orderItemId }).lean();
    const write = jest.spyOn(FinanceSnapshot, 'findOneAndUpdate');
    await runBatch();
    expect(auditSpy).toHaveBeenCalledTimes(1);
    expect(write).not.toHaveBeenCalled();
    await expect(FinanceSnapshot.findOne({ orderItemId }).lean()).resolves.toEqual(firstSnapshot);
    expect(financeImportRepository.markImportBatchRecalculationCompleted).toHaveBeenCalledWith(batchId, orderItemId, expect.objectContaining({ session: expect.anything() }));

    await service.processLegacyRecalculationJob(orderItemId, batchId);
    expect(auditSpy).toHaveBeenCalledTimes(1);

    await requests.request({ orderItemId, reason: 'FULFILLMENT_PLAN_UPDATED' });
    await service.processRecalculationRequest(orderItemId);
    await service.recalculateOrderItem(orderItemId, { system: true, source: 'MAPPING' });
    expect(write).not.toHaveBeenCalled();
    expect(auditSpy).toHaveBeenCalledTimes(1);

    const newPlanId = String(new mongoose.Types.ObjectId());
    mappingPublic.getFulfillmentPlanForOrderItem.mockResolvedValue({
      id: newPlanId,
      costEstimate: { currency: 'USD', totalAmount: 2000, lines: [{ code: 'BASE_COST', amount: 2000 }] },
    });
    await runBatch();
    expect(String((await FinanceSnapshot.findOne({ orderItemId }).lean()).fulfillmentPlanId)).toBe(newPlanId);
    expect(auditSpy).toHaveBeenCalledTimes(1);

    financeImportRepository.sumRefundsByOrderItem.mockResolvedValue(100);
    await runBatch();
    expect(auditSpy).toHaveBeenCalledTimes(2);
    expect(auditSpy.mock.calls[1][0].changes).toMatchObject({ refundAmount: { before: 0, after: 100 } });
    expect(write).toHaveBeenCalledTimes(2);
    await service.recalculateOrderItem(orderItemId, { system: true });
    expect(auditSpy).toHaveBeenCalledTimes(3);
    financeImportRepository.markImportBatchRecalculationCompleted.mockResolvedValueOnce(null);
    await runBatch();
    expect(auditSpy).toHaveBeenCalledTimes(4);
    expect(auditSpy.mock.calls[3][0].changes).toMatchObject({ batchProgress: { expected: 1, verified: 0 } });
  });

  test('rolls back the first order snapshot when the second item fails', async () => {
    const orderId = new mongoose.Types.ObjectId();
    const firstItemId = new mongoose.Types.ObjectId();
    const secondItemId = new mongoose.Types.ObjectId();
    const shopId = new mongoose.Types.ObjectId();
    const items = [firstItemId, secondItemId].map((_id) => ({
      _id,
      orderId,
      shopId,
      salesChannelCode: 'AMAZON',
      marketplaceCode: 'AMAZON_US',
      sku: `SKU-${_id}`,
      price: { itemPriceAmount: 5000, currency: 'USD' },
    }));
    orderPublic.listItemsByOrder.mockResolvedValue(items);
    orderPublic.findItemById.mockImplementation(async (id) => (
      items.find((item) => String(item._id) === String(id))
    ));
    mappingPublic.getFulfillmentPlanForOrderItem
      .mockResolvedValueOnce({
        id: new mongoose.Types.ObjectId(),
        costEstimate: { totalAmount: 2000, lines: [{ code: 'BASE_COST', amount: 2000 }] },
      })
      .mockRejectedValueOnce(new Error('second item failed'));
    shipmentPublic.getShipmentByOrderItem.mockResolvedValue(null);
    authPublic.canAccessScope.mockReturnValue(true);
    hrPublic.getEmployeeProfileByEmployeeCode.mockResolvedValue(null);
    financeImportRepository.sumFeesByOrderItem.mockResolvedValue(null);
    financeImportRepository.sumRefundsByOrderItem.mockResolvedValue(null);
    const auditSpy = jest.spyOn(auditPublic, 'record');

    await expect(service.recalculateOrder(String(orderId), {
      permissions: ['FINANCE:WRITE'],
    })).rejects.toThrow('second item failed');

    await expect(FinanceSnapshot.countDocuments({ orderId })).resolves.toBe(0);
    await expect(AuditEvent.countDocuments({})).resolves.toBe(0);
    expect(auditSpy).not.toHaveBeenCalled();
  });
});
