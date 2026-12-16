const mongoose = require('mongoose');
const { MongoMemoryServer } = require('mongodb-memory-server');
const VendorSubmission = require('../../../src/modules/vendorSubmission/models/vendorSubmission.model');
const repository = require('../../../src/modules/vendorSubmission/repositories/vendorSubmission.repository');

describe('vendorSubmission.repository', () => {
  test('allows only one Place claim and projects the unpaid amount until payment covers the full bundle', async () => {
    const mongo = await MongoMemoryServer.create();
    try {
      await mongoose.connect(mongo.getUri());
      const id = () => new mongoose.Types.ObjectId();
      const orderId = id();
      const shopId = id();
      const initial = await Promise.all([1, 2].map(() => repository.create({
        orderId, shopId, orderItemId: id(), productionTaskId: id(), provider: 'TWINKLPRINT',
        status: 'SUBMITTED', vendorExternalOrderId: 'TEST-1', payloadSnapshot: { vendorClientOrderId: 'TEST-1' },
        submittedResponse: null,
        vendorCostCheckedAt: new Date(),
        vendorCostNextCheckAt: new Date(Date.now() + 86400000),
        vendorCostAttempts: 3,
      })));
      expect((await repository.recordTwinklprintReadback(initial, 'New', 1100)).modifiedCount).toBe(2);
      const members = await repository.listCostBundle(initial[0]);
      const table = () => repository.findFulfillmentRecords(members.map(row => String(row._id)), { table: true });
      expect((await table()).map(row => row.submittedResponse)).toEqual([
        { awaitingPaymentAmount: 1100 }, { awaitingPaymentAmount: 1100 },
      ]);
      const claims = await Promise.all([1, 2].map(() => repository.claimTwinklprintPlace(members[0], new Date())));
      expect(claims.filter(Boolean)).toHaveLength(1);
      expect(await repository.finishTwinklprintPlace(members, null)).toBe(2);
      expect(await repository.claimTwinklprintPlace(members[0], new Date())).toBe(true);
      expect(await repository.finishTwinklprintPlace(members, 'Confirmed')).toBe(2);
      expect(await repository.claimTwinklprintPlace(members[0], new Date())).toBe(false);
      expect((await table()).every(row => !row.submittedResponse)).toBe(true);
      for (const row of await repository.listCostBundle(members[0])) {
        expect(row.submittedResponse).toEqual({ order_id: 'TEST-1', placed: true, status: 'Confirmed' });
        expect(row.vendorCostCheckedAt).toBeNull();
        expect(row.vendorCostAttempts).toBe(0);
      }
      const now = new Date();
      expect(await repository.listPendingVendorCosts(5, now, new Date(now.getTime() - 300000)))
        .toEqual([expect.objectContaining({ vendorExternalOrderId: 'TEST-1' })]);
      expect((await repository.recordTwinklprintReadback(members, 'New', 1100)).modifiedCount).toBe(0);
    } finally {
      await mongoose.disconnect();
      await mongo.stop();
    }
  }, 30000);

  test('stores packed snapshots but restores artwork and historical rates for retries', async () => {
    const mongo = await MongoMemoryServer.create();
    jest.replaceProperty(process, 'env', { ...process.env, VENDOR_SUBMISSION_PACKED_WRITE: 'true' });
    try {
      await mongoose.connect(mongo.getUri());
      const id = () => new mongoose.Types.ObjectId();
      const snapshot = {
        vendorClientOrderId: 'receipt-1',
        fileChecks: [{ outputVendorUrl: 'https://example.invalid/artwork', notes: 'artwork '.repeat(100) }],
        fulfillmentOrder: { details: 'fulfillment '.repeat(100) },
        vendorCostCenter: { baseCostAmount: 450, shippingRates: [{ effectiveFrom: new Date('2026-01-01'), amount: 230 }] },
      };
      const saved = await repository.create({
        orderId: id(), orderItemId: id(), shopId: id(), productionTaskId: id(),
        status: 'SUBMITTED', provider: 'BURGERPRINTS', vendorExternalOrderId: 'receipt-1', payloadSnapshot: snapshot,
      });
      const stored = await VendorSubmission.findById(saved._id).lean();
      expect(stored.payloadSnapshot.vendorClientOrderId).toBe('receipt-1');
      expect(stored.payloadSnapshot).not.toHaveProperty('fileChecks');
      expect(saved.payloadSnapshot).toEqual(snapshot);
      expect((await repository.listCostBundle(saved))[0].payloadSnapshot).toEqual(snapshot);
      expect((await repository.updateById(saved._id, { payloadSnapshot: { ...snapshot, vendorClientOrderId: 'receipt-2' } })).payloadSnapshot)
        .toEqual({ ...snapshot, vendorClientOrderId: 'receipt-2' });
    } finally {
      await mongoose.disconnect();
      await mongo.stop();
    }
  });
  test('Mongo allows only one external claim across overlapping single and bundled submissions', async () => {
    const mongo = await MongoMemoryServer.create();
    try {
      await mongoose.connect(mongo.getUri());
      const id = () => new mongoose.Types.ObjectId();
      const member = String(id());
      const rows = await VendorSubmission.create([0, 1].map(() => ({
        orderId: id(), orderItemId: id(), shopId: id(), productionTaskId: id(), status: 'READY',
      })));
      const claim = (row, members) => repository.claimReadyForSubmit(row._id, {
        provider: 'MERCHIZE', operationKey: String(row._id), claimedAt: new Date(), version: row.__v, taskIds: members,
      });
      const claims = await Promise.all([claim(rows[0], [member]), claim(rows[1], [String(id()), member])]);
      expect(claims.filter(Boolean)).toHaveLength(1);
      const winner = claims.find(Boolean);
      const loser = rows.find(row => String(row._id) !== String(winner._id));
      await repository.transitionStatus(winner._id, ['SUBMITTING'], { status: 'NEEDS_REVIEW' });
      expect(await claim(loser, [member])).toBeNull();
      await repository.transitionStatus(winner._id, ['NEEDS_REVIEW'], { status: 'SUBMITTED' });
      expect(await claim(loser, [member])).toBeNull();
    } finally {
      await mongoose.disconnect();
      await mongo.stop();
    }
  });

  test('stores code only under the original shop, receipt and compatible code', async () => {
    const lean=jest.fn().mockResolvedValue({vendorOrderCode:'RY-1'});
    jest.spyOn(VendorSubmission, 'findOneAndUpdate').mockReturnValue({lean});
    const session={};
    await repository.recordVendorOrderCode('submission', 'shop', 'receipt', 'RY-1', session);
    expect(VendorSubmission.findOneAndUpdate).toHaveBeenCalledWith(
      expect.objectContaining({shopId:'shop',provider:'MERCHIZE',vendorExternalOrderId:'receipt',$or:[{vendorOrderCode:null},{vendorOrderCode:'RY-1'}]}),
      expect.objectContaining({$set:expect.objectContaining({vendorOrderCode:'RY-1'})}),
      expect.objectContaining({session,runValidators:true}));
  });

  test('rematch prefers an active submission even if cancelled history was edited later', async () => {
    const active = { _id: 'active', status: 'SUBMITTED' };
    const lean = jest.fn().mockResolvedValueOnce(active);
    const findOne = jest.spyOn(VendorSubmission, 'findOne').mockReturnValue({ sort: () => ({ lean }) });

    await expect(repository.findByOrderItemId('item', { preferActive: true })).resolves.toEqual(active);
    expect(findOne).toHaveBeenCalledTimes(1);
    expect(findOne).toHaveBeenCalledWith({ orderItemId: 'item', status: { $ne: 'CANCELLED' } });
  });

  test('personal SKU scope intersects a forged item ID and denies an empty owner set', () => {
    expect(repository.buildFilter({ orderItemId: 'other', sellerOrderItemIds: ['own'] }))
      .toMatchObject({ orderItemId: 'other', $and: [{ orderItemId: { $in: ['own'] } }] });
    expect(repository.buildFilter({ sellerOrderItemIds: [] })).toMatchObject({ $and: [{ orderItemId: { $in: [] } }] });
  });
  afterEach(() => {
    jest.restoreAllMocks();
  });

  test('buildFilter supports operator-facing ids', () => {
    const filter = repository.buildFilter({
      id: '660000000000000000120001',
      externalOrderId: '112-1234567-1234567',
      vendorExternalOrderId: 'MZ-ORDER-1',
    });

    expect(String(filter._id)).toBe('660000000000000000120001');
    expect(filter['payloadSnapshot.orderItem.externalOrderId']).toEqual(/112-1234567-1234567/i);
    expect(filter.$and[0].$or).toEqual(expect.arrayContaining([{ vendorExternalOrderId: /MZ-ORDER-1/i }, { vendorOrderCode: /MZ-ORDER-1/i }]));
  });

  test('hides cancelled history from the default operator list while allowing an explicit status filter', () => {
    expect(repository.buildFilter({}).status).toEqual({ $ne: 'CANCELLED' });
    expect(repository.buildFilter({ status: 'CANCELLED' }).status).toBe('CANCELLED');
  });

  test('atomically increments the persisted mutation version on update', async () => {
    const submissionId = '660000000000000000120001';
    const lean = jest.fn().mockResolvedValue({ _id: submissionId, __v: 6 });
    jest.spyOn(VendorSubmission, 'findByIdAndUpdate').mockReturnValue({ lean });

    await repository.updateById(submissionId, { status: 'FAILED' });

    expect(VendorSubmission.findByIdAndUpdate).toHaveBeenCalledWith(
      submissionId,
      { $set: { status: 'FAILED' }, $inc: { __v: 1 } },
      { returnDocument: 'after', runValidators: true },
    );
  });

  test('claims only a ready submission for one submit operation', async () => {
    const submissionId = '660000000000000000120001';
    const claimedAt = new Date('2026-08-01T00:00:00.000Z');
    const lean = jest.fn().mockResolvedValue({ _id: submissionId, status: 'SUBMITTING' });
    jest.spyOn(VendorSubmission, 'findOneAndUpdate').mockReturnValue({ lean });

    jest.spyOn(VendorSubmission.collection, 'createIndex').mockResolvedValue('unique_live_dispatch_task');
    await repository.claimReadyForSubmit(submissionId, {
      provider: 'MERCHIZE', operationKey: `vendor-submission:${submissionId}`, claimedAt, taskIds: ['member'], version: 3,
    });

    expect(VendorSubmission.findOneAndUpdate).toHaveBeenCalledWith(
      { _id: submissionId, status: 'READY', __v: 3 },
      {
        $set: {
          status: 'SUBMITTING', provider: 'MERCHIZE',
          submitOperationKey: `vendor-submission:${submissionId}`, submitClaimedAt: claimedAt, dispatchTaskIds: ['member'],
        },
        $inc: { __v: 1, submitAttemptCount: 1 },
      },
      { returnDocument: 'after', runValidators: true },
    );
  });

  test('conditionally transitions only from allowed statuses', async () => {
    const lean = jest.fn().mockResolvedValue(null);
    jest.spyOn(VendorSubmission, 'findOneAndUpdate').mockReturnValue({ lean });

    await repository.transitionStatus('660000000000000000120001', ['SUBMITTING'], { status: 'SUBMITTED' });

    expect(VendorSubmission.findOneAndUpdate).toHaveBeenCalledWith(
      { _id: '660000000000000000120001', status: { $in: ['SUBMITTING'] } },
      { $set: { status: 'SUBMITTED' }, $inc: { __v: 1 } },
      { returnDocument: 'after', runValidators: true },
    );
  });

  test('lists latest submissions by production task ids through indexed find', async () => {
    const firstTaskId = '660000000000000000120002';
    const secondTaskId = '660000000000000000120003';
    const firstLatest = { _id: '660000000000000000120004', productionTaskId: firstTaskId, updatedAt: new Date('2026-08-02') };
    const firstOlder = { _id: '660000000000000000120005', productionTaskId: firstTaskId, updatedAt: new Date('2026-08-01') };
    const secondLatest = { _id: '660000000000000000120006', productionTaskId: secondTaskId, updatedAt: new Date('2026-08-02') };
    const lean = jest.fn().mockResolvedValue([firstLatest, firstOlder, secondLatest]);
    const select = jest.fn().mockReturnValue({ lean });
    const sort = jest.fn().mockReturnValue({ select });
    jest.spyOn(VendorSubmission, 'find').mockReturnValue({ sort });
    jest.spyOn(VendorSubmission, 'aggregate').mockResolvedValue([]);

    const result = await repository.listLatestByProductionTaskIds([firstTaskId, firstTaskId, secondTaskId]);

    expect(VendorSubmission.find).toHaveBeenCalledWith({
      productionTaskId: {
        $in: expect.arrayContaining([
          expect.objectContaining({ _bsontype: 'ObjectId' }),
        ]),
      },
    });
    expect(sort).toHaveBeenCalledWith({ productionTaskId: 1, updatedAt: -1, _id: -1 });
    expect(select).toHaveBeenCalledWith('_id productionTaskId status submittedAt failedAt failureReason updatedAt');
    expect(lean).toHaveBeenCalled();
    expect(VendorSubmission.aggregate).not.toHaveBeenCalled();
    expect(result).toEqual([firstLatest, secondLatest]);
  });

  test('treats a date-only upper bound as the end of that day', () => {
    expect(repository.buildFilter({ dateTo: '2026-08-01' })).toMatchObject({
      createdAt: { $lte: new Date('2026-08-01T23:59:59.999Z') },
    });
  });

  test('converts dateFrom and dateTo into Date instances for aggregation compatibility', () => {
    const filter = repository.buildFilter({
      dateFrom: '2026-11-14T17:00:00.000Z',
      dateTo: '2026-11-21T16:59:59.999Z',
    });
    expect(filter.createdAt.$gte).toEqual(new Date('2026-11-14T17:00:00.000Z'));
    expect(filter.createdAt.$lte).toEqual(new Date('2026-11-21T16:59:59.999Z'));
  });

  test('prioritizes tracking submissions that have never been checked, then the oldest check', async () => {
    const lean = jest.fn().mockResolvedValue([]);
    const select = jest.fn().mockReturnValue({ lean });
    const limit = jest.fn().mockReturnValue({ select });
    const sort = jest.fn().mockReturnValue({ limit });
    jest.spyOn(VendorSubmission, 'find').mockReturnValue({ sort });
    jest.spyOn(VendorSubmission, 'aggregate').mockResolvedValue([]);

    await repository.listSubmittedForTracking({ limit: 10 });

    expect(VendorSubmission.aggregate).toHaveBeenCalledWith(expect.arrayContaining([
      expect.objectContaining({ $lookup: expect.objectContaining({ from: 'shipments' }) }),
      expect.objectContaining({ $sort: { 'trackingShipment.lastCheckedAt': 1, updatedAt: 1, _id: 1 } }),
      { $limit: 10 },
    ]));
  });

  test('excludes submissions that already have a shipped, delivered, or tracked shipment', async () => {
    jest.spyOn(VendorSubmission, 'aggregate').mockResolvedValue([]);

    await repository.listSubmittedForTracking({ limit: 10 });

    const pipeline = VendorSubmission.aggregate.mock.calls[0][0];
    expect(pipeline).toEqual(expect.arrayContaining([
      expect.objectContaining({
        $match: expect.objectContaining({
          $or: expect.arrayContaining([
            { trackingShipment: { $exists: false } },
            expect.objectContaining({
              $or: expect.arrayContaining([
                { 'trackingShipment.trackingNumber': { $in: [null, ''] } },
                { 'trackingShipment.carrier': { $in: [null, ''] } },
                { 'trackingShipment.observedDispatchedAt': null, 'trackingShipment.reportedShippedAt': null,
                  'trackingShipment.marketplaceConfirmationStatus': { $ne: 'CONFIRMED' } },
                { 'trackingShipment.status': 'TRACKING_PENDING' },
              ]),
              'trackingShipment.status': expect.objectContaining({
                $nin: ['DELIVERED', 'RETURNED', 'CANCELLED'],
              }),
            }),
          ]),
        }),
      }),
    ]));
  });

  test('includes only legacy MangoTee submissions with an order external id', async () => {
    jest.spyOn(VendorSubmission, 'aggregate').mockResolvedValue([]);

    await repository.listSubmittedForTracking({ limit: 10 });
    await repository.listSubmittedForTracking({ provider: 'MANGOTEE', limit: 10 });

    const pipeline = VendorSubmission.aggregate.mock.calls[0][0];
    expect(pipeline[0].$match).toMatchObject({
      status: 'SUBMITTED',
      $or: expect.arrayContaining([expect.objectContaining({
        provider: { $in: [null, ''] },
        vendorExternalOrderId: { $in: [null, ''] },
        'payloadSnapshot.vendorProduct.vendor.code': 'MANGOTEE',
        'payloadSnapshot.orderItem.externalOrderId': { $nin: [null, ''] },
      })]),
    });
    expect(pipeline).toContainEqual(expect.objectContaining({
      $project: expect.objectContaining({
        provider: {
          $cond: [{ $in: ['$provider', [null, '']] }, '$payloadSnapshot.vendorProduct.vendor.code', '$provider'],
        },
        vendorExternalOrderId: {
          $cond: [
            { $in: ['$vendorExternalOrderId', [null, '']] },
            '$payloadSnapshot.orderItem.externalOrderId',
            '$vendorExternalOrderId',
          ],
        },
      }),
    }));
    expect(VendorSubmission.aggregate.mock.calls[1][0][0].$match.$or).toContainEqual(
      expect.objectContaining({
        provider: { $in: [null, ''] },
        'payloadSnapshot.vendorProduct.vendor.code': 'MANGOTEE',
      }),
    );
  });
});

