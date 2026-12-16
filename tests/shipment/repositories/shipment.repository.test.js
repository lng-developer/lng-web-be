const Shipment = require('../../../src/modules/shipment/models/shipment.model');
const repository = require('../../../src/modules/shipment/repositories/shipment.repository');

describe('shipment.repository', () => {
  test('manual import uses exact scoped matches and compares the shipment version and marketplace state on write', async () => {
    const query = { select: jest.fn().mockReturnThis(), limit: jest.fn().mockReturnThis(), lean: jest.fn() };
    jest.spyOn(Shipment, 'find').mockReturnValue(query);
    const row = { externalOrderId: 'AMZ-1', vendorExternalOrderId: 'PO-1' };
    await repository.findManualCandidates({ shopIds: ['shop'], sellerOrderItemIds: [], rows: [row] });
    expect(Shipment.find).toHaveBeenCalledWith(expect.objectContaining({
      provider: { $in: expect.arrayContaining(['MANUAL', 'PRINTWAY']) },
      shopId: { $in: ['shop'] }, orderItemId: { $in: [] }, $or: [row],
    }));
    jest.spyOn(Shipment, 'findOneAndUpdate').mockReturnValue(query);
    const current = { _id: 'id', provider: 'MANUAL', status: 'TRACKING_PENDING', updatedAt: new Date(), trackingNumber: null };
    const patch = { trackingNumber: 'TRACK1234' };
    await repository.updateManualTracking(current, patch, 'session');
    expect(Shipment.findOneAndUpdate).toHaveBeenCalledWith({
      ...current, marketplaceConfirmationStatus: { $in: [null, '', 'PENDING', 'FAILED'] },
    }, { $set: patch, $inc: { __v: 1 } }, expect.objectContaining({ session: 'session', runValidators: true }));
    jest.restoreAllMocks();
  });

  test('an API edit cannot race a vendor match even if tracking number and timestamp stay the same', async () => {
    jest.spyOn(Shipment, 'findOneAndUpdate').mockReturnValue({ lean: jest.fn() });
    const current = {
      _id: 'id', provider: 'PRINTWAY', status: 'SHIPPED', updatedAt: new Date(),
      trackingNumber: 'OLD1234', awaitingVendorTracking: true, marketplaceConfirmationStatus: 'CONFIRMED',
    };
    const patch = { trackingNumber: 'NEW1234', marketplaceConfirmationStatus: 'PENDING', awaitingVendorTracking: true };
    await repository.updateManualTracking(current, patch, 'session');
    expect(Shipment.findOneAndUpdate).toHaveBeenCalledWith(current, expect.anything(), expect.objectContaining({ session: 'session' }));
    jest.restoreAllMocks();
  });

  test('correction can only replace the reviewed confirmed shipment atomically', async () => {
    jest.spyOn(Shipment, 'findOneAndUpdate').mockReturnValue({ lean: jest.fn() });
    const current = {
      _id: 'id', status: 'SHIPPED', updatedAt: new Date(), trackingNumber: 'OLD1234',
      marketplaceConfirmationStatus: 'CONFIRMED', provider: 'MANUAL',
    };
    const patch = { trackingNumber: 'NEW1234', marketplaceConfirmationStatus: 'PENDING' };
    await repository.updateManualTracking(current, patch, 'session');
    expect(Shipment.findOneAndUpdate).toHaveBeenCalledWith(current, { $set: patch, $inc: { __v: 1 } },
      expect.objectContaining({ session: 'session', runValidators: true }));
    jest.restoreAllMocks();
  });

  test('stores code only under the original shop, receipt and compatible code', async () => {
    const lean=jest.fn().mockResolvedValue({vendorOrderCode:'RY-1'});
    jest.spyOn(Shipment, 'findOneAndUpdate').mockReturnValue({lean});
    const session={};
    await repository.recordVendorOrderIdentity('submission', 'shop', 'receipt', 'RY-1', 'AMZ-R2', session);
    expect(Shipment.findOneAndUpdate).toHaveBeenCalledWith(
      expect.objectContaining({shopId:'shop',provider:'MERCHIZE',vendorExternalOrderId:'receipt',$or:[{vendorOrderCode:null},{vendorOrderCode:'RY-1'}]}),
      expect.objectContaining({$set:expect.objectContaining({vendorOrderCode:'RY-1'})}),
      expect.objectContaining({session,runValidators:true}));
  });

  test('reads only the fields used by the Amazon tracking preview', async () => {
    const lean = jest.fn().mockResolvedValue([]);
    const limit = jest.fn().mockReturnValue({ lean });
    const sort = jest.fn().mockReturnValue({ limit });
    jest.spyOn(Shipment, 'find').mockReturnValue({ sort });

    await repository.findShippedByShop('shop', { limit: 0 });

    const [filter, fields] = Shipment.find.mock.calls[0];
    expect(filter).toEqual({ shopId: 'shop', status: 'SHIPPED' });
    expect(fields?.split(/\s+/)).toEqual(expect.arrayContaining([
      'orderId', 'orderItemId', 'shopId', 'externalOrderId', 'status', 'carrier', 'trackingNumber',
      'provider', 'reportedShippedAt', 'vendorShipDate', 'shippedAt',
      'marketplaceConfirmationStatus', 'marketplaceConfirmedAt',
    ]));
    expect(fields).not.toContain('vendorExternalOrderId');
    expect(sort).toHaveBeenCalledWith({ shippedAt: -1, _id: -1 });
    expect(limit).toHaveBeenCalledWith(0);
  });

  test('loads confirmed identity only in the pending Amazon preview and scopes overlap reloads', async () => {
    const pending = [
      { _id: 'pending', status: 'SHIPPED', marketplaceConfirmationStatus: 'PENDING' },
      { _id: 'submitted', status: 'SHIPPED', marketplaceConfirmationStatus: 'SUBMITTED' },
      { _id: 'failed', status: 'SHIPPED', marketplaceConfirmationStatus: 'FAILED' },
      { _id: 'legacy-null', status: 'SHIPPED', marketplaceConfirmationStatus: null },
      { _id: 'legacy-empty', status: 'SHIPPED', marketplaceConfirmationStatus: '' },
      { _id: 'legacy-missing', status: 'SHIPPED' },
    ];
    const batchSize = jest.fn().mockResolvedValue([{ _id: 'confirmed' }, ...pending]);
    const lean = jest.fn().mockReturnValue({ batchSize });
    const limit = jest.fn().mockReturnValue({ lean });
    const sort = jest.fn().mockReturnValue({ limit });
    const find = jest.spyOn(Shipment, 'find').mockReturnValue({ sort });

    await expect(repository.findShippedByShop('shop', { limit: 0, confirmedIdentityOnly: true }))
      .resolves.toEqual([{ _id: 'confirmed', marketplaceConfirmationStatus: 'CONFIRMED' }, ...pending]);
    expect(find).toHaveBeenCalledWith({ shopId: 'shop', status: 'SHIPPED' }, expect.objectContaining({
      orderItemId: 1,
      marketplaceConfirmationStatus: { $cond: [
        { $eq: ['$marketplaceConfirmationStatus', 'CONFIRMED'] }, '$$REMOVE', '$marketplaceConfirmationStatus',
      ] },
      externalOrderId: 1,
      trackingNumber: { $cond: [{ $eq: ['$marketplaceConfirmationStatus', 'CONFIRMED'] }, '$$REMOVE', '$trackingNumber'] },
    }));
    expect(batchSize).toHaveBeenCalledWith(2500);

    await repository.findShippedByShop('shop', { limit: 0, shipmentIds: ['shipment'] });
    expect(find).toHaveBeenLastCalledWith(
      { shopId: 'shop', status: 'SHIPPED', _id: { $in: ['shipment'] } },
      expect.stringContaining('trackingNumber'),
    );
  });

  test('uses a direct item ID join in both Mongo pending preview reads', async () => {
    const aggregate = jest.spyOn(Shipment, 'aggregate').mockResolvedValue([{ size: [], rows: [], totals: [] }]);
    await repository.findAmazonPendingPreviewCandidates('shop', 'orderitems');
    await repository.summarizeAmazonPendingPreview('shop', { orderItemCollection: 'orderitems', replacements: [], pendingOrderIds: [] });
    expect(aggregate).toHaveBeenCalledTimes(2);
    for (const [pipeline] of aggregate.mock.calls) {
      expect(pipeline.find(stage => stage.$lookup).$lookup).toEqual({
        from: 'orderitems', localField: 'previewItemId', foreignField: '_id', as: 'previewItem',
      });
    }
  });

  test('personal SKU scope intersects a forged item ID and denies an empty owner set', () => {
    const filter = repository.buildFilter({ orderItemId: 'other', sellerOrderItemIds: ['own'] });
    expect(filter).toMatchObject({ orderItemId: 'other', $and: [{ orderItemId: { $in: ['own'] } }] });
    expect(repository.buildFilter({ sellerOrderItemIds: [] })).toMatchObject({ $and: [{ orderItemId: { $in: [] } }] });
  });
  afterEach(() => {
    jest.restoreAllMocks();
  });

  test('buildFilter supports operator-facing ids and tracking number', () => {
    const filter = repository.buildFilter({
      id: '660000000000000000130001',
      externalOrderId: '112-1234567-1234567',
      vendorExternalOrderId: 'MZ-ORDER-1',
      trackingNumber: '9214490411375403131206',
    });

    expect(String(filter._id)).toBe('660000000000000000130001');
    expect(filter.externalOrderId).toEqual(/112-1234567-1234567/i);
    expect(filter.$and[0].$or).toEqual(expect.arrayContaining([{ vendorExternalOrderId: /MZ-ORDER-1/i }, { vendorOrderCode: /MZ-ORDER-1/i }]));
    expect(filter.trackingNumber).toEqual(/9214490411375403131206/i);
  });

  test('buildFilter includes the full dateTo day', () => {
    expect(repository.buildFilter({ dateTo: '2026-08-01' })).toMatchObject({
      createdAt: { $lte: new Date('2026-08-01T23:59:59.999Z') },
    });
  });

  test('updates tracking only while shipment is tracking pending or shipped', async () => {
    const shipmentId = '660000000000000000130001';
    const patch = { carrier: 'USPS', trackingNumber: '940011189922385' };
    const updated = { _id: shipmentId, ...patch, status: 'SHIPPED' };
    const lean = jest.fn().mockResolvedValue(updated);
    jest.spyOn(Shipment, 'findOneAndUpdate').mockReturnValue({ lean });

    await expect(repository.updateTrackingIfNotDelivered(shipmentId, patch)).resolves.toEqual(updated);
    expect(Shipment.findOneAndUpdate).toHaveBeenCalledWith(
      { _id: shipmentId, status: { $in: ['TRACKING_PENDING', 'SHIPPED'] }, awaitingVendorTracking: { $ne: true } },
      { $set: patch, $inc: { __v: 1 } },
      { returnDocument: 'after', runValidators: true },
    );
    expect(lean).toHaveBeenCalledTimes(1);
  });

  test('finds a cancelled shipment before creating another for the same vendor submission', async () => {
    const lean = jest.fn().mockResolvedValue(null);
    jest.spyOn(Shipment, 'findOne').mockReturnValue({ lean });

    await repository.findActiveByVendorSubmission('660000000000000000130002');

    expect(Shipment.findOne).toHaveBeenCalledWith({
      vendorSubmissionId: '660000000000000000130002',
    });
  });

  test('updates status only when the expected current status still matches', async () => {
    const shipmentId = '660000000000000000130001';
    const patch = { status: 'RETURNED' };
    const lean = jest.fn().mockResolvedValue({ _id: shipmentId, ...patch });
    jest.spyOn(Shipment, 'findOneAndUpdate').mockReturnValue({ lean });

    await repository.updateStatusIfCurrent(shipmentId, 'SHIPPED', patch);

    expect(Shipment.findOneAndUpdate).toHaveBeenCalledWith(
      { _id: shipmentId, status: 'SHIPPED' },
      { $set: patch, $inc: { __v: 1 } },
      { returnDocument: 'after', runValidators: true },
    );
  });
});
