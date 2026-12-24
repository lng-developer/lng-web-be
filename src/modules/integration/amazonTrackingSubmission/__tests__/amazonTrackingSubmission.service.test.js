const crypto = require('crypto');
const service = require('../services/amazonTrackingSubmission.service');
const repository = require('../repositories/amazonTrackingSubmission.repository');
const extensionCommandRepository = require('../../extensionCommand/repositories/extensionCommand.repository');
const shipmentPublic = require('../../../shipment/public');
const authPublic = require('../../../auth/public');
const auditPublic = require('../../../audit/public');
const { createSubmissionSchema, previewSubmissionSchema, terminalBodySchema } = require('../validators/amazonTrackingSubmission.validator');

jest.mock('../repositories/amazonTrackingSubmission.repository');
jest.mock('../../extensionCommand/repositories/extensionCommand.repository');
jest.mock('../../../shipment/public');
jest.mock('../../../auth/public');
jest.mock('../../../audit/public');

describe('AmazonTrackingSubmission Service', () => {
  const shopId = '507f1f77bcf86cd799439011';
  const agentId = '507f1f77bcf86cd799439012';
  const shipmentId1 = '507f1f77bcf86cd799439013';
  const shipmentId2 = '507f1f77bcf86cd799439014';
  const commandId = '507f1f77bcf86cd799439015';
  const submissionId = '507f1f77bcf86cd799439016';
  const leaseToken = 'test-lease-token-1234567890';
  const leaseTokenHash = crypto.createHash('sha256').update(leaseToken).digest('hex');

  const authUser = {
    userId: 'user-1',
    tokenType: 'USER',
  };

  const authExtension = {
    extensionTokenId: 'ext-token-1',
    tokenType: 'EXTENSION',
  };

  beforeEach(() => {
    jest.clearAllMocks();
    shipmentPublic.normalizeTrackingForAmazon.mockImplementation(jest.requireActual('../../../shipment/public').normalizeTrackingForAmazon);
    authPublic.canAccessScope.mockReturnValue(true);
      });

  it('records a manual batch status while preserving the Amazon result', async () => {
    const batch = { _id: submissionId, shopId, status: 'FAILED', manualStatus: null, updatedAt: new Date(), result: { importedCount: 10, failedCount: 1 } };
    repository.findById.mockResolvedValue(batch);
    repository.updateManualStatus.mockResolvedValue({ ...batch, manualStatus: 'SUCCEEDED' });
    const result = await service.updateManualStatus(submissionId, { status: 'SUCCEEDED', expectedStatus: null }, authUser);
    expect(result).toMatchObject({ status: 'FAILED', manualStatus: 'SUCCEEDED', result: { importedCount: 10, failedCount: 1 } });
    expect(auditPublic.record).toHaveBeenCalledWith(expect.objectContaining({ action: 'AMAZON_TRACKING_BATCH_MANUAL_STATUS_UPDATED' }), {});
    authPublic.canAccessScope.mockReturnValue(false);
    await expect(service.updateManualStatus(submissionId, { status: 'SUCCEEDED', expectedStatus: null }, authUser)).rejects.toMatchObject({ statusCode: 403 });
  });

  it('rejects a stale manual batch change', async () => {
    repository.findById.mockResolvedValue({ _id: submissionId, shopId, manualStatus: 'FAILED' });
    await expect(service.updateManualStatus(submissionId, { status: 'SUCCEEDED', expectedStatus: null }, authUser)).rejects.toMatchObject({ statusCode: 409 });
    expect(repository.updateManualStatus).not.toHaveBeenCalled();
  });

  describe('createSubmission', () => {
    it('keeps changed vendor tracking out of scheduled uploads even if a plan is stale', async () => {
      const changed = { _id: shipmentId1, shopId, trackingChanged: true, provider: 'PRINTWAY',
        status: 'SHIPPED', carrier: 'UPS', vendorShipMethod: 'UPS Ground', reportedShippedAt: new Date('2025-09-01'),
        externalOrderId: '111-2222222-3333331', trackingNumber: '1Z9999999999999999' };
      shipmentPublic.findShippedByShop.mockResolvedValue([changed]);
      expect(await service.planScheduledBatch(shopId)).toEqual({ shipmentIds: [], warning: null });
      extensionCommandRepository.findAgentById.mockResolvedValue({ _id: agentId, shopId });
      shipmentPublic.findByIds.mockResolvedValue([changed]);
      await expect(service.createSubmission({ shopId, agentId, shipmentIds: [shipmentId1] }, authUser, { scheduled: true }))
        .rejects.toMatchObject({ statusCode: 409 });
      expect(extensionCommandRepository.createCommand).not.toHaveBeenCalled();
    });

    it.each([{ provider: 'MANUAL' }, { provider: 'PRINTWAY', awaitingVendorTracking: true },
      { provider: 'PRINTWAY', trackingChanged: true }])('does not queue stale tracking and links the command atomically for %j', async source => {
      const session = { active: true };
      const updatedAt = new Date('2025-09-01');
      const manual = { _id: shipmentId1, shopId, ...source, status: 'SHIPPED', updatedAt,
        externalOrderId: '111-2222222-3333331', carrier: 'UPS', vendorShipMethod: 'UPS Ground',
        trackingNumber: '1Z9999999999999999', reportedShippedAt: new Date('2025-09-01') };
      extensionCommandRepository.findAgentById.mockResolvedValue({ _id: agentId, shopId });
      shipmentPublic.findByIds.mockResolvedValue([manual]);
      repository.create.mockResolvedValue({ _id: submissionId });
      repository.withTransaction.mockImplementation(operation => operation(session));
      shipmentPublic.updateMarketplaceConfirmation.mockResolvedValueOnce({ matchedCount: 0 }).mockResolvedValueOnce({ matchedCount: 1 });
      const create = () => service.createSubmission({ shopId, agentId, shipmentIds: [shipmentId1] }, authUser);
      await expect(create()).rejects.toMatchObject({ statusCode: 409 });
      expect(extensionCommandRepository.createCommand).not.toHaveBeenCalled();
      expect(shipmentPublic.updateMarketplaceConfirmation).toHaveBeenCalledWith([shipmentId1], {
        status: 'SUBMITTED', submissionId, session, manualVersions: [{ id: shipmentId1, updatedAt }],
      });
      extensionCommandRepository.createCommand.mockResolvedValue({ _id: commandId });
      repository.updateById.mockResolvedValue({ _id: submissionId, commandId, shopId, status: 'PENDING' });
      await create();
      expect(extensionCommandRepository.createCommand).toHaveBeenCalledWith(expect.any(Object), session);
      expect(repository.updateById).toHaveBeenCalledWith(submissionId, { commandId }, { session });
    });

    it('creates an Amazon tracking submission, generates valid TSV feed and links command', async () => {
      extensionCommandRepository.findAgentById.mockResolvedValue({
        _id: agentId,
        shopId,
      });

      shipmentPublic.findByIds.mockResolvedValue([
        {
          _id: shipmentId1,
          shopId,
          status: 'SHIPPED',
          externalOrderId: '111-2222222-3333331',
          carrier: 'USPS Ground Advantage',
          trackingNumber: '9214490123456700000018',
          reportedShippedAt: new Date('2026-09-28T10:00:00Z'),
        },
        {
          _id: shipmentId2,
          shopId,
          status: 'SHIPPED',
          externalOrderId: '111-2222222-3333332',
          carrier: 'UPS Ground',
          trackingNumber: '1Z9999999999999999',
          reportedShippedAt: new Date('2026-09-28T11:00:00Z'),
        },
      ]);

      repository.create.mockResolvedValue({
        _id: submissionId,
        shopId,
        agentId,
        shipmentIds: [shipmentId1, shipmentId2],
        filename: 'shipping-confirmation-123.txt',
        tsv: 'order-id\tship-date\tcarrier-code\ttracking-number\tship-method\r\n',
        rowCount: 2,
        checksum: 'fake-checksum',
        status: 'PENDING',
      });

      extensionCommandRepository.createCommand.mockResolvedValue({
        _id: commandId,
        type: 'UPLOAD_TRACKING',
        status: 'QUEUED',
        shopId,
        agentId,
        trackingSubmissionId: submissionId,
      });

      repository.updateById.mockResolvedValue({
        _id: submissionId,
        shopId,
        agentId,
        commandId,
        shipmentIds: [shipmentId1, shipmentId2],
        filename: 'shipping-confirmation-123.txt',
        rowCount: 2,
        checksum: 'fake-checksum',
        status: 'PENDING',
      });

      shipmentPublic.updateMarketplaceConfirmation.mockResolvedValue({ modifiedCount: 2 });

      const result = await service.createSubmission(
        { shopId, agentId, shipmentIds: [shipmentId1, shipmentId2] },
        authUser
      );

      expect(authPublic.canAccessScope).toHaveBeenCalledWith(authUser, 'ORDERS:WRITE', { scopeType: 'shop', scopeId: shopId });
      expect(shipmentPublic.findByIds).toHaveBeenCalledWith([shipmentId1, shipmentId2]);
      expect(repository.create).toHaveBeenCalledWith(
        expect.objectContaining({
          shopId,
          agentId,
          rowCount: 2,
          status: 'PENDING',
          tsv: expect.stringContaining('111-2222222-3333331\t\t\t2026-09-28\tUSPS\t\t9214490123456700000018\tUSPS Ground Advantage'),
        })
      );
      expect(extensionCommandRepository.createCommand).toHaveBeenCalledWith(
        expect.objectContaining({
          type: 'UPLOAD_TRACKING',
          status: 'QUEUED',
          trackingSubmissionId: submissionId,
        })
      );
      expect(shipmentPublic.updateMarketplaceConfirmation).toHaveBeenCalledWith(
        [shipmentId1, shipmentId2],
        { status: 'SUBMITTED', submissionId }
      );
      expect(result.id).toBe(submissionId);
    });

    it('rejects if a shipment is not SHIPPED or missing tracking details', async () => {
      extensionCommandRepository.findAgentById.mockResolvedValue({ _id: agentId, shopId });
      shipmentPublic.findByIds.mockResolvedValue([
        {
          _id: shipmentId1,
          shopId,
          status: 'TRACKING_PENDING',
          externalOrderId: '111-2222222-3333331',
          carrier: null,
          trackingNumber: null,
        },
      ]);

      await expect(
        service.createSubmission({ shopId, agentId, shipmentIds: [shipmentId1] }, authUser)
      ).rejects.toThrow('is not in SHIPPED status');
    });

    it('creates a single feed line when multiple shipments for the same order share the same tracking number', async () => {
      extensionCommandRepository.findAgentById.mockResolvedValue({ _id: agentId, shopId });
      shipmentPublic.findByIds.mockResolvedValue([
        {
          _id: shipmentId1,
          shopId,
          status: 'SHIPPED',
          externalOrderId: '114-0159247-1546624',
          carrier: 'UPS Mail Innovations',
          trackingNumber: '92612903108421543475001234',
          reportedShippedAt: new Date('2026-11-11T10:00:00Z'),
        },
        {
          _id: shipmentId2,
          shopId,
          status: 'SHIPPED',
          externalOrderId: '114-0159247-1546624',
          carrier: 'UPS Mail Innovations',
          trackingNumber: '92612903108421543475001234',
          reportedShippedAt: new Date('2026-11-11T10:00:00Z'),
        },
      ]);
      repository.create.mockResolvedValue({
        _id: submissionId,
        shopId,
        agentId,
        shipmentIds: [shipmentId1, shipmentId2],
        filename: 'shipping-confirmation-123.txt',
        tsv: '',
        rowCount: 1,
        checksum: 'fake-checksum',
        status: 'PENDING',
      });
      extensionCommandRepository.createCommand.mockResolvedValue({
        _id: commandId,
        type: 'UPLOAD_TRACKING',
        status: 'QUEUED',
        trackingSubmissionId: submissionId,
      });
      repository.updateById.mockResolvedValue({
        _id: submissionId,
        shopId,
        agentId,
        commandId,
        shipmentIds: [shipmentId1, shipmentId2],
        rowCount: 1,
        status: 'PENDING',
      });
      shipmentPublic.updateMarketplaceConfirmation.mockResolvedValue({ modifiedCount: 2 });

      await service.createSubmission(
        { shopId, agentId, shipmentIds: [shipmentId1, shipmentId2] },
        authUser,
      );

      expect(repository.create).toHaveBeenCalledWith(
        expect.objectContaining({
          rowCount: 1,
          shipmentIds: [shipmentId1, shipmentId2],
          tsv: expect.stringMatching(/114-0159247-1546624\t\t\t2026-11-11\tUPS Mail Innovations\t\t92612903108421543475001234/),
        }),
      );
      expect(shipmentPublic.updateMarketplaceConfirmation).toHaveBeenCalledWith(
        [shipmentId1, shipmentId2],
        { status: 'SUBMITTED', submissionId },
      );
    });

    it('enriches TSV feed with normalized carrier details when available', async () => {
      extensionCommandRepository.findAgentById.mockResolvedValue({
        _id: agentId,
        shopId,
      });

      shipmentPublic.findByIds.mockResolvedValue([
        {
          _id: shipmentId1,
          shopId,
          status: 'SHIPPED',
          externalOrderId: '111-9999999-8888888',
          provider: 'LNG_GROUP',
          carrier: 'USPS Ground Advantage',
          trackingNumber: '9235990374015300614928',
          reportedShippedAt: new Date('2026-11-14T08:00:00Z'),
        },
      ]);

      extensionCommandRepository.createCommand.mockResolvedValue({
        _id: commandId,
        taskType: 'UPLOAD_TRACKING',
      });

      repository.create.mockResolvedValue({
        _id: submissionId,
        shopId,
        agentId,
        commandId,
        shipmentIds: [shipmentId1],
        rowCount: 1,
        status: 'PENDING',
      });
      shipmentPublic.updateMarketplaceConfirmation.mockResolvedValue({ modifiedCount: 1 });

      await service.createSubmission(
        { shopId, agentId, shipmentIds: [shipmentId1] },
        authUser,
      );

      expect(repository.create).toHaveBeenCalledWith(
        expect.objectContaining({
          rowCount: 1,
          shipmentIds: [shipmentId1],
          tsv: expect.stringMatching(/111-9999999-8888888\t\t\t2026-11-14\tUSPS\t\t9235990374015300614928\tUSPS Ground Advantage/),
        }),
      );
      expect(shipmentPublic.normalizeTrackingForAmazon).toHaveBeenCalledWith(expect.objectContaining({
        provider: 'LNG_GROUP',
      }), { allowBacklogTrackingFallback: false });
    });
  });

  describe('scheduled tracking preflight', () => {
    const shipment = {
      _id: shipmentId1, shopId, status: 'SHIPPED', provider: 'LNG_GROUP',
      externalOrderId: '114-9835087-5870624', marketplaceConfirmationStatus: 'PENDING',
      trackingNumber: 'UUS6C41260683407764', carrier: 'GKE_LOGISTICS',
      reportedShippedAt: '2026-12-04T09:41:40Z',
    };

    it.each(['BURGERPRINTS', 'PRINTWAY', 'MERCHIZE', 'MERCHFOX', 'MANGOTEE', 'LNG_GROUP', 'LENFUL', 'TWINKLPRINT', 'BEEFUL'])(
      'schedules %s from first tracking while manual preview still requires confirmation', async provider => {
      const row = { ...shipment, provider, carrier: 'USPS Ground Advantage', trackingNumber: '9234690384072901271339',
        reportedShippedAt: null, observedDispatchedAt: new Date('2025-12-07T02:00:00Z'), orderId: '507f1f77bcf86cd799439099' };
      const order = require('../../../order/public');
      const spy = jest.spyOn(order, 'firstTrackingDates').mockResolvedValue(new Map([[shipmentId1, new Date('2025-12-07T02:00:00Z')]]));
      try {
        shipmentPublic.findShippedByShop.mockResolvedValue([row]);
        shipmentPublic.findByIds.mockResolvedValue([row]);
        extensionCommandRepository.findAgentById.mockResolvedValue({ _id: agentId, shopId });
        const input = { shopId, agentId, shipmentIds: [shipmentId1], allowBacklogTrackingFallback: true };
        const preview = await service.previewSubmission(input, authUser);
        expect(preview.items[0]).toMatchObject({ isReady: true, shipDate: '2025-12-06', shipDateEstimated: true, issues: [] });
        expect(preview.tsv).toContain('2025-12-06');
        expect((await service.planScheduledBatch(shopId)).shipmentIds).toEqual([shipmentId1]);
        expect(spy).not.toHaveBeenCalled();
        row.observedDispatchedAt = null;
        const held = await service.previewSubmission(input, authUser);
        expect(held.items[0]).toMatchObject({
          isReady: false, shipDate: '2025-12-06', shipDateEstimated: true, issues: ['missing_shipped_at'],
        });
        expect(held.tsv).not.toContain('2025-12-06');
        expect(held.rowCount).toBe(0);
        expect((await service.planScheduledBatch(shopId)).shipmentIds).toEqual([shipmentId1]);
        await expect(service.createSubmission(input, authUser)).rejects.toThrow(/missing_shipped_at/);
        expect(repository.create).not.toHaveBeenCalled();
      } finally { spy.mockRestore(); }
    });

    it('validates an entire batch and rejects duplicate or malformed handoff confirmations', () => {
      const shipmentIds = Array.from({ length: 103 }, (_, i) => i.toString(16).padStart(24, '0'));
      const confirmedHandoffs = shipmentIds.map(shipmentId => ({
        shipmentId, trackingNumber: '9235990374015300614928', shipDate: '2026-12-14',
      }));
      const payload = { shopId, shipmentIds, allowBacklogTrackingFallback: true, confirmedHandoffs };
      for (const [schema, body] of [[createSubmissionSchema, { ...payload, agentId }], [previewSubmissionSchema, payload]]) {
        const result = schema.validate(body, { stripUnknown: true, abortEarly: false });
        expect(result.error).toBeUndefined();
        expect(result.value.confirmedHandoffs).toEqual(confirmedHandoffs);
        const [first] = confirmedHandoffs;
        expect(schema.validate({ ...body, confirmedHandoffs: [first, first] }).error).toBeDefined();
        expect(schema.validate({ ...body, confirmedHandoffs: [{ ...first, shipDate: 'yesterday' }] }).error).toBeDefined();
      }
    });

    it.each(['TWINKLPRINT', 'LNG_GROUP', 'BURGERPRINTS', 'NEW_VENDOR'])(
      'accepts a batch operator confirmation only for the selected %s tracking and date', async provider => {
        const row = { ...shipment, provider, carrier: 'USPS', vendorShipMethod: 'Standard',
          trackingNumber: '9235990374015300614928', reportedShippedAt: null, vendorShipDate: '2025-12-12' };
        shipmentPublic.findShippedByShop.mockResolvedValue([row, { ...shipment, _id: shipmentId2 }]);
        shipmentPublic.findByIds.mockResolvedValue([row]);
        extensionCommandRepository.findAgentById.mockResolvedValue({ _id: agentId, shopId });
        const input = { shopId, agentId, shipmentIds: [shipmentId1], allowBacklogTrackingFallback: true };
        const handoff = { shipmentId: shipmentId1, trackingNumber: row.trackingNumber, shipDate: '2025-12-12' };
        const confirmed = { ...input, confirmedHandoffs: [handoff] };
        expect((await service.planScheduledBatch(shopId)).shipmentIds).toEqual([shipmentId1, shipmentId2]);
        await expect(service.createSubmission(input, authUser)).rejects.toThrow('missing_shipped_at');
        for (const change of [{ shipDate: '2099-01-01' }, { shipDate: '2025-12-11' }, { trackingNumber: 'TRACK1234' }]) {
          await expect(service.createSubmission({ ...input, confirmedHandoffs: [{ ...handoff, ...change }] }, authUser))
            .rejects.toThrow('changed');
        }
        expect(repository.create).not.toHaveBeenCalled();
        const preview = await service.previewSubmission(confirmed, authUser);
        expect(preview.items[0]).toMatchObject({ isReady: true, shipDate: handoff.shipDate });
        expect(preview.tsv).toContain(handoff.shipDate);
        repository.create.mockResolvedValue({ _id: submissionId });
        extensionCommandRepository.createCommand.mockResolvedValue({ _id: commandId });
        repository.updateById.mockResolvedValue({ _id: submissionId });
        await service.createSubmission(confirmed, authUser);
        expect(repository.create).toHaveBeenCalledWith(expect.objectContaining({
          tsv: preview.tsv, rows: [expect.objectContaining({ operatorConfirmed: true })],
        }));
      },
    );

    it('confirms a capped first tracking date without accepting a future or unrelated date', async () => {
      const order = require('../../../order/public');
      const spy = jest.spyOn(order, 'firstTrackingDates').mockResolvedValue(new Map([[shipmentId1, new Date('2099-01-01')]]));
      const row = { ...shipment, orderId: '507f1f77bcf86cd799439099', reportedShippedAt: null };
      shipmentPublic.findByIds.mockResolvedValue([row]);
      const input = { shopId, shipmentIds: [shipmentId1], allowBacklogTrackingFallback: true };
      try {
        const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Los_Angeles' }).format(new Date());
        const handoff = { shipmentId: shipmentId1, trackingNumber: row.trackingNumber, shipDate: today };
        expect((await service.previewSubmission({ ...input, confirmedHandoffs: [handoff] }, authUser)).items[0])
          .toMatchObject({ isReady: true, shipDate: today });
        expect((await service.previewSubmission({ ...input, confirmedHandoffs: [{ ...handoff, shipmentId: shipmentId2 }] }, authUser)).rowCount).toBe(0);
      } finally { spy.mockRestore(); }
    });

    it.each([['TWINKLPRINT', 'Standard'], ['USPS', 'Priority']])('schedules a TwinklPrint %s %s label while retaining the manual confirmation prompt', async (carrier, vendorShipMethod) => {
      const row = { ...shipment, provider: 'TWINKLPRINT', carrier, vendorShipMethod,
        trackingNumber: '9235990374015300614928', reportedShippedAt: null, vendorShipDate: '2025-12-12' };
      shipmentPublic.findShippedByShop.mockResolvedValue([row]);
      shipmentPublic.findByIds.mockResolvedValue([row]);
      const input = { shopId, shipmentIds: [shipmentId1], allowBacklogTrackingFallback: true };
      const preview = await service.previewSubmission(input, authUser);
      expect(preview.items[0]).toMatchObject({ carrierCode: 'USPS', shipMethod: 'USPS Ground Advantage',
        shipDate: '2025-12-12', shipDateEstimated: true, isReady: false, issues: ['missing_shipped_at'] });
      expect(preview.rowCount).toBe(0);
      expect((await service.planScheduledBatch(shopId)).shipmentIds).toEqual([shipmentId1]);
      row.reportedShippedAt = new Date('2025-12-12T00:00:00Z');
      expect((await service.previewSubmission(input, authUser)).items[0])
        .toMatchObject({ shipDate: '2025-12-12', isReady: true, shipDateEstimated: false });
      expect((await service.planScheduledBatch(shopId)).shipmentIds).toEqual([shipmentId1]);
    });

    it.each([
      ['TWINKLPRINT', '2026-12-15', null, '2026-12-14'],
      ['NEW_VENDOR', null, '2026-12-14T02:00:00Z', '2026-12-13'],
      ['MERCHIZE', null, '2026-12-15T10:00:00Z', '2026-12-14'],
    ])('queues the Pacific estimate for %s without recording a manual confirmation', async (provider, vendorShipDate, firstSeen, expected) => {
      jest.useFakeTimers().setSystemTime(new Date('2026-12-15T05:00:00Z'));
      const dates = firstSeen ? new Map([[shipmentId1, new Date(firstSeen)]]) : new Map();
      const spy = jest.spyOn(require('../../../order/public'), 'firstTrackingDates').mockResolvedValue(dates);
      try {
        const row = { ...shipment, provider, orderId: '507f1f77bcf86cd799439099', reportedShippedAt: null, vendorShipDate };
        shipmentPublic.findShippedByShop.mockResolvedValue([row]);
        shipmentPublic.findByIds.mockResolvedValue([row]);
        extensionCommandRepository.findAgentById.mockResolvedValue({ _id: agentId, shopId });
        repository.create.mockResolvedValue({ _id: submissionId });
        extensionCommandRepository.createCommand.mockResolvedValue({ _id: commandId });
        repository.updateById.mockResolvedValue({ _id: submissionId });
        const { shipmentIds } = await service.planScheduledBatch(shopId);
        expect(shipmentIds).toEqual([shipmentId1]);
        const input = { shopId, agentId, shipmentIds, allowBacklogTrackingFallback: true };
        await expect(service.createSubmission({ ...input, scheduled: true }, authUser)).rejects.toThrow('missing_shipped_at');
        await service.createSubmission(input, authUser, { scheduled: true });
        const [batch] = repository.create.mock.calls[0];
        expect(batch.tsv.split('\r\n')[1].split('\t')[3]).toBe(expected);
        const Submission = require('../models/amazonTrackingSubmission.model');
        expect(new Submission(batch).rows[0]).toMatchObject({
          shipDate: expected, shipDateEstimated: true, operatorConfirmed: false,
        });
      } finally {
        spy.mockRestore();
        jest.useRealTimers();
      }
    });

    it('selects the same eligible LNG Group row that preview maps to UniUni', async () => {
      const legacyShipment = { ...shipment, marketplaceConfirmationStatus: undefined };
      shipmentPublic.findShippedByShop.mockResolvedValue([legacyShipment]);
      shipmentPublic.findByIds.mockResolvedValue([legacyShipment]);
      await expect(service.planScheduledBatch(shopId))
        .resolves.toEqual({ shipmentIds: [shipmentId1], warning: null });
      const preview = await service.previewSubmission({
        shopId, shipmentIds: [shipmentId1], allowBacklogTrackingFallback: true,
      }, authUser);
      expect(preview.items[0]).toMatchObject({ isReady: true, carrierCode: 'UniUni', shipMethod: 'UniUni Standard' });
      expect(repository.create).not.toHaveBeenCalled();
      extensionCommandRepository.findAgentById.mockResolvedValue({ _id: agentId, shopId });
      repository.create.mockResolvedValue({ _id: submissionId });
      extensionCommandRepository.createCommand.mockResolvedValue({ _id: commandId });
      repository.updateById.mockResolvedValue({ _id: submissionId });
      await service.createSubmission({
        shopId, agentId, shipmentIds: [shipmentId1], allowBacklogTrackingFallback: true,
      }, authUser);
      expect(repository.create).toHaveBeenCalledWith(expect.objectContaining({ tsv: preview.tsv }));
    });

    it.each([
      [{ trackingNumber: 'UNKNOWN123' }, 'missing_ship_method'],
      [{ reportedShippedAt: '2099-01-01' }, 'missing_shipped_at'],
      [{ carrier: 'USPS Ground Advantage' }, 'tracking_carrier_mismatch'],
    ])('blocks the entire shop batch for an invalid shipment even after 100 valid shipments', async (patch, issue) => {
      const valid = Array.from({ length: 100 }, (_, i) => ({ ...shipment, _id: String(i) }));
      const invalid = { ...shipment, _id: shipmentId2, externalOrderId: '114-1234567-1234567', ...patch };
      shipmentPublic.findShippedByShop.mockResolvedValue([...valid, invalid]);
      const plan = await service.planScheduledBatch(shopId);
      expect(shipmentPublic.findShippedByShop).toHaveBeenCalledWith(shopId, { limit: 0, pendingMarketplaceOnly: true });
      expect(plan.shipmentIds).toEqual([]);
      expect(plan.warning).toMatch(new RegExp(`114-1234567-1234567.*${invalid.trackingNumber}.*${issue}`));
      expect(repository.create).not.toHaveBeenCalled();
    });

    it.each([
      [{ carrier: 'USPS First Class' }, 'tracking_carrier_mismatch'],
      [{ trackingNumber: 'notavailable' }, 'missing_tracking_number'],
      [{ vendorShipDate: null }, 'missing_shipped_at'],
      [{ marketplaceConfirmationStatus: 'SUBMITTED' }, 'tracking_already_submitted'],
    ])('rechecks the scheduled estimate before creating the batch for %s', async (patch, issue) => {
      const row = { ...shipment, reportedShippedAt: null, vendorShipDate: '2025-12-12' };
      extensionCommandRepository.findAgentById.mockResolvedValue({ _id: agentId, shopId });
      shipmentPublic.findShippedByShop.mockResolvedValue([row]);
      shipmentPublic.findByIds.mockResolvedValue([{ ...row, ...patch }]);
      const plan = await service.planScheduledBatch(shopId);
      await expect(service.createSubmission({
        shopId, agentId, shipmentIds: plan.shipmentIds, allowBacklogTrackingFallback: true,
      }, authUser, { scheduled: true })).rejects.toThrow(issue);
      expect(repository.create).not.toHaveBeenCalled();
      expect(extensionCommandRepository.createCommand).not.toHaveBeenCalled();
    });
  });

  describe('previewSubmission', () => {
    it('orders pending shipments by the order deadline before pagination and keeps missing dates last', async () => {
      const expiry = ['2026-12-04T10:00:00.000Z', '2026-12-10T10:00:00.000Z'];
      const orderIds = ['507f1f77bcf86cd799439017', '507f1f77bcf86cd799439018', '507f1f77bcf86cd799439019'];
      const shipments = [shipmentId1, shipmentId2, submissionId].map((_id, index) => ({
        _id, shopId, orderId: orderIds[index], status: 'SHIPPED', externalOrderId: `111-9262337-588500${index}`,
        carrier: 'USPS Ground Advantage', trackingNumber: '9214490416421821282411',
        reportedShippedAt: new Date('2026-12-02T09:26:50Z'), marketplaceConfirmationStatus: 'PENDING',
      }));
      const orderPublic = require('../../../order/public');
      const findOrders = jest.spyOn(orderPublic, 'findOrdersByIds').mockResolvedValue([
        { _id: orderIds[0], shopId: 'another-shop', shipByDate: new Date(expiry[0]) },
        { _id: orderIds[1], shopId, shipByDate: new Date(expiry[1]) },
        { _id: orderIds[2], shopId, shipByDate: new Date(expiry[0]) },
      ]);
      shipmentPublic.findShippedByShop.mockResolvedValue(shipments);
      const query = { shopId, page: 1, limit: 2, filter: 'PENDING', sort: 'shipByDate' };
      try {
        const page = await service.previewSubmission(query, authUser);
        expect(page.items.map(({ orderId, shipByDate }) => [orderId, shipByDate])).toEqual([
          [orderIds[2], expiry[0]], [orderIds[1], expiry[1]],
        ]);
        const last = await service.previewSubmission({ ...query, page: 2 }, authUser);
        expect(last.items[0]).toMatchObject({ orderId: orderIds[0], shipByDate: null });
        const reverse = await service.previewSubmission({ ...query, sort: '-shipByDate' }, authUser);
        expect(reverse.items.map(({ orderId }) => orderId)).toEqual([orderIds[1], orderIds[2]]);
        expect(page.tsv.split('\r\n')[0]).not.toContain('shipByDate');
        expect(findOrders).toHaveBeenCalledWith(orderIds, { select: '_id shopId shipByDate' });
      } finally {
        findOrders.mockRestore();
      }
    });

    it('counts one order with multiple shipment rows while keeping row pagination', async () => {
      const base = {
        shopId, status: 'SHIPPED', externalOrderId: '111-9262337-5885002',
        carrier: 'USPS Ground Advantage', reportedShippedAt: new Date('2026-12-04T09:26:50Z'),
        marketplaceConfirmationStatus: 'PENDING',
      };
      shipmentPublic.findShippedByShop.mockResolvedValue([
        { ...base, _id: shipmentId1, trackingNumber: '9214490416421821282411' },
        { ...base, _id: shipmentId2, trackingNumber: '9214490416421821282422' },
      ]);
      const preview = await service.previewSubmission({ shopId, page: 1, limit: 1, filter: 'PENDING' }, authUser);
      expect(preview).toMatchObject({ total: 2, counts: { all: 1, pending: 1, confirmed: 0 } });
      expect(preview.items).toHaveLength(1);
    });
    it('searches and paginates all shipped rows before building a page TSV', async () => {
      shipmentPublic.findShippedByShop.mockResolvedValue([
        { _id: shipmentId1, shopId, status: 'SHIPPED', externalOrderId: '113-0109098-4397052',
          carrier: 'USPS Ground Advantage', trackingNumber: '9214490374008505426627',
          reportedShippedAt: new Date('2026-12-02T09:26:50Z'), marketplaceConfirmationStatus: 'PENDING' },
        { _id: shipmentId2, shopId, status: 'SHIPPED', externalOrderId: '113-0000000-0000000',
          carrier: 'USPS Ground Advantage', trackingNumber: '9214490374008505426000',
          reportedShippedAt: new Date('2026-12-02T09:26:50Z'), marketplaceConfirmationStatus: 'CONFIRMED' },
      ]);
      const preview = await service.previewSubmission({ shopId, page: 1, limit: 20,
        search: '113-0109098-4397052', filter: 'PENDING' }, authUser);
      expect(shipmentPublic.findShippedByShop).toHaveBeenCalledWith(shopId, { limit: 0, confirmedIdentityOnly: true });
      expect(preview).toMatchObject({ total: 1, counts: { pending: 1, confirmed: 1, all: 2 }, rowCount: 1 });
      expect(preview.items).toHaveLength(1);
      expect(preview.tsv).toContain('113-0109098-4397052');
      expect(preview.tsv).not.toContain('113-0000000-0000000');
    });

    it.each([true, false])('keeps pending rows item-specific with an overlapping confirmed replacement (valid: %s)', async valid => {
      const pendingOrder = '113-0109098-4397052';
      const unrelatedOrder = '113-0109098-4397053';
      const pendingItemId = '507f1f77bcf86cd799439017';
      const confirmedItemId = '507f1f77bcf86cd799439018';
      const unrelatedItemId = '507f1f77bcf86cd799439019';
      const rows = [
        { _id: shipmentId2, orderItemId: confirmedItemId, externalOrderId: 'replacement-order',
          marketplaceConfirmationStatus: 'CONFIRMED' },
        { _id: shipmentId1, orderItemId: pendingItemId, shopId, status: 'SHIPPED', externalOrderId: pendingOrder,
          carrier: 'USPS Ground Advantage', trackingNumber: '9214490374008505426627',
          reportedShippedAt: new Date('2026-12-02T09:26:50Z'), marketplaceConfirmationStatus: 'PENDING' },
        { _id: submissionId, orderItemId: unrelatedItemId, externalOrderId: unrelatedOrder,
          marketplaceConfirmationStatus: 'CONFIRMED' },
        { _id: commandId, marketplaceConfirmationStatus: 'CONFIRMED' },
      ];
      const orderPublic = require('../../../order/public');
      const findItems = jest.spyOn(orderPublic, 'findItemsForMarketplaceConfirmation').mockImplementation(async (ids, opts) => [
        ...(ids.includes(pendingItemId) ? [{ _id: pendingItemId, externalItemId: '1001', marketplaceQuantity: 2 }] : []),
        ...(ids.includes(confirmedItemId) ? [{ _id: confirmedItemId, replacementOfOrderItemId: pendingItemId,
          marketplaceExternalOrderId: pendingOrder, marketplaceExternalItemId: '1001', marketplaceQuantity: 2 }] : []),
        ...(!opts?.replacementsOnly && ids.includes(unrelatedItemId) ? [{ _id: unrelatedItemId, marketplaceQuantity: 1 }] : []),
      ]);
      const hydrated = {
        ...rows[1], ...rows[0],
        trackingNumber: valid ? rows[1].trackingNumber : null,
      };
      shipmentPublic.findShippedByShop.mockImplementation(async (_, opts) => opts.shipmentIds ? [hydrated] : rows);
      const query = { shopId, page: 1, limit: 1, filter: 'PENDING', search: '5426627', rowStatus: 'statusReady' };
      try {
        const preview = await service.previewSubmission(query, authUser);
        expect(preview).toMatchObject({
          items: [{ shipmentId: shipmentId1, shipmentIds: [shipmentId1], externalItemId: '1001', quantity: '2' }],
          counts: { all: 3, pending: 1, confirmed: 3 },
          total: 1,
          rowCount: 1,
          summary: { totalOrders: 2, totalShipments: 4, readyOrders: 1, readyShipments: 1, confirmedOrders: 2, pendingOrders: 0 },
        });
        expect(preview.tsv).toContain(`${pendingOrder}\t1001\t2\t`);
        expect(shipmentPublic.normalizeTrackingForAmazon.mock.calls.map(([row]) => row._id))
          .toEqual([shipmentId2, shipmentId1]);
        expect(shipmentPublic.findShippedByShop).toHaveBeenCalledWith(shopId, { limit: 0, shipmentIds: [shipmentId2] });
        expect(findItems).toHaveBeenCalledWith([confirmedItemId, unrelatedItemId], { replacementsOnly: true });
        expect(findItems).toHaveBeenCalledWith([pendingItemId], undefined);
        await expect(service.previewSubmission({ ...query, page: 2 }, authUser))
          .resolves.toMatchObject({ items: [], total: 1, counts: preview.counts, rowCount: 0 });
      } finally {
        findItems.mockRestore();
      }
    });

    it('keeps the first valid shipment order for pending preview and reloads if overlap has changed', async () => {
      const firstOrder = '113-0109098-4397052';
      const secondOrder = '113-0109098-4397053';
      const shipment = {
        shopId, status: 'SHIPPED', carrier: 'USPS Ground Advantage',
        trackingNumber: '9214490374008505426627', reportedShippedAt: new Date('2026-12-02T09:26:50Z'),
      };
      const confirmed = { ...shipment, _id: shipmentId2, externalOrderId: firstOrder, marketplaceConfirmationStatus: 'CONFIRMED' };
      const pendingFirst = { ...shipment, _id: shipmentId1, externalOrderId: firstOrder };
      const pendingSecond = { ...shipment, _id: submissionId, externalOrderId: secondOrder };
      const confirmedIdentity = { _id: confirmed._id, externalOrderId: firstOrder, marketplaceConfirmationStatus: 'CONFIRMED' };
      const query = { shopId, page: 1, limit: 2, filter: 'PENDING' };
      shipmentPublic.findShippedByShop.mockResolvedValueOnce([confirmedIdentity, pendingSecond, pendingFirst])
        .mockResolvedValueOnce([confirmed]);
      const before = await service.previewSubmission(query, authUser);
      expect(before.items.map(item => item.shipmentId)).toEqual([shipmentId1, submissionId]);

      const newlyPending = { ...confirmed, marketplaceConfirmationStatus: 'PENDING' };
      shipmentPublic.findShippedByShop.mockResolvedValueOnce([confirmedIdentity, pendingSecond, pendingFirst])
        .mockResolvedValueOnce([newlyPending])
        .mockResolvedValueOnce([newlyPending, pendingSecond, pendingFirst]);
      const after = await service.previewSubmission(query, authUser);
      expect(after).toMatchObject({ counts: { all: 2, pending: 2, confirmed: 0 }, total: 2 });
      expect(after.items.map(item => item.shipmentIds)).toEqual([[shipmentId2, shipmentId1], [submissionId]]);
      expect(shipmentPublic.findShippedByShop).toHaveBeenLastCalledWith(shopId, { limit: 0 });
    });

    it('counts confirmed-only shops in the empty pending view', async () => {
      const externalOrderId = '113-0109098-4397052';
      shipmentPublic.findShippedByShop.mockResolvedValueOnce([
        { _id: shipmentId1, externalOrderId, marketplaceConfirmationStatus: 'CONFIRMED' },
        { _id: shipmentId2, externalOrderId, marketplaceConfirmationStatus: 'CONFIRMED' },
      ]).mockResolvedValueOnce([]);
      const query = { shopId, page: 1, filter: 'PENDING' };

      await expect(service.previewSubmission(query, authUser)).resolves.toMatchObject({
        items: [], total: 0, counts: { all: 1, pending: 0, confirmed: 1 }, rowCount: 0,
        summary: { totalShipments: 2, totalOrders: 1, confirmedOrders: 1, pendingOrders: 0 },
      });
      await expect(service.previewSubmission(query, authUser)).resolves.toMatchObject({
        items: [], tsv: '', total: 0, counts: { all: 0, pending: 0, confirmed: 0 }, rowCount: 0,
        summary: { totalShipments: 0, totalOrders: 0, confirmedOrders: 0, pendingOrders: 0 },
      });
      expect(shipmentPublic.normalizeTrackingForAmazon).not.toHaveBeenCalled();
    });
    it('exports only eligible fallback rows in the backlog review TSV', async () => {
      const explicitShipmentId = '507f1f77bcf86cd799439017';
      const shipment = {
        _id: shipmentId1,
        shopId,
        status: 'SHIPPED',
        marketplaceConfirmationStatus: 'PENDING',
        externalOrderId: '112-3770903-6885035',
        provider: 'LNG_GROUP',
        carrier: 'VIETTEL_POST',
        trackingNumber: '9214490374008505485044',
        reportedShippedAt: new Date('2026-12-04T09:41:40Z'),
      };
      shipmentPublic.findByIds.mockResolvedValue([
        shipment,
        { ...shipment, _id: shipmentId2, externalOrderId: '114-9835087-5870624',
          carrier: 'GKE_LOGISTICS', trackingNumber: 'UUS6C41260683407764', reportedShippedAt: null },
        { ...shipment, _id: explicitShipmentId, externalOrderId: '114-0000000-0000001',
          carrier: 'USPS Ground Advantage' },
      ]);

      const preview = await service.previewSubmission({
        shopId, shipmentIds: [shipmentId1, shipmentId2, explicitShipmentId], allowBacklogTrackingFallback: true,
      }, authUser);

      expect(preview.rowCount).toBe(2);
      expect(preview.tsv).toContain('112-3770903-6885035\t\t\t2026-12-04\tUSPS\t\t9214490374008505485044\tUSPS Ground Advantage');
      expect(preview.tsv).toContain('114-0000000-0000001');
      expect(preview.items.find(item => item.shipmentId === shipmentId2)).toMatchObject({
        carrierCode: 'UniUni', trackingFallbackApplied: true, issues: ['missing_shipped_at'], isReady: false,
      });
      shipmentPublic.findShippedByShop.mockResolvedValue([shipment]);
      await expect(service.previewSubmission({ shopId, allowBacklogTrackingFallback: true }, authUser))
        .resolves.toMatchObject({ rowCount: 1 });
    });

    it('only exports UniUni when the service is explicitly present', async () => {
      shipmentPublic.normalizeTrackingForAmazon.mockImplementation(
        jest.requireActual('../../../shipment/public').normalizeTrackingForAmazon,
      );
      const shipment = {
        _id: shipmentId1,
        shopId,
        status: 'SHIPPED',
        externalOrderId: '114-9835087-5870624',
        provider: 'LNG_GROUP',
        carrier: 'UniUni Standard',
        trackingNumber: 'UUS6C41260683407764',
        reportedShippedAt: new Date('2026-12-04T09:41:40Z'),
      };
      shipmentPublic.findByIds.mockResolvedValue([
        shipment,
        { ...shipment, _id: shipmentId2, carrier: 'GKE_LOGISTICS' },
      ]);

      const preview = await service.previewSubmission({ shopId, shipmentIds: [shipmentId1, shipmentId2] }, authUser);

      expect(preview.tsv).toContain('114-9835087-5870624\t\t\t2026-12-04\tUniUni\t\tUUS6C41260683407764\tUniUni Standard\t');
      expect(preview.items.find(item => item.issues.includes('missing_ship_method'))).toMatchObject({ isReady: false });
      expect(preview.rowCount).toBe(1);
    });

    it('returns normalized preview rows with exact Amazon feed fields and generated TSV', async () => {
      shipmentPublic.findByIds.mockResolvedValue([
        {
          _id: shipmentId1,
          shopId,
          status: 'SHIPPED',
          externalOrderId: '111-2222222-3333331',
          carrier: 'USPS Ground Advantage',
          trackingNumber: '9214490123456700000018',
          reportedShippedAt: new Date('2026-11-14T08:00:00Z'),
          marketplaceConfirmationStatus: 'PENDING',
        },
        {
          _id: shipmentId2,
          shopId,
          status: 'SHIPPED',
          externalOrderId: '111-2222222-3333332',
          carrier: 'FedEx Ground',
          trackingNumber: 'OTHER123456789',
          reportedShippedAt: new Date('2026-11-14T09:00:00Z'),
          marketplaceConfirmationStatus: 'CONFIRMED',
          marketplaceConfirmedAt: new Date('2026-11-14T10:00:00Z'),
        },
      ]);

      const preview = await service.previewSubmission(
        { shopId, shipmentIds: [shipmentId1, shipmentId2] },
        authUser
      );

      expect(authPublic.canAccessScope).toHaveBeenCalledWith(authUser, 'ORDERS:READ', { scopeType: 'shop', scopeId: shopId });
      expect(preview.items).toHaveLength(2);

      const row1 = preview.items.find((i) => i.externalOrderId === '111-2222222-3333331');
      expect(row1).toEqual(expect.objectContaining({
        externalOrderId: '111-2222222-3333331',
        shipDate: '2026-11-14',
        carrierCode: 'USPS',
        carrierName: '',
        trackingNumber: '9214490123456700000018',
        shipMethod: 'USPS Ground Advantage',
        isReady: true,
      }));

      const row2 = preview.items.find((i) => i.externalOrderId === '111-2222222-3333332');
      expect(row2).toEqual(expect.objectContaining({
        externalOrderId: '111-2222222-3333332',
        shipDate: '2026-11-14',
        carrierCode: 'FedEx',
        carrierName: '',
        trackingNumber: 'OTHER123456789',
        marketplaceConfirmationStatus: 'CONFIRMED',
      }));

      expect(preview.tsv).toContain('111-2222222-3333331\t\t\t2026-11-14\tUSPS\t\t9214490123456700000018\tUSPS Ground Advantage');
      // Confirmed row should not be in ready TSV feed
      expect(preview.tsv).not.toContain('111-2222222-3333332');
      expect(preview.summary).toEqual({
        totalOrders: 2,
        totalShipments: 2,
        readyOrders: 1,
        readyShipments: 1,
        confirmedOrders: 1,
        pendingOrders: 1,
      });
    });

    it('identifies incomplete shipments and flags issues without throwing in preview mode', async () => {
      shipmentPublic.findByIds.mockResolvedValue([
        {
          _id: shipmentId1,
          shopId,
          status: 'TRACKING_PENDING',
          externalOrderId: '111-0000000-0000001',
          carrier: null,
          trackingNumber: null,
          reportedShippedAt: null,
        },
      ]);

      const preview = await service.previewSubmission(
        { shopId, shipmentIds: [shipmentId1] },
        authUser
      );

      expect(preview.items).toHaveLength(1);
      expect(preview.items[0].isReady).toBe(false);
      expect(preview.items[0].issues).toContain('not_shipped');
      expect(preview.items[0].issues).toContain('missing_carrier');
      expect(preview.items[0].issues).toContain('missing_tracking_number');
      expect(preview.summary.readyOrders).toBe(0);
      expect(preview.tsv).not.toContain('111-0000000-0000001');
    });
  });

  describe('Agent tracking lifecycle callbacks', () => {
    beforeEach(() => {
      extensionCommandRepository.findAgentForToken.mockResolvedValue({
        _id: agentId,
        shopId,
      });

      extensionCommandRepository.findCommandById.mockResolvedValue({
        _id: commandId,
        agentId,
        leaseTokenHash,
        status: 'RUNNING',
        leaseExpiresAt: new Date(Date.now() + 60000),
      });
    });

    it('returns leased payload for agent', async () => {
      repository.findByCommandId.mockResolvedValue({
        _id: submissionId,
        filename: 'shipping-confirmation-123.txt',
        tsv: 'order-id\tship-date\tcarrier-code\ttracking-number\tship-method\r\n',
        rowCount: 1,
        explicitTrackingData: true,
        checksum: 'abc123checksum',
      });

      const payload = await service.getLeasedPayload(commandId, { clientId: 'client-1', label: 'label-1', leaseToken }, authExtension);

      expect(payload).toEqual({
        submissionId,
        filename: 'shipping-confirmation-123.txt',
        tsv: 'order-id\tship-date\tcarrier-code\ttracking-number\tship-method\r\n',
        rowCount: 1,
        checksum: 'abc123checksum',
      });
    });

    it('marks submission SUBMITTED', async () => {
      repository.findById.mockResolvedValue({ _id: submissionId, status: 'PENDING' });
      repository.updateById.mockResolvedValue({ _id: submissionId, status: 'SUBMITTED' });

      const res = await service.markSubmitted(commandId, submissionId, { clientId: 'client-1', label: 'label-1', leaseToken }, authExtension);
      expect(repository.updateById).toHaveBeenCalledWith(submissionId, expect.objectContaining({ status: 'SUBMITTED' }));
      expect(res.status).toBe('SUBMITTED');
    });

    it('marks submission and command WAITING_AMAZON', async () => {
      repository.findById.mockResolvedValue({ _id: submissionId, status: 'SUBMITTED' });
      repository.updateById.mockResolvedValue({ _id: submissionId, status: 'WAITING_AMAZON' });
      extensionCommandRepository.updateClaimed.mockResolvedValue({ _id: commandId, status: 'WAITING_AMAZON' });

      const res = await service.markWaiting(commandId, submissionId, { clientId: 'client-1', label: 'label-1', leaseToken }, authExtension);
      expect(repository.updateById).toHaveBeenCalledWith(submissionId, { status: 'WAITING_AMAZON' });
      expect(extensionCommandRepository.updateClaimed).toHaveBeenCalledWith(expect.objectContaining({
        commandId,
        patch: { status: 'WAITING_AMAZON', leaseExpiresAt: null },
      }));
      expect(res.status).toBe('WAITING_AMAZON');
    });

    it('records amazonBatchId', async () => {
      repository.findById.mockResolvedValue({ _id: submissionId });
      repository.updateById.mockResolvedValue({ _id: submissionId, amazonBatchId: '9876543210' });

      const res = await service.recordAmazonBatch(commandId, submissionId, { clientId: 'client-1', label: 'label-1', leaseToken, amazonBatchId: '9876543210' }, authExtension);
      expect(repository.updateById).toHaveBeenCalledWith(submissionId, { amazonBatchId: '9876543210' });
      expect(res.amazonBatchId).toBe('9876543210');
    });

    it.each(['legacy', 'raw history', 'raw report'])('marks terminal SUCCEEDED from %s and confirms shipments', async (source) => {
      const feedHistory = 'Status: Done Number of records processed from this upload: 1 Number of records that were activated: 1 Number of records with errors: 0';
      const processingReport = '\ufeffNumber of records processed\t1\r\nNumber of records successful\t1\r\n';
      repository.findById.mockResolvedValue({
        _id: submissionId, commandId, status: 'SUBMITTED', amazonBatchId: '123',
        shipmentIds: [shipmentId1],
        rowCount: 1,
        rows: [{ shipmentId: shipmentId1, externalOrderId: 'order-a', trackingNumber: 'track-a' }],
      });

      repository.updateById.mockImplementationOnce(async (_id, patch) => ({
        _id: submissionId, rowCount: 1,
        shipmentIds: [shipmentId1],
        rows: [{ shipmentId: shipmentId1, externalOrderId: 'order-a', trackingNumber: 'track-a' }],
        ...patch,
      }));

      extensionCommandRepository.updateClaimed.mockResolvedValue({
        _id: commandId,
        status: 'SUCCEEDED',
      });

      shipmentPublic.updateMarketplaceConfirmation.mockResolvedValue({ modifiedCount: 1 });

      const res = await service.markTerminal(
        commandId,
        submissionId,
        {
          clientId: 'client-1',
          label: 'label-1',
          leaseToken,
          ...(source === 'raw report' ? { result: { processingReport } }
            : source === 'raw history' ? { result: { feedHistory } }
              : { status: 'SUCCEEDED', result: { importedCount: 1, failedCount: 0, diagnostics: [feedHistory] } }),
        },
        authExtension
      );

      expect(repository.updateById).toHaveBeenCalledWith(
        submissionId,
        expect.objectContaining({ status: 'SUCCEEDED' }),
        { expectedStatus: 'SUBMITTED' },
      );
      expect(extensionCommandRepository.updateClaimed).toHaveBeenCalledWith(
        expect.objectContaining({
          commandId,
          patch: expect.objectContaining({ status: 'SUCCEEDED' }),
          unset: { activeOrderKey: 1 },
        })
      );
      expect(shipmentPublic.updateMarketplaceConfirmation).toHaveBeenCalledWith(
        [shipmentId1],
        expect.objectContaining({ status: 'CONFIRMED' })
      );
      expect(res.status).toBe('SUCCEEDED');
    });

    it.each(['legacy diagnostics', 'raw report'])('stores a long report from %s and applies mixed results only to matching shipments', async (source) => {
      const report = [
        '\tNumber of records processed\t\t2',
        '\tNumber of records successful\t\t1',
        'original-record-number\torder-id\torder-item-id\terror-code\terror-type\terror-message',
        `2\torder-b\titem-b\t18028\tError\t${'Tracking update rejected. '.repeat(60)}`,
      ].join('\n');
      const snapshot = {
        _id: submissionId, commandId, shopId, agentId, status: 'SUBMITTED', amazonBatchId: '123',
        shipmentIds: [shipmentId1, shipmentId2, 'third-shipment'], rowCount: 2,
        rows: [
          { shipmentId: shipmentId1, externalOrderId: 'order-a', externalItemId: 'item-a', trackingNumber: 'track-a' },
          { shipmentId: 'third-shipment', externalOrderId: 'order-a', externalItemId: 'item-c', trackingNumber: 'track-a' },
          { shipmentId: shipmentId2, externalOrderId: 'order-b', externalItemId: 'item-b', trackingNumber: 'track-b' },
        ],
        tsv: 'order-id\torder-item-id\ttracking-number\norder-a\t\ttrack-a\norder-b\titem-b\ttrack-b\n',
      };
      repository.findById.mockResolvedValue(snapshot);
      repository.updateById.mockImplementationOnce(async (_id, patch) => ({ ...snapshot, ...patch }));
      extensionCommandRepository.updateClaimed.mockResolvedValueOnce({ _id: commandId });

      const { error, value: callback } = terminalBodySchema.validate({
        clientId: 'client-1', label: 'label-1', leaseToken,
        ...(source === 'raw report'
          ? { result: { processingReport: report } }
          : { status: 'FAILED', result: { diagnostics: [report] } }),
      });
      expect(error).toBeUndefined();
      const result = await service.markTerminal(commandId, submissionId, callback, authExtension);

      expect(result).toMatchObject({ status: 'PARTIAL_FAILED', result: { importedCount: 1, failedCount: 1 } });
      const patch = repository.updateById.mock.calls[0][1];
      expect(patch.result.processingReport).toBe(report);
      expect(patch.errorMessage.length).toBeLessThanOrEqual(1000);
      expect(extensionCommandRepository.updateClaimed).toHaveBeenCalledWith(expect.objectContaining({
        patch: expect.objectContaining({ status: 'PARTIAL_FAILED', result: { importedCount: 1, failedCount: 1 } }),
      }));
      expect(shipmentPublic.updateMarketplaceConfirmation).toHaveBeenCalledWith(
        [shipmentId1, 'third-shipment'], expect.objectContaining({ status: 'CONFIRMED' }),
      );
      expect(shipmentPublic.updateMarketplaceConfirmation).toHaveBeenCalledWith(
        [shipmentId2], expect.objectContaining({ status: 'FAILED' }),
      );
      repository.findById.mockResolvedValueOnce({ ...snapshot, ...patch });
      extensionCommandRepository.findCommandById.mockResolvedValueOnce({ agentId, leaseTokenHash, status: 'PARTIAL_FAILED' });
      const replay = await service.markTerminal(commandId, submissionId, callback, authExtension);
      expect(replay.status).toBe('PARTIAL_FAILED');
      expect(repository.updateById).toHaveBeenCalledTimes(1);
      expect(shipmentPublic.updateMarketplaceConfirmation).toHaveBeenCalledTimes(2);
    });

    it.each([
      { feedHistory: '123 DONE', processingReport: '<html>Sign in</html>' },
      { feedHistory: '123 PROCESSING Number of records that were activated: 1 Number of records with errors: 0' },
      { feedHistory: '123 DONE Number of records with errors: 1' },
      { processingReport: 'Number of records processed\t2\nNumber of records successful\t1' },
    ])('keeps a batch waiting when the extension sends incomplete raw evidence %#', async (evidence) => {
      extensionCommandRepository.findCommandById.mockResolvedValue({ agentId, leaseTokenHash, status: 'WAITING_AMAZON' });
      repository.findById.mockResolvedValue({
        _id: submissionId, commandId, status: 'WAITING_AMAZON', amazonBatchId: '123',
        rowCount: 1, shipmentIds: [shipmentId1],
        rows: [{ shipmentId: shipmentId1, externalOrderId: 'order-a' }],
      });

      await expect(service.markTerminal(commandId, submissionId, {
        clientId: 'client-1', leaseToken, result: evidence,
      }, authExtension)).resolves.toMatchObject({ status: 'WAITING_AMAZON' });
      expect(repository.updateById).not.toHaveBeenCalled();
      expect(shipmentPublic.updateMarketplaceConfirmation).not.toHaveBeenCalled();
    });

    it('waits for complete processing results before finalizing shipments', async () => {
      const report = [
        '\tNumber of records processed\t\t2',
        '\tNumber of records successful\t\t1',
        'original-record-number\torder-id\torder-item-id\terror-code\terror-type\terror-message',
        '2\torder-b\titem-b\t18028\tError\tTracking update rejected',
      ].join('\n');
      const snapshot = {
        _id: submissionId, commandId, status: 'WAITING_AMAZON', amazonBatchId: '123', rowCount: 3,
        shipmentIds: [shipmentId1, shipmentId2, 'third-shipment'],
        rows: [
          { shipmentId: shipmentId1, externalOrderId: 'order-a', externalItemId: 'item-a', trackingNumber: 'track-a' },
          { shipmentId: shipmentId2, externalOrderId: 'order-b', externalItemId: 'item-b', trackingNumber: 'track-b' },
          { shipmentId: 'third-shipment', externalOrderId: 'order-c', externalItemId: 'item-c', trackingNumber: 'track-c' },
        ],
      };
      extensionCommandRepository.findCommandById.mockResolvedValue({ agentId, leaseTokenHash, status: 'WAITING_AMAZON' });
      repository.findById.mockResolvedValue(snapshot);
      repository.updateById.mockImplementation(async (_id, patch) => ({ ...snapshot, ...patch }));
      extensionCommandRepository.updateClaimed.mockResolvedValue({ _id: commandId, status: 'PARTIAL_FAILED' });
      const callback = { clientId: 'client-1', leaseToken, status: 'FAILED' };

      await expect(service.markTerminal(commandId, submissionId, {
        ...callback, result: { processingReport: report },
      }, authExtension)).rejects.toMatchObject({ statusCode: 409 });
      const completeReport = report.replace('processed\t\t2', 'processed\t\t3').replace('successful\t\t1', 'successful\t\t2');
      await expect(service.markTerminal(commandId, submissionId, {
        ...callback, result: { processingReport: completeReport.split('\n').slice(0, -1).join('\n') },
      }, authExtension)).rejects.toMatchObject({ statusCode: 409 });
      const contradictoryReport = [
        completeReport,
        '1\torder-a\titem-a\t18028\tError\tTracking update rejected',
        '3\torder-c\titem-c\t18028\tError\tTracking update rejected',
      ].join('\n');
      await expect(service.markTerminal(commandId, submissionId, {
        ...callback, result: { processingReport: contradictoryReport },
      }, authExtension)).rejects.toMatchObject({ statusCode: 409 });
      expect(repository.updateById).not.toHaveBeenCalled();
      expect(extensionCommandRepository.updateClaimed).not.toHaveBeenCalled();
      expect(shipmentPublic.updateMarketplaceConfirmation).not.toHaveBeenCalled();

      const result = await service.markTerminal(commandId, submissionId, {
        ...callback, result: { processingReport: completeReport },
      }, authExtension);

      expect(result).toMatchObject({ status: 'PARTIAL_FAILED', result: { importedCount: 2, failedCount: 1 } });
      expect(shipmentPublic.updateMarketplaceConfirmation).toHaveBeenCalledWith(
        [shipmentId1, 'third-shipment'], expect.objectContaining({ status: 'CONFIRMED', expectedSubmissionId: submissionId }),
      );
      expect(shipmentPublic.updateMarketplaceConfirmation).toHaveBeenCalledWith(
        [shipmentId2], { status: 'FAILED', expectedSubmissionId: submissionId },
      );
    });

    it.each([0, 1])('keeps reportless DONE retryable with an unsupported imported count of %i', async (importedCount) => {
      const snapshot = {
        _id: submissionId, commandId, status: 'SUBMITTED', amazonBatchId: '123', rowCount: 1,
        shipmentIds: [shipmentId1],
        rows: [{ shipmentId: shipmentId1, externalOrderId: 'order-a' }],
      };
      repository.findById.mockResolvedValue(snapshot);
      extensionCommandRepository.updateClaimed.mockResolvedValueOnce({ _id: commandId, status: 'WAITING_AMAZON' });

      await expect(service.markTerminal(commandId, submissionId, {
        clientId: 'client-1', leaseToken, status: 'SUCCEEDED', result: { importedCount, failedCount: 0 },
      }, authExtension)).rejects.toMatchObject({ statusCode: 409 });

      expect(repository.updateById).not.toHaveBeenCalled();
      expect(extensionCommandRepository.updateClaimed).toHaveBeenCalledWith(expect.objectContaining({
        commandId,
        patch: { status: 'WAITING_AMAZON', leaseExpiresAt: null },
      }));
      expect(shipmentPublic.updateMarketplaceConfirmation).not.toHaveBeenCalled();
    });

    it('waits for row evidence when a DONE history row links to an error report', async () => {
      const snapshot = {
        _id: submissionId, commandId, status: 'WAITING_AMAZON', submittedAt: new Date(), amazonBatchId: '123456789',
        rowCount: 2, shipmentIds: [shipmentId1, shipmentId2],
      };
      extensionCommandRepository.findCommandById.mockResolvedValue({ agentId, leaseTokenHash, status: 'WAITING_AMAZON' });
      repository.findById.mockResolvedValue(snapshot);
      repository.updateById.mockImplementation(async (_id, patch) => ({ ...snapshot, ...patch }));
      extensionCommandRepository.updateClaimed.mockResolvedValue({ _id: commandId, status: 'FAILED' });

      await expect(service.markTerminal(commandId, submissionId, {
        clientId: 'client-1', leaseToken, status: 'FAILED', result: {
          importedCount: 0, failedCount: 2, diagnostics: ['123456789 DONE View Error Report Number of records with errors: 2'],
        },
      }, authExtension)).rejects.toMatchObject({ statusCode: 409 });
      expect(repository.updateById).not.toHaveBeenCalled();
      expect(shipmentPublic.updateMarketplaceConfirmation).not.toHaveBeenCalled();
    });

    it.each([
      { status: 'FAILED', result: { diagnostics: ['123456789 CANCELLED'] } },
      { result: { feedHistory: '123456789\tDec 11, 2026\tCANCELLED' } },
    ])('fails every shipment when Amazon explicitly rejects the full feed (%#)', async (evidence) => {
      const snapshot = {
        _id: submissionId, commandId, status: 'SUBMITTED', submittedAt: new Date(), amazonBatchId: '123456789',
        rowCount: 2, shipmentIds: [shipmentId1, shipmentId2],
      };
      repository.findById.mockResolvedValue(snapshot);
      repository.updateById.mockImplementationOnce(async (_id, patch) => ({ ...snapshot, ...patch }));
      extensionCommandRepository.updateClaimed.mockResolvedValueOnce({ _id: commandId, status: 'FAILED' });

      const result = await service.markTerminal(commandId, submissionId, {
        clientId: 'client-1', leaseToken, ...evidence,
      }, authExtension);

      expect(result).toMatchObject({ status: 'FAILED', result: { importedCount: 0, failedCount: 2 } });
      expect(shipmentPublic.updateMarketplaceConfirmation).toHaveBeenCalledWith(
        [shipmentId1, shipmentId2], { status: 'FAILED', expectedSubmissionId: submissionId },
      );
    });

    it('marks terminal FAILED when Amazon rejects feed', async () => {
      repository.findById.mockResolvedValue({
        _id: submissionId, commandId, status: 'PENDING',
        shipmentIds: [shipmentId1],
        rowCount: 1,
      });

      repository.updateById.mockResolvedValue({
        _id: submissionId,
        status: 'FAILED',
        rowCount: 1,
        shipmentIds: [shipmentId1],
        result: { importedCount: 0, failedCount: 1, diagnostics: ['Invalid tracking number'] },
      });

      extensionCommandRepository.updateClaimed.mockResolvedValue({
        _id: commandId,
        status: 'FAILED',
      });

      shipmentPublic.updateMarketplaceConfirmation.mockResolvedValue({ modifiedCount: 1 });

      const res = await service.markTerminal(
        commandId,
        submissionId,
        {
          clientId: 'client-1',
          label: 'label-1',
          leaseToken,
          status: 'FAILED',
          result: { importedCount: 0, failedCount: 1, diagnostics: ['Invalid tracking number'] },
        },
        authExtension
      );

      expect(repository.updateById).toHaveBeenCalledWith(
        submissionId,
        expect.objectContaining({ status: 'FAILED' }),
        { expectedStatus: 'PENDING' },
      );
      expect(shipmentPublic.updateMarketplaceConfirmation).toHaveBeenCalledWith(
        [shipmentId1],
        expect.objectContaining({ status: 'FAILED' })
      );
      expect(res.status).toBe('FAILED');
    });
  });
});

test('rejects tracking upload through a paused agent before reserving shipments', async () => {
  jest.clearAllMocks();
  authPublic.canAccessScope.mockReturnValue(true);
  extensionCommandRepository.findAgentById.mockResolvedValue({ _id: 'agent', shopId: 'shop', paused: true });
  await expect(service.createSubmission({ shopId: 'shop', agentId: 'agent', shipmentIds: ['item'] },
    { tokenType: 'USER' })).rejects.toMatchObject({ statusCode: 409 });
  expect(shipmentPublic.findByIds).not.toHaveBeenCalled();
  expect(extensionCommandRepository.createCommand).not.toHaveBeenCalled();
});