test('limits due cost bundles and honors their anchor even after its own cost is present', async () => {
  const mongo = await MongoMemoryServer.create();
  try {
    await mongoose.connect(mongo.getUri('vendor_cost_bundle_test'));
    const now = new Date('2026-12-07T08:00:00Z');
    const legacyBefore = new Date('2026-12-07T07:55:00Z');
    const oid = n => new mongoose.Types.ObjectId(n.toString(16).padStart(24, '0'));
    const row = (id, vendorExternalOrderId, fields = {}) => ({
      _id: oid(id), orderId: oid(101), shopId: oid(102), orderItemId: oid(200 + id),
      productionTaskId: oid(300 + id), status: 'SUBMITTED',
      provider: 'MANGOTEE', vendorExternalOrderId, submittedAt: legacyBefore, updatedAt: legacyBefore,
      ...fields,
    });
    await VendorSubmission.collection.insertMany([
      row(1, 'partial', { vendorCost: { totalAmount: 1500 }, vendorCostNextCheckAt: now }),
      row(2, 'partial'), row(3, 'partial'), row(4, 'other'),
      row(5, 'future', { vendorCostNextCheckAt: new Date('2026-12-07T09:00:00Z') }), row(6, 'future'),
      row(7, 'complete', { vendorCost: { totalAmount: 0 } }),
      row(8, 'terminal', { provider: 'TWINKLPRINT', payloadSnapshot: { vendorClientOrderId: 'terminal' },
        submittedResponse: { status: 'Test' } }),
    ]);
    const selected = async () => (await repository.listPendingVendorCosts(2, now, legacyBefore))
      .map(bundle => bundle.vendorExternalOrderId);
    expect(await selected()).toEqual(['partial', 'other']);
    const anchor = await repository.recordVendorCostCheck(oid(1), {
      provider: 'MANGOTEE', vendorExternalOrderId: 'partial', previousCheckedAt: null,
      checkedAt: now, nextCheckAt: new Date('2026-12-07T08:15:00Z'),
    });
    expect(anchor.updatedAt).toEqual(legacyBefore);
    expect(await selected()).toEqual(['other']);
  } finally {
    await mongoose.disconnect();
    await mongo.stop();
  }
}, 30000);

test('a cost attempt updates only the polling fields of the same submitted vendor order', async () => {
  const lean = jest.fn().mockResolvedValue(null);
  const update = jest.spyOn(VendorSubmission, 'findOneAndUpdate').mockReturnValue({ lean });
  const checkedAt = new Date();
  const nextCheckAt = new Date(checkedAt.getTime() + 15 * 60000);
  await repository.recordVendorCostCheck('old', { provider: 'MANGOTEE', vendorExternalOrderId: 'ref-A',
    previousCheckedAt: null, checkedAt, nextCheckAt });
  expect(update).toHaveBeenCalledWith(
    expect.objectContaining({ _id: 'old', status: 'SUBMITTED', provider: 'MANGOTEE', vendorExternalOrderId: 'ref-A',
      vendorCostCheckedAt: null, $or: [{ vendorCostNextCheckAt: null }, { vendorCostNextCheckAt: { $lte: checkedAt } }] }),
    { $set: { vendorCostCheckedAt: checkedAt, vendorCostNextCheckAt: nextCheckAt }, $inc: { vendorCostAttempts: 1 } },
    expect.objectContaining({ timestamps: false }),
  );
  expect(update.mock.calls[0][0]).not.toHaveProperty('vendorCost.totalAmount');
  update.mockRestore();
});

test('cannot persist a late cost unless the same vendor submission is still submitted', async () => {
  const update = jest.spyOn(VendorSubmission, 'updateOne').mockResolvedValue({ matchedCount: 0 });
  const session = {};
  const source = { submissionId: 'old', orderItemId: 'item', provider: 'MANGOTEE', vendorExternalOrderId: 'ref-A',
    vendorCost: { totalAmount: 1000, source: 'MANGOTEE_ORDER_DETAIL' } };
  await expect(repository.saveSubmittedVendorCost(source, session)).resolves.toBe(false);
  expect(update).toHaveBeenCalledWith(
    expect.objectContaining({ _id: 'old', orderItemId: 'item', status: 'SUBMITTED', provider: 'MANGOTEE', vendorExternalOrderId: 'ref-A' }),
    expect.objectContaining({ $set: { vendorCost: source.vendorCost } }),
    expect.objectContaining({ session }),
  );
  update.mockRestore();
});

test('rejects stale vendor callbacks and pages only submitted deadlines with equal timestamps', async () => {
  const mongo = await MongoMemoryServer.create();
  try {
    await mongoose.connect(mongo.getUri());
    const id = () => new mongoose.Types.ObjectId();
    const orderId = id();
    const shopId = id();
    const vendorId = id();
    const date = new Date('2026-12-15T00:00:00Z');
    const base = { orderId, shopId, payloadSnapshot: { vendorProduct: { code: 'P', vendor: { id: String(vendorId), name: 'V' } } },
      submittedAt: date, provider: 'MERCHIZE' };
    const first = await repository.create({ ...base, productionTaskId: id(), orderItemId: id(), status: 'SUBMITTED' });
    const second = await repository.create({ ...base, productionTaskId: id(), orderItemId: id(), status: 'SUBMITTED' });
    const pending = await repository.create({ ...base, productionTaskId: id(), orderItemId: id(), status: 'SUBMITTING', submitAttemptCount: 2 });
    expect(await repository.transitionClaim({ ...pending, submitAttemptCount: 1 }, { status: 'SUBMITTED' })).toBeNull();
    expect(await repository.findCaseSubmission(pending._id)).toMatchObject({ status: 'SUBMITTING', vendorId: String(vendorId) });
    expect((await repository.listCaseSubmissions(orderId))).toHaveLength(3);
    const details = await require('../../../src/modules/vendorSubmission/public').listCaseDetails([pending._id]);
    expect(details).toEqual([{ _id: pending._id, orderId, shopId, orderItemId: pending.orderItemId,
      vendorId: String(vendorId), vendorName: 'V', productCode: 'P', status: 'SUBMITTING', canRetry: false, canRemap: false }]);
    expect(await repository.ensureCaseDeadlineIndex()).toMatchObject({ applied: false });
    const rows = await repository.findTrackingDeadlineCandidates({ cutoff: date, limit: 1 });
    expect(rows.map(row => row._id)).toEqual([first._id]);
    const next = await repository.findTrackingDeadlineCandidates({ cutoff: date, limit: 5, cursor: rows[0] });
    expect(next.map(row => row._id)).toEqual([second._id]);
  } finally {
    await mongoose.disconnect();
    await mongo.stop();
  }
}, 60000);
