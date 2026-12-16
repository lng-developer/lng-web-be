jest.mock('../../../src/shared/utils/distributedLock', () => ({ withDistributedLock: jest.fn() }));
jest.mock('../../../src/modules/mapping/public', () => ({ isVendorSelectionSyncPending: jest.fn() }));

jest.mock('../../../src/modules/production/public', () => ({
  isReadyExceptCase: jest.fn(),
  getTaskById: jest.fn(),
  getTasksByOrderId: jest.fn(),
  listTasks: jest.fn(),
  markSentToVendor: jest.fn(),
}));

jest.mock('../../../src/modules/auth/public', () => ({
  canAccessScope: jest.fn(),
}));

jest.mock('../../../src/modules/order/public', () => ({
  getAutoCaseMode: jest.fn(),
  reconcileOrderCases: jest.fn(),
  hasBlockingOrderCase: jest.fn(),
  ensureOpenOrderCase: jest.fn(),
  personalSellerItemIds: jest.fn(),
  assertMarketplaceAllowsFulfillment: jest.fn(),
  findById: jest.fn(),
  listItemsByOrder: jest.fn(),
}));

jest.mock('../../../src/modules/media/public', () => ({
  getPublicAssetUrl: jest.fn(),
}));

jest.mock('../../../src/modules/customization/public', () => ({
  getByOrderItem: jest.fn(),
}));

jest.mock('../../../src/modules/vendor/public', () => ({
  listActiveVendorCostCentersByIds: jest.fn(),
  getVendorProductById: jest.fn(),
  getVendorProductOptions: jest.fn(),
  getVendorProductionLines: jest.fn(),
  getBurgerprintsShipping: jest.fn(),
  resolveBurgerprintsCatalogSkus: jest.fn(),
  assertTwinklprintStock: jest.fn(),
  createTwinklprintOrder: jest.fn(),
  getTwinklprintOrder: jest.fn(),
  placeTwinklprintOrder: jest.fn(),
  getVendorIntegrationAssignment: jest.fn(),
  getVendorIntegrationCredential: jest.fn(),
}));

jest.mock('../../../src/modules/shipment/public', () => ({
  ensureFromVendorSubmission: jest.fn(),
  getShipmentByOrderItem: jest.fn(),
}));

jest.mock('../../../src/modules/finance/public', () => ({ updateActualVendorCost: jest.fn() }));

jest.mock('../../../src/modules/notification/public', () => ({
  notify: jest.fn(),
}));

jest.mock('../../../src/modules/audit/public', () => ({
  record: jest.fn(),
}));

jest.mock('../../../src/shared/utils/logger', () => ({
  warn: jest.fn(),
}));

jest.mock('../../../src/modules/vendorSubmission/repositories/vendorSubmission.repository', () => ({
  listCostBundle: jest.fn(),
  claimTwinklprintPlace: jest.fn(),
  finishTwinklprintPlace: jest.fn(),
  recordTwinklprintReadback: jest.fn(),
  findClaimedBundleOwner: jest.fn(),
  findCaseSubmission: jest.fn(),
  latestForRematch: jest.fn(),
  findQcDispatchState: jest.fn(),
  quarantineStaleClaim: jest.fn(),
  listMerchizeImports: jest.fn(),
  updateMerchizeImport: jest.fn(),
  listPendingVendorCosts: jest.fn(),
  recordVendorCostCheck: jest.fn(),
  saveSubmittedVendorCost: jest.fn(),
  recordVendorOrderCode: jest.fn(),
  create: jest.fn(),
  findActiveByProductionTask: jest.fn(),
  findById: jest.fn(),
  findByOrderItemId: jest.fn(),
  findByProductionTaskId: jest.fn(),
  listLatestByProductionTaskIds: jest.fn(),
  list: jest.fn(),
  claimReadyForSubmit: jest.fn(),
  transitionClaim(row, patch) { return this.transitionStatus(row._id, ['SUBMITTING'], patch); },
  transitionStatus: jest.fn(),
  updateById: jest.fn(),
}));

jest.mock('../../../src/modules/vendorSubmission/services/submitAdapters/registry', () => ({
  getAdapter: jest.fn(),
}));

jest.mock('../../../src/modules/vendorSubmission/services/vendorOrderId.service', () => ({ allocate: jest.fn() }));
const vendorOrderId = require('../../../src/modules/vendorSubmission/services/vendorOrderId.service');

const config = require('../../../src/config');
const mappingPublic = require('../../../src/modules/mapping/public');
const { withDistributedLock } = require('../../../src/shared/utils/distributedLock');
const productionPublic = require('../../../src/modules/production/public');
const authPublic = require('../../../src/modules/auth/public');
const orderPublic = require('../../../src/modules/order/public');
const mediaPublic = require('../../../src/modules/media/public');
const vendorPublic = require('../../../src/modules/vendor/public');
const financePublic = require('../../../src/modules/finance/public');
const shipmentPublic = require('../../../src/modules/shipment/public');
const notificationPublic = require('../../../src/modules/notification/public');
const auditPublic = require('../../../src/modules/audit/public');
const logger = require('../../../src/shared/utils/logger');
const repository = require('../../../src/modules/vendorSubmission/repositories/vendorSubmission.repository');
const submitRegistry = require('../../../src/modules/vendorSubmission/services/submitAdapters/registry');
const service = require('../../../src/modules/vendorSubmission/services/vendorSubmission.service');

describe('vendorSubmission.service', () => {
  test('Seller cannot open another SKU owner submission with a global read grant', async () => {
    orderPublic.personalSellerItemIds.mockResolvedValue(['own-item']);
    repository.findById.mockResolvedValue({ _id: '660000000000000000120001', orderItemId: 'other-item', shopId: 'same-shop' });
    await expect(service.getSubmission('660000000000000000120001', { permissions: ['VENDOR_SUBMISSIONS:READ'] })).rejects.toMatchObject({ statusCode: 403 });
    orderPublic.personalSellerItemIds.mockReset();
  });
  const submissionId = '660000000000000000120001';
  const productionTaskId = '660000000000000000120002';
  const orderId = '660000000000000000120003';
  const orderItemId = '660000000000000000120004';
  const shopId = '660000000000000000120005';
  const fulfillmentPlanId = '660000000000000000120006';
  const vendorProductId = '660000000000000000120007';
  const vendorCostCenterId = '660000000000000000120008';
  const actorId = '660000000000000000120009';
  const assignedStaffId = '660000000000000000120014';
  const vendorId = '660000000000000000120015';

  const readyTask = {
    id: productionTaskId,
    orderId,
    orderItemId,
    shopId,
    fulfillmentPlanId,
    vendorProduct: {
      id: vendorProductId,
      code: 'PRODUCT_1',
      name: 'Product 1',
      vendor: { id: vendorId, providerKey: 'MERCHIZE', name: 'Merchize' },
    },
    vendorCostCenter: { id: vendorCostCenterId, code: 'CC_1', standardSize: 'M' },
    orderItem: { sku: 'J2508-TS1S-05032026-335', title: 'Senior Mom Shirt' },
    listing: { id: '660000000000000000120010', sku: 'LISTING-1', previewAssetId: '660000000000000000120016' },
    internalTemplate: { id: '660000000000000000120011', code: 'TS1S' },
    fileChecks: [{
      id: '660000000000000000120012',
      slotKey: 'FRONT',
      outputAssetId: '660000000000000000120013',
      localPath: 'C:\\tmp\\secret.png',
      providerSecret: 'secret',
    }],
    status: 'READY_TO_SEND_VENDOR',
  };

  const submission = {
    _id: submissionId,
    productionTaskId,
    orderId,
    orderItemId,
    shopId,
    fulfillmentPlanId,
    vendorProductId,
    vendorCostCenterId,
    status: 'READY',
    payloadSnapshot: {
      orderItem: readyTask.orderItem,
      fileChecks: readyTask.fileChecks,
      vendorProduct: readyTask.vendorProduct,
    },
  };

  beforeEach(() => {
    jest.resetAllMocks();
    orderPublic.hasBlockingOrderCase.mockImplementation(async order => order?.caseStatus === 'OPEN');
    orderPublic.getAutoCaseMode.mockReturnValue('off');
    withDistributedLock.mockImplementation(async (_key, run) => run());
    mappingPublic.isVendorSelectionSyncPending.mockResolvedValue(false);
    vendorOrderId.allocate.mockResolvedValue('113-TEST-ORDER');
    productionPublic.getTaskById.mockResolvedValue(readyTask);
    productionPublic.getTasksByOrderId.mockResolvedValue([]);
    productionPublic.listTasks.mockResolvedValue({
      items: [{ id: productionTaskId }],
      total: 1,
      page: 1,
      limit: 50,
    });
    productionPublic.markSentToVendor.mockResolvedValue({ id: productionTaskId, status: 'SENT_TO_VENDOR' });
    mediaPublic.getPublicAssetUrl.mockImplementation(async (assetId) => `https://vendor-cdn.example/${assetId}.png`);
    shipmentPublic.ensureFromVendorSubmission.mockResolvedValue({ id: '660000000000000000120099' });
    authPublic.canAccessScope.mockReturnValue(true);
    repository.findActiveByProductionTask.mockResolvedValue(null);
    repository.create.mockResolvedValue(submission);
    repository.findById.mockResolvedValue(submission);
    repository.claimReadyForSubmit.mockImplementation(async (_id, patch) => ({
      ...submission, status: 'SUBMITTING', provider: patch.provider,
      submitOperationKey: patch.operationKey, submitClaimedAt: patch.claimedAt,
    }));
    repository.transitionStatus.mockImplementation(async (_id, _from, patch) => ({ ...submission, ...patch }));
    repository.listLatestByProductionTaskIds.mockResolvedValue([]);
    repository.updateById.mockImplementation(async (_id, patch) => ({ ...submission, ...patch }));
    orderPublic.findById.mockResolvedValue({ _id: orderId, assignedStaffIds: [assignedStaffId] });
    vendorPublic.getVendorIntegrationCredential.mockResolvedValue({
      vendorId, providerKey: 'MERCHIZE', baseUrl: 'https://vendor.example', accessToken: 'token',
    });
    vendorPublic.getVendorIntegrationAssignment.mockResolvedValue({ providerKey: 'MERCHIZE', status: 'CONNECTED' });
    vendorPublic.resolveBurgerprintsCatalogSkus.mockResolvedValue([]);
    notificationPublic.notify.mockResolvedValue({ delivered: true, id: 'notification-1' });
    submitRegistry.getAdapter.mockReturnValue({
      provider: 'MERCHIZE',
      buildPayload: jest.fn(() => ({
        order_id: '113-TEST-ORDER',
        shipping_info: { full_name: 'Jane Buyer', address_1: '123 Main', city: 'Boise', state: 'ID', postcode: '83701', country: 'US' },
        items: [{ merchize_sku: 'MZ-SKU', image: 'https://cdn.example/mockup.jpg', design_front: 'https://cdn.example/front.png', attributes: [{ name: 'Size', option: 'M' }] }],
      })),
      validatePayload: jest.fn(),
      submitPayload: jest.fn(async () => ({
        provider: 'MERCHIZE',
        externalId: 'MZ-ORDER-1',
        response: { success: true, data: { _id: 'MZ-ORDER-1' } },
      })),
    });
  });

  test.each(['markSubmitted', 'retry', 'submitToVendor'])('%s blocks marketplace cancellation before vendor writes', async (method) => {
    orderPublic.assertMarketplaceAllowsFulfillment.mockRejectedValue(new Error('Etsy cancellation requires review'));
    const operation = method === 'markSubmitted'
      ? service[method](submissionId, { permissions: ['VENDOR_SUBMISSIONS:WRITE'] })
      : service[method](submissionId, {}, { permissions: ['VENDOR_SUBMISSIONS:WRITE'] });
    await expect(operation).rejects.toThrow('Etsy cancellation requires review');
    expect(repository.updateById).not.toHaveBeenCalled();
    expect(repository.claimReadyForSubmit).not.toHaveBeenCalled();
    expect(submitRegistry.getAdapter).not.toHaveBeenCalled();
  });

  test('does not send a group containing another blocked item', async () => {
    const sibling = { ...submission, _id: '660000000000000000120088', orderItemId: '660000000000000000120077' };
    const bundle = { ...submission, payloadSnapshot: { ...submission.payloadSnapshot,
      bundledSubmissionIds: [submissionId, sibling._id], bundledItems: [submission.payloadSnapshot, sibling.payloadSnapshot] } };
    orderPublic.assertMarketplaceAllowsFulfillment.mockResolvedValue({ _id: orderId, caseStatus: 'OPEN', hasBlockingCase: true });
    orderPublic.hasBlockingOrderCase.mockImplementation(async (_, scope) => String(scope.orderItemId) === sibling.orderItemId);
    repository.findById.mockImplementation(async id => id === sibling._id ? sibling : bundle);
    repository.claimReadyForSubmit.mockResolvedValue({ ...bundle, status: 'SUBMITTING' });
    repository.transitionStatus.mockImplementation(async (_id, _from, patch) => ({ ...bundle, ...patch }));
    await expect(service.submitToVendor(submissionId, { dryRun: false }, { system: true })).rejects.toMatchObject({ statusCode: 409 });
    expect(submitRegistry.getAdapter.mock.results[0].value.submitPayload).not.toHaveBeenCalled();
    expect(orderPublic.ensureOpenOrderCase).not.toHaveBeenCalled();
  });

  test('reconciliation replaces an unresolved receipt with a confirmed failure and never reposts', async () => {
    orderPublic.getAutoCaseMode.mockReturnValue('live');
    repository.findById.mockResolvedValue({ ...submission, status: 'NEEDS_REVIEW' });
    repository.findCaseSubmission.mockResolvedValue({ ...submission, status: 'FAILED', failedAt: new Date() });
    const result = await service.reconcile(submissionId, { outcome: 'REMOTE_NOT_FOUND' }, { system: true });
    expect(result.status).toBe('FAILED');
    expect(orderPublic.reconcileOrderCases).toHaveBeenCalledWith(expect.arrayContaining([
      expect.objectContaining({ state: 'CLEARED', reasonCode: 'VENDOR_NEEDS_REVIEW' }),
      expect.objectContaining({ state: 'ACTIVE', reasonCode: 'VENDOR_SUBMIT_FAILED' }),
    ]));
    expect(repository.claimReadyForSubmit).not.toHaveBeenCalled();
  });

  test('quarantines a timeout with response data from manual submit without converting it to rejection', async () => {
    const failure = Object.assign(new Error('gateway timeout'), { statusCode: 504, details: { response: { error: 'timeout' } } });
    submitRegistry.getAdapter.mockReturnValue({
      provider: 'MERCHIZE', buildPayload: () => ({}), validatePayload: () => {}, submitPayload: async () => { throw failure; },
    });
    await expect(service.submitToVendor(submissionId, { dryRun: false }, { system: true })).rejects.toThrow('gateway timeout');
    expect(repository.transitionStatus).toHaveBeenLastCalledWith(submissionId, ['SUBMITTING'],
      expect.objectContaining({ status: 'NEEDS_REVIEW' }));
    expect(orderPublic.ensureOpenOrderCase).not.toHaveBeenCalled();
  });

  test('marks a server-initiated rematch then verifies the replacement against the latest task before dispatch', async () => {
    orderPublic.getAutoCaseMode.mockReturnValue('live');
    const old = { ...submission, vendorProductId: 'old', selectionChangedAt: new Date() };
    repository.findById.mockResolvedValueOnce(old);
    await service.cancel(submissionId, {}, { source: 'MAPPING_OVERRIDE', system: true });
    const cancelled = { ...old, ...repository.transitionStatus.mock.calls[0][2] };
    expect(cancelled.rematchRequested).toBe(true);
    repository.latestForRematch.mockResolvedValue(cancelled);
    const replacement = '660000000000000000120088';
    repository.create.mockImplementation(async payload => ({ ...payload, _id: replacement }));
    await service.createFromProductionTask(productionTaskId, { system: true });
    const next = { ...repository.create.mock.calls[0][0], _id: replacement };
    expect(next.replacesSubmissionId).toBe(submissionId);
    repository.findById.mockResolvedValue(next);
    repository.findCaseSubmission.mockResolvedValue(cancelled);
    orderPublic.assertMarketplaceAllowsFulfillment.mockResolvedValue({ _id: orderId, hasBlockingCase: true });
    orderPublic.hasBlockingOrderCase.mockImplementation(async (_, scope) => scope.action !== 'REMAP' || scope.replacesSubmissionId !== submissionId);
    productionPublic.getTasksByOrderId.mockResolvedValue([readyTask]);
    repository.claimReadyForSubmit.mockResolvedValue({ ...next, status: 'SUBMITTING' });
    repository.transitionStatus.mockImplementation(async (_id, _from, patch) => ({ ...next, ...patch }));
    await expect(service.submitToVendor(replacement, { dryRun: false }, { system: true })).resolves.toMatchObject({ status: 'SUBMITTED' });
    expect(submitRegistry.getAdapter.mock.results[0].value.submitPayload).toHaveBeenCalledTimes(1);
  });

  test('an unchecked address stops a resend before READY', async () => {
    repository.findById.mockResolvedValue({ ...submission, status: 'FAILED', provider: 'PRINTWAY' });
    orderPublic.assertMarketplaceAllowsFulfillment.mockResolvedValue({ addressValidationStatus: 'NOT_CHECKED', shippingAddress: { countryCode: 'US' } });
    orderPublic.listItemsByOrder.mockResolvedValue([{ id: orderItemId }]);
    await expect(service.retry(submissionId, { resend: true }, { system: true })).rejects.toMatchObject({ statusCode: 409 });
    expect(repository.transitionStatus).not.toHaveBeenCalled();
  });

  test('restores FAILED using the updated snapshot version when claiming fails before resend', async () => {
    const failed = { ...submission, status: 'FAILED', provider: 'PRINTWAY', __v: 3 };
    const ready = { ...failed, status: 'READY', __v: 4, payloadSnapshot: { ...failed.payloadSnapshot, orderSnapshot: { shippingAddress: { city: 'Old' } } } };
    repository.findById.mockResolvedValueOnce(failed).mockResolvedValue(ready);
    repository.transitionStatus.mockResolvedValueOnce(ready).mockImplementation(async (_id, _from, patch) => ({ ...ready, ...patch, __v: 5 }));
    const current = { addressValidationStatus: 'VALID', shippingAddress: { city: 'New', countryCode: 'US' } };
    orderPublic.findById.mockResolvedValue(current);
    orderPublic.assertMarketplaceAllowsFulfillment.mockResolvedValue(current);
    orderPublic.listItemsByOrder.mockResolvedValue([{ id: orderItemId }]);
    vendorPublic.getVendorIntegrationAssignment.mockResolvedValue({ providerKey: 'PRINTWAY', status: 'CONNECTED' });
    repository.claimReadyForSubmit.mockResolvedValue(null);
    await expect(service.retry(submissionId, { resend: true }, { accountId: actorId, permissions: ['VENDOR_SUBMISSIONS:WRITE'] }))
      .rejects.toMatchObject({ statusCode: 409 });
    expect(repository.transitionStatus.mock.calls[1][2].payloadSnapshot.orderSnapshot.shippingAddress.city).toBe('New');
    expect(repository.transitionStatus.mock.calls[1][4]).toEqual({ __v: 4 });
    expect(repository.transitionStatus).toHaveBeenLastCalledWith(submissionId, ['READY'], expect.objectContaining({ status: 'FAILED' }), null, { __v: 5 });
  });

  test('declines an injected retry bypass on a normal submit before any claim', async () => {
    orderPublic.hasBlockingOrderCase.mockResolvedValue(true);
    await expect(service.submitToVendor(submissionId, { dryRun: false, action: 'RETRY_VENDOR' },
      { system: true })).rejects.toMatchObject({ statusCode: 409 });
    expect(repository.claimReadyForSubmit).not.toHaveBeenCalled();
  });

  test('rechecks a new blocker after retry moves FAILED to READY', async () => {
    repository.findById.mockResolvedValueOnce({ ...submission, status: 'FAILED', provider: 'PRINTWAY' })
      .mockResolvedValue({ ...submission, __v: 4 });
    repository.transitionStatus.mockResolvedValueOnce({ ...submission, __v: 4 });
    orderPublic.listItemsByOrder.mockResolvedValue([{ id: orderItemId }]);
    orderPublic.assertMarketplaceAllowsFulfillment.mockResolvedValue({ _id: orderId, caseStatus: 'OPEN' });
    orderPublic.hasBlockingOrderCase.mockResolvedValueOnce(false).mockResolvedValue(true);
    await expect(service.retry(submissionId, { resend: true }, { accountId: actorId, permissions: ['VENDOR_SUBMISSIONS:WRITE'] }))
      .rejects.toMatchObject({ statusCode: 409 });
    expect(repository.transitionStatus).toHaveBeenLastCalledWith(submissionId, ['READY'],
      expect.objectContaining({ status: 'FAILED' }), null, expect.objectContaining({ __v: 4 }));
    expect(orderPublic.hasBlockingOrderCase).toHaveBeenCalledTimes(2);
    expect(orderPublic.hasBlockingOrderCase).toHaveBeenLastCalledWith(expect.anything(),
      expect.objectContaining({ action: 'RETRY_VENDOR', orderItemId, vendorSubmissionId: submissionId }));
    expect(repository.claimReadyForSubmit).not.toHaveBeenCalled();
  });

  test('quarantine signals only the persisted ambiguous handoff without a second dispatch', async () => {
    orderPublic.getAutoCaseMode.mockReturnValue('live');
    repository.findQcDispatchState.mockResolvedValue({ ...submission, status: 'SUBMITTING' });
    repository.quarantineStaleClaim.mockResolvedValue({ modifiedCount: 1 });
    repository.findCaseSubmission.mockResolvedValue({ ...submission, status: 'NEEDS_REVIEW', failedAt: new Date() });
    await service.dispatchAfterQc(productionTaskId, { system: true });
    expect(orderPublic.reconcileOrderCases).toHaveBeenCalledWith(expect.arrayContaining([
      expect.objectContaining({ state: 'ACTIVE', reasonCode: 'VENDOR_NEEDS_REVIEW', vendorSubmissionId: submissionId }),
    ]));
    expect(repository.claimReadyForSubmit).not.toHaveBeenCalled();
  });

  test.each(['MANGOTEE', 'PRINTWAY'])('directly resends a failed single-item %s handoff', async (provider) => {
    const failed = { ...submission, status: 'FAILED', provider };
    const ready = { ...failed, status: 'READY' };
    repository.findById.mockResolvedValueOnce(failed).mockResolvedValue(ready);
    orderPublic.listItemsByOrder.mockResolvedValue([{ id: orderItemId }]);
    vendorPublic.getVendorIntegrationAssignment.mockResolvedValue({ providerKey: provider, status: 'CONNECTED' });
    const dispatch = jest.fn().mockResolvedValue({ provider, externalId: 'NEW-VENDOR-ORDER' });
    submitRegistry.getAdapter.mockReturnValue({
      provider, buildPayload: jest.fn(() => ({})), validatePayload: jest.fn(), submitPayload: dispatch,
    });

    await expect(service.retry(submissionId, { resend: true, reason: 'Cause resolved' }, { system: true }))
      .resolves.toMatchObject({ status: 'SUBMITTED', vendorExternalOrderId: 'NEW-VENDOR-ORDER' });
    expect(repository.transitionStatus).toHaveBeenCalledWith(submissionId, ['FAILED'], expect.objectContaining({ status: 'READY' }));
    expect(repository.claimReadyForSubmit).toHaveBeenCalledTimes(1);
    expect(dispatch).toHaveBeenCalledTimes(1);
  });

  test.each([
    [{ status: 'NEEDS_REVIEW' }, [{ id: orderItemId }]],
    [{ vendorExternalOrderId: 'ALREADY-EXISTS' }, [{ id: orderItemId }]],
    [{}, [{ id: orderItemId }, { id: 'another-item' }]],
  ])('refuses direct resend when the vendor outcome or bundle is unsafe (%#)', async (overrides, items) => {
    repository.findById.mockResolvedValue({ ...submission, status: 'FAILED', provider: 'MANGOTEE', ...overrides });
    orderPublic.listItemsByOrder.mockResolvedValue(items);
    await expect(service.retry(submissionId, { resend: true }, { system: true })).rejects.toMatchObject({ statusCode: 409 });
    expect(repository.transitionStatus).not.toHaveBeenCalled();
    expect(repository.claimReadyForSubmit).not.toHaveBeenCalled();
  });

  test('QC routes an LNG task once and defers submission while a sibling is pending', async () => {
    const task = { ...readyTask, qcStatus: 'PASSED', vendorProduct: { vendor: { code: 'LNG_GROUP' } } };
    productionPublic.getTaskById.mockResolvedValue(task);
    productionPublic.getTasksByOrderId.mockResolvedValue([task]);
    orderPublic.listItemsByOrder.mockResolvedValue([{ id: orderItemId }, { id: 'pending-sibling' }]);

    await expect(service.createAndSubmitFromProductionTask(productionTaskId, { system: true }))
      .resolves.toEqual({ deferred: true });
    expect(productionPublic.getTaskById).toHaveBeenCalledTimes(1);
    expect(productionPublic.getTasksByOrderId).toHaveBeenCalledTimes(1);
    expect(repository.create).not.toHaveBeenCalled();
  });

  test('does not directly resend a failed handoff with an active shipment', async () => {
    repository.findById.mockResolvedValue({ ...submission, status: 'FAILED', provider: 'PRINTWAY' });
    orderPublic.listItemsByOrder.mockResolvedValue([{ id: orderItemId }]);
    shipmentPublic.getShipmentByOrderItem.mockResolvedValue({ status: 'TRACKING_PENDING' });
    await expect(service.retry(submissionId, { resend: true }, { system: true })).rejects.toMatchObject({ statusCode: 409 });
    expect(repository.transitionStatus).not.toHaveBeenCalled();
    expect(repository.claimReadyForSubmit).not.toHaveBeenCalled();
  });

  test('creates a ready submission from a ready production task and stores safe snapshot', async () => {
    const result = await service.createFromProductionTask(productionTaskId, {
      permissions: ['VENDOR_SUBMISSIONS:WRITE'],
      accountId: actorId,
    });

    expect(productionPublic.getTaskById).toHaveBeenCalledWith(productionTaskId, {
      permissions: ['VENDOR_SUBMISSIONS:WRITE'],
      accountId: actorId,
    });
    expect(repository.create).toHaveBeenCalledWith(expect.objectContaining({
      productionTaskId,
      orderId,
      orderItemId,
      shopId,
      fulfillmentPlanId,
      vendorProductId,
      vendorCostCenterId,
      status: 'READY',
      statusHistory: [expect.objectContaining({
        status: 'READY',
        actorId,
        reason: 'Created from production task',
        at: expect.any(Date),
      })],
      payloadSnapshot: expect.objectContaining({
        orderItem: readyTask.orderItem,
        vendorProduct: readyTask.vendorProduct,
        vendorCostCenter: readyTask.vendorCostCenter,
      }),
    }));
    expect(JSON.stringify(repository.create.mock.calls[0][0].payloadSnapshot)).not.toContain('localPath');
    expect(JSON.stringify(repository.create.mock.calls[0][0].payloadSnapshot)).not.toContain('providerSecret');
    expect(repository.create.mock.calls[0][0].payloadSnapshot.fileChecks[0].outputVendorUrl)
      .toBe('https://vendor-cdn.example/660000000000000000120013.png');
    expect(mediaPublic.getPublicAssetUrl).toHaveBeenCalledWith('660000000000000000120013', { expiresIn: 604800 });
    expect(mediaPublic.getPublicAssetUrl).toHaveBeenCalledWith('660000000000000000120016', { expiresIn: 86400 });
    expect(repository.create.mock.calls[0][0].payloadSnapshot.listing.previewVendorUrl)
      .toBe('https://vendor-cdn.example/660000000000000000120016.png');
    expect(result).toMatchObject({ id: submissionId, status: 'READY' });
  });

  test('records a submission creation with the account actor and shop scope', async () => {
    await service.createFromProductionTask(productionTaskId, {
      permissions: ['VENDOR_SUBMISSIONS:WRITE'],
      accountId: actorId,
    });

    expect(auditPublic.record).toHaveBeenCalledWith(expect.objectContaining({
      actorType: 'ACCOUNT',
      actorAccountId: actorId,
      action: 'VENDOR_SUBMISSION_CREATED',
      entityType: 'VENDOR_SUBMISSION',
      entityId: submissionId,
      scopeType: 'SHOP',
      scopeId: shopId,
      source: 'HTTP',
    }), {});
    expect(JSON.stringify(auditPublic.record.mock.calls[0][0])).not.toContain('localPath');
  });

  test('create returns existing active submission for the same production task', async () => {
    repository.findActiveByProductionTask.mockResolvedValueOnce(submission);

    const result = await service.createFromProductionTask(productionTaskId, {
      permissions: ['VENDOR_SUBMISSIONS:WRITE'],
    });

    expect(repository.create).not.toHaveBeenCalled();
    expect(result).toMatchObject({ id: submissionId, productionTaskId });
  });

  test('create from non-ready production task returns conflict', async () => {
    productionPublic.getTaskById.mockResolvedValueOnce({ ...readyTask, status: 'QC_PENDING' });

    await expect(service.createFromProductionTask(productionTaskId, {
      permissions: ['VENDOR_SUBMISSIONS:WRITE'],
    })).rejects.toMatchObject({ statusCode: 409, code: 'CONFLICT_ERROR' });
  });

  test('scoped user cannot create submission for inaccessible shop', async () => {
    authPublic.canAccessScope.mockReturnValueOnce(false);

    await expect(service.createFromProductionTask(productionTaskId, {
      permissions: [],
      scopes: [],
    })).rejects.toMatchObject({ statusCode: 403, code: 'AUTHORIZATION_ERROR' });
  });

  test('payload preview excludes localPath and provider secrets', async () => {
    const result = await service.getPayloadPreview(submissionId, { permissions: ['VENDOR_SUBMISSIONS:READ'] });

    expect(result).toMatchObject({ orderItem: readyTask.orderItem });
    expect(JSON.stringify(result)).not.toContain('localPath');
    expect(JSON.stringify(result)).not.toContain('providerSecret');
  });

  test('listSubmissions applies scoped shop ids before querying repository', async () => {
    repository.list.mockResolvedValueOnce({
      items: [],
      total: 0,
      page: 1,
      limit: 20,
    });

    await service.listSubmissions({ page: 1, limit: 20 }, {
      permissions: [],
      scopes: [{
        scopeType: 'shop',
        scopeId: shopId,
        permissions: ['VENDOR_SUBMISSIONS:READ'],
      }],
    });

    expect(repository.list).toHaveBeenCalledWith({
      page: 1,
      limit: 20,
      shopIds: [shopId],
    });
  });

  test('mark submitted updates submission and calls production handoff', async () => {
    const result = await service.markSubmitted(submissionId, {
      permissions: ['VENDOR_SUBMISSIONS:WRITE'],
      accountId: actorId,
    });

    expect(repository.updateById).toHaveBeenCalledWith(submissionId, expect.objectContaining({
      status: 'SUBMITTED',
      submittedBy: actorId,
      submittedAt: expect.any(Date),
      statusHistory: [expect.objectContaining({
        status: 'SUBMITTED',
        actorId,
        reason: null,
        at: expect.any(Date),
      })],
    }));
    expect(productionPublic.markSentToVendor).toHaveBeenCalledWith(productionTaskId, submissionId, expect.objectContaining({
      accountId: actorId,
      auditActorType: 'ACCOUNT',
      auditSource: 'HTTP',
    }));
    expect(shipmentPublic.ensureFromVendorSubmission).toHaveBeenCalledWith(submissionId, expect.objectContaining({
      accountId: actorId,
    }));
    expect(result.status).toBe('SUBMITTED');
  });

  test('mark submitted is idempotent when production task is already sent for same submission', async () => {
    repository.findById.mockResolvedValueOnce({ ...submission, status: 'READY' });
    productionPublic.markSentToVendor.mockRejectedValueOnce(Object.assign(new Error('Production task is not ready to send vendor'), {
      statusCode: 409,
      details: { status: 'SENT_TO_VENDOR', vendorSubmissionId: submissionId },
    }));

    const result = await service.markSubmitted(submissionId, {
      permissions: ['VENDOR_SUBMISSIONS:WRITE'],
      accountId: actorId,
    });

    expect(repository.updateById).toHaveBeenCalledWith(submissionId, expect.objectContaining({
      status: 'SUBMITTED',
    }));
    expect(result.status).toBe('SUBMITTED');
  });

  test('mark submitted is idempotent for already submitted submission', async () => {
    repository.findById.mockResolvedValueOnce({ ...submission, status: 'SUBMITTED' });

    const result = await service.markSubmitted(submissionId, { permissions: ['VENDOR_SUBMISSIONS:WRITE'] });

    expect(repository.updateById).not.toHaveBeenCalled();
    expect(productionPublic.markSentToVendor).toHaveBeenCalledWith(
      productionTaskId,
      submissionId,
      expect.any(Object),
    );
    expect(result.status).toBe('SUBMITTED');
  });

  test('mark failed requires non-empty failure reason', async () => {
    await expect(service.markFailed(submissionId, { failureReason: '  ' }, {
      permissions: ['VENDOR_SUBMISSIONS:WRITE'],
    })).rejects.toMatchObject({ statusCode: 400, code: 'VALIDATION_ERROR' });
  });

  test('recheck production task creates or returns ready submission', async () => {
    const result = await service.recheckProductionTask(productionTaskId, {
      permissions: ['VENDOR_SUBMISSIONS:WRITE'],
    });

    expect(productionPublic.getTaskById).toHaveBeenCalledWith(productionTaskId, {
      permissions: ['VENDOR_SUBMISSIONS:WRITE'],
    });
    expect(repository.create).toHaveBeenCalled();
    expect(result).toMatchObject({ id: submissionId, status: 'READY' });
  });

  test('batch recheck ready production tasks returns per-task results', async () => {
    const secondTaskId = '660000000000000000120099';
    productionPublic.listTasks.mockResolvedValueOnce({
      items: [{ id: productionTaskId }, { id: secondTaskId }],
      total: 2,
      page: 1,
      limit: 50,
    });
    productionPublic.getTaskById
      .mockResolvedValueOnce(readyTask)
      .mockResolvedValueOnce({ ...readyTask, id: secondTaskId, status: 'QC_PENDING' });

    const result = await service.recheckReadyProductionTasks({ shopId, limit: 50 }, {
      permissions: ['VENDOR_SUBMISSIONS:WRITE'],
    });

    expect(productionPublic.listTasks).toHaveBeenCalledWith({
      status: 'READY_TO_SEND_VENDOR',
      shopId,
      page: 1,
      limit: 50,
    }, expect.objectContaining({
      permissions: ['VENDOR_SUBMISSIONS:WRITE'],
      system: true,
      source: 'VENDOR_SUBMISSION_RECHECK',
    }));
    expect(result).toMatchObject({
      checked: 2,
      createdOrExisting: 1,
      skipped: 1,
    });
    expect(result.items[0]).toMatchObject({
      productionTaskId,
      submissionId,
      status: 'READY',
    });
    expect(result.items[1]).toMatchObject({
      productionTaskId: secondTaskId,
      errorCode: 'CONFLICT_ERROR',
    });
  });

  test('mark failed appends failure reason to status history', async () => {
    const updatedAt = new Date('2026-07-28T06:00:00.000Z');
    repository.updateById.mockImplementationOnce(async (_id, patch) => ({
      ...submission,
      ...patch,
      updatedAt,
    }));

    const result = await service.markFailed(submissionId, { failureReason: 'Vendor portal rejected payload' }, {
      permissions: ['VENDOR_SUBMISSIONS:WRITE'],
      accountId: actorId,
    });

    expect(repository.updateById).toHaveBeenCalledWith(submissionId, expect.objectContaining({
      status: 'FAILED',
      failedBy: actorId,
      failureReason: 'Vendor portal rejected payload',
      statusHistory: [expect.objectContaining({
        status: 'FAILED',
        actorId,
        reason: 'Vendor portal rejected payload',
        at: expect.any(Date),
      })],
    }));
    expect(result.statusHistory).toEqual([expect.objectContaining({
      status: 'FAILED',
      actorId,
      reason: 'Vendor portal rejected payload',
    })]);
    expect(auditPublic.record).toHaveBeenCalledWith(expect.objectContaining({
      action: 'VENDOR_SUBMISSION_FAILED',
      changes: expect.objectContaining({ reasonProvided: true }),
    }), {});
    expect(notificationPublic.notify).toHaveBeenCalledWith({
      recipientAccountId: assignedStaffId,
      type: 'VENDOR_SUBMISSION_FAILED',
      title: 'Vendor submission failed',
      message: 'A vendor submission for your order failed and needs attention.',
      relatedResource: { type: 'vendorSubmission', id: submissionId },
      deduplicationKey: `VENDOR_SUBMISSION_FAILED:${submissionId}:${assignedStaffId}:${updatedAt.toISOString()}`,
    });
  });

  test('keeps a failure reason in the domain but excludes credential and PII sentinels from audit', async () => {
    const reason = 'credential=sk_failure_SENTINEL customer=private.person@example.test tracking=TRACK-FAIL-9988';

    await service.markFailed(submissionId, { failureReason: reason }, {
      permissions: ['VENDOR_SUBMISSIONS:WRITE'],
      accountId: actorId,
    });

    expect(repository.updateById).toHaveBeenCalledWith(submissionId, expect.objectContaining({
      failureReason: reason,
      statusHistory: [expect.objectContaining({ reason })],
    }));
    const auditPayload = JSON.stringify(auditPublic.record.mock.calls[0][0]);
    expect(auditPayload).not.toContain('sk_failure_SENTINEL');
    expect(auditPayload).not.toContain('private.person@example.test');
    expect(auditPayload).not.toContain('TRACK-FAIL-9988');
  });

  test('distinguishes same-millisecond submission writes and reuses the key for exact persisted replay', async () => {
    const updatedAt = new Date('2026-07-29T03:00:00.000Z');
    repository.updateById
      .mockResolvedValueOnce({ ...submission, status: 'FAILED', updatedAt, __v: 4 })
      .mockResolvedValueOnce({ ...submission, status: 'FAILED', updatedAt, __v: 5 })
      .mockResolvedValueOnce({ ...submission, status: 'FAILED', updatedAt, __v: 5 });

    await service.markFailed(submissionId, { failureReason: 'Vendor rejected payload' }, {
      permissions: ['VENDOR_SUBMISSIONS:WRITE'], worker: true,
    });
    await service.markFailed(submissionId, { failureReason: 'Vendor rejected payload' }, {
      permissions: ['VENDOR_SUBMISSIONS:WRITE'], worker: true,
    });
    await service.markFailed(submissionId, { failureReason: 'Vendor rejected payload' }, {
      permissions: ['VENDOR_SUBMISSIONS:WRITE'], worker: true,
    });

    const keys = auditPublic.record.mock.calls.map(([event]) => event.deduplicationKey);
    expect(keys).toHaveLength(3);
    expect(keys[0]).not.toBe(keys[1]);
    expect(keys[1]).toBe(keys[2]);
  });

  test('skips vendor failure notification when the order has no assignee', async () => {
    orderPublic.findById.mockResolvedValueOnce({ _id: orderId, assignedStaffIds: [] });

    await expect(service.markFailed(submissionId, { failureReason: 'Vendor rejected payload' }, {
      permissions: ['VENDOR_SUBMISSIONS:WRITE'],
    })).resolves.toMatchObject({ status: 'FAILED' });

    expect(notificationPublic.notify).not.toHaveBeenCalled();
  });

  test('notifies every distinct assigned staff member once', async () => {
    orderPublic.findById.mockResolvedValueOnce({ _id: orderId, assignedStaffIds: [assignedStaffId, actorId, assignedStaffId] });
    await service.markFailed(submissionId, { failureReason: 'Rejected payload' }, { permissions: ['VENDOR_SUBMISSIONS:WRITE'], accountId: actorId });
    expect(notificationPublic.notify).toHaveBeenCalledTimes(2);
    expect(notificationPublic.notify.mock.calls.map(([payload]) => payload.recipientAccountId)).toEqual([assignedStaffId, actorId]);
  });

  test('keeps vendor failure persisted when owner lookup fails', async () => {
    orderPublic.findById.mockRejectedValueOnce(Object.assign(new Error('order unavailable'), { code: 'ORDER_UNAVAILABLE' }));

    await expect(service.markFailed(submissionId, { failureReason: 'Vendor rejected payload' }, {
      permissions: ['VENDOR_SUBMISSIONS:WRITE'],
    })).resolves.toMatchObject({ status: 'FAILED' });

    expect(logger.warn).toHaveBeenCalledWith('vendor_submission_notification_failed', {
      submissionId,
      errorCode: 'ORDER_UNAVAILABLE',
    });
  });

  test('keeps vendor failure persisted when notification delivery fails', async () => {
    notificationPublic.notify.mockResolvedValueOnce({ delivered: false, errorCode: 'INTERNAL_SERVER_ERROR' });

    await expect(service.markFailed(submissionId, { failureReason: 'Vendor rejected payload' }, {
      permissions: ['VENDOR_SUBMISSIONS:WRITE'],
    })).resolves.toMatchObject({ status: 'FAILED' });
  });

  test('retry failed submission moves it back to ready and keeps failure evidence', async () => {
    repository.findById.mockResolvedValueOnce({
      ...submission,
      status: 'FAILED',
      failedAt: new Date('2026-07-06T00:00:00.000Z'),
      failureReason: 'Vendor rejected payload',
      statusHistory: [{ status: 'FAILED', reason: 'Vendor rejected payload' }],
    });
    repository.transitionStatus.mockResolvedValueOnce({ ...submission, status: 'READY', failureReason: 'Vendor rejected payload' });

    const result = await service.retry(submissionId, { reason: 'Retry after payload fix' }, {
      permissions: ['VENDOR_SUBMISSIONS:WRITE'],
      accountId: actorId,
    });

    expect(repository.transitionStatus).toHaveBeenCalledWith(submissionId, ['FAILED'], expect.objectContaining({
      status: 'READY',
      failureReason: 'Vendor rejected payload',
      statusHistory: expect.arrayContaining([
        expect.objectContaining({ status: 'READY', actorId, reason: 'Retry after payload fix' }),
      ]),
    }));
    expect(result.status).toBe('READY');
    expect(result.failureReason).toBe('Vendor rejected payload');
    expect(auditPublic.record).toHaveBeenCalledWith(expect.objectContaining({
      action: 'VENDOR_SUBMISSION_RETRIED',
      changes: expect.objectContaining({ reasonProvided: true }),
    }), {});
  });

  test('keeps a retry reason in history but excludes its credential, PII, and tracking sentinels from audit', async () => {
    const reason = 'token=retry_secret_SENTINEL buyer=retry.person@example.test tracking=TRACK-RETRY-8877';
    repository.findById.mockResolvedValueOnce({
      ...submission,
      status: 'FAILED',
      failureReason: 'Vendor rejected payload',
    });

    await service.retry(submissionId, { reason }, {
      permissions: ['VENDOR_SUBMISSIONS:WRITE'],
      accountId: actorId,
    });

    expect(repository.transitionStatus).toHaveBeenCalledWith(submissionId, ['FAILED'], expect.objectContaining({
      statusHistory: [expect.objectContaining({ reason })],
    }));
    const auditPayload = JSON.stringify(auditPublic.record.mock.calls[0][0]);
    expect(auditPayload).not.toContain('retry_secret_SENTINEL');
    expect(auditPayload).not.toContain('retry.person@example.test');
    expect(auditPayload).not.toContain('TRACK-RETRY-8877');
  });

  test('retry rejects non-failed submission', async () => {
    repository.findById.mockResolvedValueOnce({ ...submission, status: 'READY' });

    await expect(service.retry(submissionId, {}, {
      permissions: ['VENDOR_SUBMISSIONS:WRITE'],
    })).rejects.toMatchObject({
      statusCode: 409,
      code: 'CONFLICT_ERROR',
    });
    expect(repository.updateById).not.toHaveBeenCalled();
  });

  test('lists latest submissions by production task ids', async () => {
    repository.listLatestByProductionTaskIds.mockResolvedValueOnce([{
      ...submission,
      status: 'FAILED',
      failureReason: 'Vendor rejected payload',
    }]);

    const result = await service.listLatestByProductionTaskIds([productionTaskId], {
      permissions: ['VENDOR_SUBMISSIONS:READ'],
    });

    expect(repository.listLatestByProductionTaskIds).toHaveBeenCalledWith([productionTaskId]);
    expect(result).toEqual([expect.objectContaining({
      id: submissionId,
      productionTaskId,
      status: 'FAILED',
      failureReason: 'Vendor rejected payload',
    })]);
  });

  test('cancel does not call production status update', async () => {
    const result = await service.cancel(submissionId, { cancelReason: 'Duplicate' }, {
      permissions: ['VENDOR_SUBMISSIONS:WRITE'],
      accountId: actorId,
    });

    expect(repository.transitionStatus).toHaveBeenCalledWith(submissionId, ['READY'], expect.objectContaining({
      status: 'CANCELLED',
      cancelledBy: actorId,
      cancelReason: 'Duplicate',
      statusHistory: [expect.objectContaining({
        status: 'CANCELLED',
        actorId,
        reason: 'Duplicate',
        at: expect.any(Date),
      })],
    }));
    expect(productionPublic.markSentToVendor).not.toHaveBeenCalled();
    expect(result.status).toBe('CANCELLED');
    expect(auditPublic.record).toHaveBeenCalledWith(expect.objectContaining({
      action: 'VENDOR_SUBMISSION_CANCELLED',
      changes: expect.objectContaining({ reasonProvided: true }),
    }), {});
  });

  test.each(['SUBMITTED', 'SUBMITTING', 'NEEDS_REVIEW'])('local order cancellation stops %s without dispatching to vendor', async (status) => {
    repository.findById.mockResolvedValueOnce({ ...submission, status });
    const result = await service.cancel(submissionId, { cancelReason: 'Local cancellation' }, {
      system: true, localOrderCancellation: true,
    });
    expect(result.status).toBe('CANCELLED');
    expect(repository.transitionStatus).toHaveBeenCalledWith(submissionId, [status], expect.objectContaining({ status: 'CANCELLED' }));
    expect(submitRegistry.getAdapter).not.toHaveBeenCalled();
  });

  test('preserves a valid long cancel reason in domain history while bounding only its audit copy', async () => {
    const reason = 'x'.repeat(1000);

    await service.cancel(submissionId, { cancelReason: reason }, {
      permissions: ['VENDOR_SUBMISSIONS:WRITE'],
      accountId: actorId,
    });

    expect(repository.transitionStatus).toHaveBeenCalledWith(submissionId, ['READY'], expect.objectContaining({
      cancelReason: reason,
      statusHistory: [expect.objectContaining({ reason })],
    }));
    expect(auditPublic.record).toHaveBeenCalledWith(expect.objectContaining({
      action: 'VENDOR_SUBMISSION_CANCELLED',
      changes: expect.objectContaining({ reasonProvided: true }),
    }), {});
  });

  test('keeps a cancel reason in the domain but excludes credential, PII, and tracking sentinels from audit', async () => {
    const reason = 'password=cancel_secret_SENTINEL customer=cancel.person@example.test tracking=TRACK-CANCEL-7766';

    await service.cancel(submissionId, { cancelReason: reason }, {
      permissions: ['VENDOR_SUBMISSIONS:WRITE'],
      accountId: actorId,
    });

    expect(repository.transitionStatus).toHaveBeenCalledWith(submissionId, ['READY'], expect.objectContaining({
      cancelReason: reason,
      statusHistory: [expect.objectContaining({ reason })],
    }));
    const auditPayload = JSON.stringify(auditPublic.record.mock.calls[0][0]);
    expect(auditPayload).not.toContain('cancel_secret_SENTINEL');
    expect(auditPayload).not.toContain('cancel.person@example.test');
    expect(auditPayload).not.toContain('TRACK-CANCEL-7766');
  });

  test('cancel submitted submission returns conflict', async () => {
    repository.findById.mockResolvedValueOnce({ ...submission, status: 'SUBMITTED' });

    await expect(service.cancel(submissionId, { cancelReason: 'Too late' }, {
      permissions: ['VENDOR_SUBMISSIONS:WRITE'],
      accountId: actorId,
    })).rejects.toMatchObject({
      statusCode: 409,
      code: 'CONFLICT_ERROR',
    });
    expect(repository.updateById).not.toHaveBeenCalled();
  });


  describe('TwinklPrint shipping', () => {
    const center = { id: vendorCostCenterId, sku: 'BLUE', metadata: { twinklprint: { printTech: 'DTF Print' } },
      domesticShipping: { economyAmount: 850 }, priorityShipping: { economyAmount: 1350 } };
    const snapshot = { ...submission.payloadSnapshot, fulfillQty: 1, vendorCostCenter: center,
      orderSnapshot: { shippingService: { level: 'Standard' }, shippingAddress: { name: 'Test Buyer',
        addressLine1: '1 Main St', city: 'Austin', stateOrProvinceCode: 'TX', postalCode: '78701',
        countryCode: 'US', phoneMasked: '1234567890' } },
      listing: { previewVendorUrl: 'https://example.com/mock.png' },
      fileChecks: [{ slotKey: 'FRONT', outputVendorUrl: 'https://example.com/front.png' }],
    };
    const row = { ...submission, payloadSnapshot: snapshot };
    const adapter = { ...require('../../../src/modules/vendorSubmission/services/submitAdapters/twinklprint.adapter'),
      submitPayload: jest.fn() };
    const submit = dryRun => service.submitToVendor(submissionId, { dryRun }, { system: true });

    beforeEach(() => {
      repository.findById.mockResolvedValue(row);
      repository.claimReadyForSubmit.mockResolvedValue({ ...row, status: 'SUBMITTING' });
      vendorPublic.listActiveVendorCostCentersByIds.mockResolvedValue([center]);
      vendorPublic.getVendorIntegrationAssignment.mockResolvedValue({ providerKey: 'TWINKLPRINT', status: 'CONNECTED',
        metadata: { printSize: '14x16', shippingMethod: 'Ground' } });
      submitRegistry.getAdapter.mockReturnValue(adapter);
      adapter.submitPayload.mockResolvedValue({ provider: 'TWINKLPRINT', externalId: '113-TEST-ORDER' });
    });

    test.each([
      ['AMAZON', ' Expedited ', 'Priority'],
      ['AMAZON', 'Standard', 'Standard'],
      ['ETSY', 'Expedited', 'Ground'],
    ])('uses the current %s %s service in preview and dispatch', async (salesChannelCode, level, expected) => {
      orderPublic.assertMarketplaceAllowsFulfillment.mockResolvedValue({ salesChannelCode, shippingService: { level } });
      await expect(submit(true)).resolves.toMatchObject({ payload: { shipping_method: expected } });
      await submit(false);
      expect(adapter.submitPayload).toHaveBeenCalledWith(expect.objectContaining({ shipping_method: expected }), expect.any(Object));
    });

    test.each(['', 'Overnight'])('rejects unsupported Amazon shipping "%s" before claiming', async level => {
      orderPublic.assertMarketplaceAllowsFulfillment.mockResolvedValue({ salesChannelCode: 'AMAZON', shippingService: { level } });
      await expect(submit(false)).rejects.toThrow(/shipping service/i);
      expect(repository.claimReadyForSubmit).not.toHaveBeenCalled();
    });

    test('rejects a missing cost center instead of using the configured default', async () => {
      orderPublic.assertMarketplaceAllowsFulfillment.mockResolvedValue({ salesChannelCode: 'AMAZON', shippingService: { level: 'Expedited' } });
      repository.findById.mockResolvedValue({ ...row, payloadSnapshot: { ...snapshot, vendorCostCenter: { ...center, id: null } } });
      await expect(submit(false)).rejects.toThrow(/without a cost center/);
      expect(repository.claimReadyForSubmit).not.toHaveBeenCalled();
    });

    test('does not use a domestic Standard rate for an international destination', async () => {
      orderPublic.assertMarketplaceAllowsFulfillment.mockResolvedValue({ salesChannelCode: 'AMAZON', shippingService: { level: 'Standard' } });
      repository.findById.mockResolvedValue({ ...row, payloadSnapshot: { ...snapshot,
        orderSnapshot: { shippingAddress: { ...snapshot.orderSnapshot.shippingAddress, countryCode: 'CA' } } } });
      await expect(submit(true)).rejects.toThrow(/Standard shipping is unavailable/);
    });

    test.each([true, false])('blocks the bundle if one SKU lacks Priority shipping (dryRun %s)', async dryRun => {
      const second = { ...center, id: 'center-2', sku: 'RED' };
      repository.findById.mockResolvedValue({ ...row, payloadSnapshot: { ...snapshot,
        bundledItems: [snapshot, { ...snapshot, vendorCostCenter: second }] } });
      vendorPublic.listActiveVendorCostCentersByIds.mockResolvedValue([center, { ...second, priorityShipping: { economyAmount: 0 } }]);
      orderPublic.assertMarketplaceAllowsFulfillment.mockResolvedValue({ salesChannelCode: 'AMAZON', shippingService: { level: 'Expedited' } });
      await expect(submit(dryRun)).rejects.toThrow(/Priority shipping is unavailable/);
      expect(repository.claimReadyForSubmit).not.toHaveBeenCalled();
      expect(adapter.submitPayload).not.toHaveBeenCalled();
    });
  });

  test('insufficient balance completes the handoff and preserves the remote ID for payment', async () => {
    const provider = 'TWINKLPRINT';
    const metadata = { autoPlace: true, printSize: '14x16', shippingMethod: 'Standard' };
    const payloadSnapshot = { ...submission.payloadSnapshot, fulfillQty: 1,
      orderSnapshot: { shippingAddress: { name: 'Test Buyer', addressLine1: '1 Main St', city: 'Austin',
        stateOrProvinceCode: 'TX', postalCode: '78701', countryCode: 'US', phoneMasked: '1234567890' } },
      vendorCostCenter: { sku: 'BLUE', metadata: { twinklprint: { printTech: 'DTF Print' } } },
      listing: { previewVendorUrl: 'https://example.com/mock.png' },
      fileChecks: [{ slotKey: 'FRONT', outputVendorUrl: 'https://example.com/front.png' }],
    };
    repository.findById.mockResolvedValue({ ...submission, payloadSnapshot });
    repository.claimReadyForSubmit.mockResolvedValue({ ...submission, payloadSnapshot, provider, status: 'SUBMITTING' });
    repository.transitionStatus.mockImplementation(async (_id, _from, patch) => ({ ...submission, provider, payloadSnapshot, ...patch }));
    vendorPublic.getVendorIntegrationAssignment.mockResolvedValue({ providerKey: provider, status: 'CONNECTED', metadata });
    vendorPublic.getVendorIntegrationCredential.mockResolvedValue({ vendorId, metadata });
    submitRegistry.getAdapter.mockReturnValue(require('../../../src/modules/vendorSubmission/services/submitAdapters/twinklprint.adapter'));
    vendorPublic.createTwinklprintOrder.mockResolvedValue({ success_orders: [{ order_id: '113-TEST-ORDER', cost: 11 }] });
    vendorPublic.getTwinklprintOrder.mockResolvedValue({ Status: 'New', total: 11 });
    vendorPublic.placeTwinklprintOrder.mockRejectedValue(Object.assign(new Error(), { insufficientBalance: true }));
    await expect(service.submitToVendor(submissionId, { dryRun: false }, { system: true })).resolves.toMatchObject({
      status: 'SUBMITTED', vendorExternalOrderId: '113-TEST-ORDER', awaitingPaymentAmount: 1100,
      submittedResponse: { placed: false, status: 'New' },
    });
    expect(vendorPublic.createTwinklprintOrder).toHaveBeenCalledTimes(1);
    expect(vendorPublic.placeTwinklprintOrder).toHaveBeenCalledTimes(1);
    expect(productionPublic.markSentToVendor).toHaveBeenCalled();
  });

  describe('TwinklPrint Place', () => {
    const request = { vendorExternalOrderId: 'TEST-1', expectedTotalAmount: 1100 };
    const waiting = { ...submission, status: 'SUBMITTED', provider: 'TWINKLPRINT', vendorExternalOrderId: 'TEST-1',
      submittedResponse: { order_id: 'TEST-1', placed: false, status: 'New', awaitingPaymentAmount: 1100 },
      payloadSnapshot: { ...submission.payloadSnapshot, vendorClientOrderId: 'TEST-1', fulfillQty: 1,
        vendorCostCenter: { sku: 'BLUE', metadata: { twinklprint: { printTech: 'DTF Print' } } } } };
    const order = { OrderId: 'TEST-1', Status: 'New', total: 11, items: [{ sku: 'BLUE', quantity: 1 }] };
    const run = () => service.placeTwinklprintOrder(submissionId, request, { system: true });
    beforeEach(() => {
      repository.findById.mockResolvedValue(waiting);
      repository.listCostBundle.mockResolvedValue([waiting]);
      vendorPublic.getTwinklprintOrder.mockResolvedValue(order);
      repository.claimTwinklprintPlace.mockResolvedValue(true);
      repository.finishTwinklprintPlace.mockResolvedValue(1);
      vendorPublic.placeTwinklprintOrder.mockResolvedValue({ order_id: 'TEST-1', status: 'Confirmed' });
      submitRegistry.getAdapter.mockReturnValue({ provider: 'TWINKLPRINT', submitPayload: jest.fn() });
    });

    test('pays the existing order once and makes it due for the cost job', async () => {
      const result = await run();
      expect(result.status).toBe('SUBMITTED');
      expect(result.awaitingPaymentAmount).toBeUndefined();
      expect(vendorPublic.placeTwinklprintOrder).toHaveBeenCalledWith(expect.any(Object), 'TEST-1');
      expect(vendorPublic.assertTwinklprintStock).toHaveBeenCalledTimes(1);
      expect(repository.finishTwinklprintPlace).toHaveBeenCalledWith([waiting], 'Confirmed');
      expect(repository.recordVendorCostCheck).not.toHaveBeenCalled();
      expect(repository.claimReadyForSubmit).not.toHaveBeenCalled();
    });
    test('checks the full bundle when payment starts from a sibling submission', async () => {
      const other = '660000000000000000120055';
      const ids = [other, submissionId];
      const blue = { ...waiting.payloadSnapshot, bundledSubmissionIds: ids };
      const red = { ...blue, vendorCostCenter: { ...blue.vendorCostCenter, sku: 'RED' } };
      const sibling = { ...waiting, _id: other, payloadSnapshot: red };
      const owner = { ...waiting, payloadSnapshot: { ...blue, bundledItems: [blue, red] } };
      repository.findById.mockResolvedValue(sibling);
      repository.listCostBundle.mockResolvedValue([sibling, owner]);
      repository.finishTwinklprintPlace.mockResolvedValue(2);
      vendorPublic.getTwinklprintOrder.mockResolvedValue({ ...order, items: [...order.items, { sku: 'RED', quantity: 1 }] });
      await service.placeTwinklprintOrder(other, request, { system: true });
      expect(vendorPublic.assertTwinklprintStock.mock.calls[0][1].map(line => line.sku)).toEqual(['BLUE', 'RED']);
      expect(repository.claimTwinklprintPlace).toHaveBeenCalledWith(owner, expect.any(Date));
      expect(vendorPublic.placeTwinklprintOrder).toHaveBeenCalledTimes(1);
    });
    test('only recovers a missing sibling SKU from a matching bundle, center and quantity', () => {
      const { matchesVendorItems } = require('../../../src/modules/vendorSubmission/services/vendorOrderCost.service');
      const blue = waiting.payloadSnapshot;
      const red = { fulfillQty: 2, vendorCostCenter: { id: 'red', sku: 'RED' } };
      const sibling = { _id: 'other', payloadSnapshot: { fulfillQty: 2, vendorCostCenter: { id: 'red' } } };
      const matches = (line, ids = [submissionId, 'other']) => matchesVendorItems([sibling, {
        _id: submissionId, payloadSnapshot: { ...blue, bundledSubmissionIds: ids, bundledItems: [blue, line] },
      }], [...order.items, { sku: 'RED', quantity: 2 }]);
      expect(matches(red)).toBe(true);
      expect(matches({ ...red, vendorCostCenter: { id: 'red', sku: 'BLUE' } })).toBe(false);
      expect(() => matches(red, [submissionId, 'unrelated'])).toThrow('Incomplete vendor item identity');
      expect(() => matches({ ...red, fulfillQty: 1 })).toThrow('Incomplete vendor item identity');
      expect(() => matches({ ...red, vendorCostCenter: { id: 'wrong', sku: 'RED' } })).toThrow('Incomplete vendor item identity');
    });
    test('keeps the order payable on another insufficient balance response', async () => {
      vendorPublic.placeTwinklprintOrder.mockRejectedValueOnce(Object.assign(new Error(), { insufficientBalance: true }));
      await expect(run()).resolves.toMatchObject({ status: 'SUBMITTED', awaitingPaymentAmount: 1100 });
      expect(repository.recordVendorCostCheck).not.toHaveBeenCalled();
    });
    test('reconciles a payment already made outside the portal without charging again', async () => {
      vendorPublic.getTwinklprintOrder.mockResolvedValue({ ...order, Status: 'Confirmed' });
      expect((await run()).awaitingPaymentAmount).toBeUndefined();
      expect(vendorPublic.placeTwinklprintOrder).not.toHaveBeenCalled();
    });
    test.each([{ total: 15 }, { Status: 'Test' }, { Status: 'Cancelled' }, { items: [] }, { payment_id: 'pending' }])(
      'rejects changed or unverified order %j', async change => {
        vendorPublic.getTwinklprintOrder.mockResolvedValue({ ...order, ...change });
        await expect(run()).rejects.toMatchObject({ statusCode: 409 });
        expect(vendorPublic.placeTwinklprintOrder).not.toHaveBeenCalled();
      });
    test('blocks concurrent claims and ambiguous payment retries', async () => {
      repository.claimTwinklprintPlace.mockResolvedValueOnce(false);
      await expect(run()).rejects.toMatchObject({ statusCode: 409 });
      expect(vendorPublic.placeTwinklprintOrder).not.toHaveBeenCalled();
      vendorPublic.placeTwinklprintOrder.mockRejectedValueOnce(new Error('timeout'));
      await expect(run()).rejects.toMatchObject({ statusCode: 409 });
      expect(repository.finishTwinklprintPlace).not.toHaveBeenCalled();
    });
  });

  test('refreshes a stale TwinklPrint technology and blocks unavailable items', async () => {
    const stale = { id: vendorCostCenterId, sku: 'CC1717DTF', printMethod: 'DTG' };
    const snapshot = { ...submission.payloadSnapshot, vendorProduct: { ...submission.payloadSnapshot.vendorProduct, code: 'TEE' },
      vendorCostCenter: stale, production: { taskId: productionTaskId } };
    productionPublic.getTasksByOrderId.mockResolvedValue([{
      _id: productionTaskId, listingSnapshot: { productImageUrl: 'https://example.com/task.jpg' },
    }]);
    repository.findById.mockResolvedValue({ ...submission, payloadSnapshot: snapshot });
    vendorPublic.getVendorIntegrationAssignment.mockResolvedValue({ providerKey: 'TWINKLPRINT', status: 'CONNECTED' });
    vendorPublic.listActiveVendorCostCentersByIds.mockResolvedValueOnce([{
      ...stale, printMethod: 'DTF', metadata: { twinklprint: { printTech: 'DTF Print' } },
    }]).mockResolvedValueOnce([]);
    const adapter = { provider: 'TWINKLPRINT', buildPayload: jest.fn(() => ({})), validatePayload: jest.fn() };
    submitRegistry.getAdapter.mockReturnValue(adapter);
    await service.submitToVendor(submissionId, { dryRun: true }, { system: true });
    expect(vendorPublic.assertTwinklprintStock).toHaveBeenCalledWith(expect.any(Object), [
      { productCode: 'TEE', sku: 'CC1717DTF', printTech: 'DTF Print' },
    ]);
    expect(repository.claimReadyForSubmit).not.toHaveBeenCalled();
    expect(adapter.buildPayload.mock.calls[0][1].taskImages.get(productionTaskId)).toBe('https://example.com/task.jpg');
    expect(adapter.buildPayload.mock.calls[0][0].payloadSnapshot.vendorCostCenter).toMatchObject({
      printMethod: 'DTF', metadata: { twinklprint: { printTech: 'DTF Print' } },
    });
    await expect(service.submitToVendor(submissionId, { dryRun: true }, { system: true })).rejects.toThrow(/availability/);
  });

  test.each([true, false])('blocks a TwinklPrint bundle when one SKU sells out (dryRun %s)', async dryRun => {
    const member = (code, sku) => ({ vendorProduct: { code }, vendorCostCenter: { sku, metadata: { twinklprint: { printTech: 'DTF Print' } } } });
    const bundledItems = [member('TEE', 'BLUE'), member('HOODIE', 'RED')];
    const payloadSnapshot = { ...submission.payloadSnapshot, bundledItems };
    repository.findById.mockResolvedValue({ ...submission, payloadSnapshot });
    repository.claimReadyForSubmit.mockResolvedValue({ ...submission, payloadSnapshot, status: 'SUBMITTING' });
    vendorPublic.getVendorIntegrationAssignment.mockResolvedValue({ providerKey: 'TWINKLPRINT', status: 'CONNECTED' });
    const adapter = { provider: 'TWINKLPRINT', buildPayload: jest.fn(() => ({})), validatePayload: jest.fn(), submitPayload: jest.fn() };
    submitRegistry.getAdapter.mockReturnValue(adapter);
    vendorPublic.assertTwinklprintStock.mockRejectedValueOnce(Object.assign(new Error('RED out of stock'), { statusCode: 409 }));
    await expect(service.submitToVendor(submissionId, { dryRun }, { system: true })).rejects.toThrow('RED out of stock');
    expect(vendorPublic.assertTwinklprintStock).toHaveBeenCalledWith(expect.any(Object), [
      { productCode: 'TEE', sku: 'BLUE', printTech: 'DTF Print' },
      { productCode: 'HOODIE', sku: 'RED', printTech: 'DTF Print' },
    ]);
    expect(adapter.submitPayload).not.toHaveBeenCalled();
    if (dryRun) expect(repository.claimReadyForSubmit).not.toHaveBeenCalled();
    else expect(repository.transitionStatus).toHaveBeenLastCalledWith(submissionId, ['SUBMITTING'], expect.objectContaining({ status: 'FAILED' }));
  });

  test('classifies an explicit stock rejection before an order POST as out of stock without its SKU', async () => {
    vendorPublic.getVendorIntegrationAssignment.mockResolvedValue({ providerKey: 'TWINKLPRINT', status: 'CONNECTED' });
    const adapter = { provider: 'TWINKLPRINT', buildPayload: () => ({}), validatePayload: () => {}, submitPayload: jest.fn() };
    submitRegistry.getAdapter.mockReturnValue(adapter);
    vendorPublic.assertTwinklprintStock.mockRejectedValueOnce(Object.assign(new Error('TwinklPrint SKU RED is out of stock'), { statusCode: 409 }));
    await expect(service.submitToVendor(submissionId, { dryRun: false }, { system: true })).rejects.toThrow(/out of stock/);
    expect(repository.transitionStatus).toHaveBeenLastCalledWith(submissionId, ['SUBMITTING'],
      expect.objectContaining({ status: 'FAILED', submittedResponse: { errors: [{ code: 'OUT_OF_STOCK' }] } }));
    expect(adapter.submitPayload).not.toHaveBeenCalled();
  });

  test('refreshes missing SKUs inside an existing bundle even when the primary has a SKU', async () => {
    const snapshot = {
      ...submission.payloadSnapshot,
      vendorCostCenter: { id: vendorCostCenterId, sku: 'CCBTH700M' },
      bundledItems: [
        { vendorCostCenter: { id: vendorCostCenterId, code: 'INTERNAL_M' }, fulfillQty: 1 },
        { vendorCostCenter: { id: '660000000000000000120018', code: 'INTERNAL_S' }, fulfillQty: 2 },
        { vendorCostCenter: { id: vendorCostCenterId, code: 'INTERNAL_M' }, fulfillQty: 1 },
      ],
    };
    repository.findById.mockResolvedValue({ ...submission, payloadSnapshot: snapshot });
    vendorPublic.listActiveVendorCostCentersByIds.mockResolvedValue([
      { _id: vendorCostCenterId, sku: 'CCBTH700M', code: 'INTERNAL_M' },
      { _id: '660000000000000000120018', sku: 'CCBTH700S', code: 'INTERNAL_S' },
    ]);
    await service.submitToVendor(submissionId, { dryRun: true }, { system: true });
    const adapter = submitRegistry.getAdapter.mock.results[0].value;
    const sent = adapter.buildPayload.mock.calls[0][0].payloadSnapshot;
    expect(sent.bundledItems.map(i => i.vendorCostCenter.sku)).toEqual(['CCBTH700M', 'CCBTH700S', 'CCBTH700M']);
    expect(sent.bundledItems.map(i => i.fulfillQty)).toEqual([1, 2, 1]);
    expect(adapter.submitPayload).not.toHaveBeenCalled();
  });


  test('guards a Merchize live submit with the final image validation before the vendor call', async () => {
    const adapter = submitRegistry.getAdapter();
    adapter.validateImageSizes = jest.fn().mockRejectedValue(Object.assign(new Error('Merchize image must not exceed 10 MB'), { statusCode: 400 }));
    await expect(service.submitToVendor(submissionId, { dryRun: false }, { system: true })).rejects.toThrow('10 MB');
    expect(adapter.submitPayload).not.toHaveBeenCalled();
  });

  test('keeps a pending Merchize receipt in SUBMITTING without handing off production', async () => {
    const adapter = submitRegistry.getAdapter();
    adapter.submitPayload.mockResolvedValue({ provider: 'MERCHIZE', externalId: 'receipt-a', response: { success: true, data: { _id: 'receipt-a', status: 'pending' } } });
    await expect(service.submitToVendor(submissionId, { dryRun: false }, { system: true })).resolves.toMatchObject({
      status: 'SUBMITTING', vendorExternalOrderId: 'receipt-a',
    });
    expect(repository.transitionStatus).toHaveBeenLastCalledWith(submissionId, ['SUBMITTING'], expect.objectContaining({
      merchizeImport: { receiptId: 'receipt-a', stage: 'PENDING' },
    }));
    expect(productionPublic.markSentToVendor).not.toHaveBeenCalled();
  });

  test.each([false, true])('handles a late import error without touching a changed manual link (changed=%s)', async (changed) => {
    const row = { ...submission, status: 'SUBMITTING', provider: 'MERCHIZE', vendorExternalOrderId: 'receipt-a',
      merchizeImport: { receiptId: 'receipt-a', stage: 'PENDING' } };
    repository.listMerchizeImports.mockResolvedValue([row]);
    const adapter = submitRegistry.getAdapter();
    adapter.fetchImportResult = jest.fn().mockResolvedValueOnce({ status: 'pending' })
      .mockResolvedValue({ status: 'failed', failureReason: 'Merchize image must not exceed 10 MB' });
    repository.updateMerchizeImport.mockImplementation(async (_row, patch) => changed ? null : { ...row, ...patch });

    await expect(service.reconcileMerchizeImports(10)).resolves.toMatchObject({ failed: 0, submitted: 0 });
    expect(repository.updateMerchizeImport).toHaveBeenLastCalledWith(row, {});
    await expect(service.reconcileMerchizeImports(10)).resolves.toEqual(expect.objectContaining({ failed: changed ? 0 : 1 }));
    expect(repository.updateMerchizeImport).toHaveBeenCalledWith(row, expect.objectContaining({
      status: 'FAILED', failureReason: 'Merchize image must not exceed 10 MB',
    }));
    expect(productionPublic.markSentToVendor).not.toHaveBeenCalled();
    if (changed) expect(auditPublic.record).not.toHaveBeenCalled();
  });

  test('hands off to Production only after both the import and the matching vendor order are confirmed', async () => {
    const row = { ...submission, status: 'SUBMITTING', provider: 'MERCHIZE', vendorExternalOrderId: 'receipt-a',
      payloadSnapshot: { ...submission.payloadSnapshot, vendorClientOrderId: '113-TEST-ORDER' },
      merchizeImport: { receiptId: 'receipt-a', stage: 'PENDING' } };
    repository.listMerchizeImports.mockResolvedValue([row]);
    repository.updateMerchizeImport.mockImplementation(async (current, patch) => ({ ...current, ...patch }));
    const adapter = submitRegistry.getAdapter();
    adapter.fetchImportResult = jest.fn().mockResolvedValue({ status: 'pending' });
    adapter.fetchOrderDetail = jest.fn().mockRejectedValueOnce(new Error('Matching vendor order is unavailable'))
      .mockResolvedValueOnce({ code: 'RV-example' });

    await service.reconcileMerchizeImports(10);
    expect(adapter.fetchOrderDetail).not.toHaveBeenCalled();
    adapter.fetchImportResult.mockResolvedValue({ status: 'done', identifier: 'original-import' });
    await service.reconcileMerchizeImports(10);
    expect(productionPublic.markSentToVendor).not.toHaveBeenCalled();
    await expect(service.reconcileMerchizeImports(10)).resolves.toMatchObject({ submitted: 1 });
    expect(adapter.fetchOrderDetail).toHaveBeenCalledWith('receipt-a', expect.objectContaining({
      reference: '113-TEST-ORDER', identifier: 'original-import',
    }));
    expect(productionPublic.markSentToVendor).toHaveBeenCalledTimes(1);
    expect(shipmentPublic.ensureFromVendorSubmission).toHaveBeenCalledTimes(1);
    expect(repository.updateMerchizeImport).toHaveBeenLastCalledWith(
      expect.objectContaining({ status: 'SUBMITTED', vendorOrderCode: 'RV-example' }), { merchizeImport: null },
    );
  });

  test('leaves a known Merchize receipt under scheduler ownership when QC dispatch runs again', async () => {
    repository.findQcDispatchState.mockResolvedValue({ ...submission, status: 'SUBMITTING',
      provider: 'MERCHIZE', merchizeImport: { receiptId: 'receipt-a', stage: 'PENDING' } });
    await service.dispatchAfterQc(productionTaskId, { system: true });
    expect(repository.quarantineStaleClaim).not.toHaveBeenCalled();
    expect(submitRegistry.getAdapter).not.toHaveBeenCalled();
  });

  test('submit to vendor defaults to dry run and does not mutate submission', async () => {
    const result = await service.submitToVendor(submissionId, { provider: 'MERCHIZE' }, {
      permissions: ['VENDOR_SUBMISSIONS:WRITE'],
    });

    const adapter = submitRegistry.getAdapter.mock.results[0].value;
    expect(submitRegistry.getAdapter).toHaveBeenCalledWith('MERCHIZE');
    expect(adapter.submitPayload).not.toHaveBeenCalled();
    expect(repository.updateById).not.toHaveBeenCalled();
    expect(productionPublic.markSentToVendor).not.toHaveBeenCalled();
    expect(result).toMatchObject({
      provider: 'MERCHIZE',
      dryRun: true,
      payload: { order_id: '113-TEST-ORDER' },
      validation: { ok: true },
    });
  });

  test('excludes submitted items from a new BurgerPrints bundle', async () => {
    const burgerVendor = { id: vendorId, code: 'BURGERPRINTS' };
    const vendorProduct = { ...readyTask.vendorProduct, vendor: burgerVendor };
    const row = { ...submission, payloadSnapshot: { ...submission.payloadSnapshot, vendorProduct } };
    const siblingTask = { ...readyTask, id: 'old-task', orderItemId: 'old-item', vendorProduct };
    repository.findById.mockResolvedValue(row);
    orderPublic.listItemsByOrder.mockResolvedValue([{ id: orderItemId }, { id: 'old-item' }]);
    productionPublic.getTasksByOrderId.mockResolvedValue([{ ...readyTask, vendorProduct }, siblingTask]);
    repository.findActiveByProductionTask.mockResolvedValue({
      id: 'old-submission', status: 'SUBMITTED', productionTaskId: 'old-task',
      payloadSnapshot: { vendorProduct, orderItem: { sku: 'already-sent' } },
    });
    vendorPublic.getVendorIntegrationAssignment.mockResolvedValue({ providerKey: 'BURGERPRINTS', status: 'CONNECTED' });

    await service.submitToVendor(submissionId, { dryRun: true }, { system: true });

    const adapter = submitRegistry.getAdapter.mock.results[0].value;
    expect(adapter.buildPayload.mock.calls[0][0].payloadSnapshot.bundledItems).toBeUndefined();
  });

  test('a preview cannot overwrite the snapshot of a claimed submission', async () => {
    vendorPublic.getVendorIntegrationAssignment.mockResolvedValue({ providerKey: 'BURGERPRINTS', status: 'CONNECTED' });
    orderPublic.findById.mockResolvedValue({ _id: orderId, shippingAddress: { name: 'Jane' } });
    repository.transitionStatus.mockResolvedValue(null);

    await expect(service.submitToVendor(submissionId, { dryRun: true }, { system: true }))
      .rejects.toMatchObject({ statusCode: 409 });
    expect(repository.transitionStatus).toHaveBeenCalledWith(submissionId, ['READY'], {
      payloadSnapshot: expect.objectContaining({ orderSnapshot: expect.any(Object) }),
    });
    expect(repository.updateById).not.toHaveBeenCalled();
  });

  test.each(['CANCELLED', 'SUBMITTED'])('does not dispatch a saved BurgerPrints bundle with a %s sibling', async (status) => {
    const siblingId = '660000000000000000120088';
    const row = { ...submission, payloadSnapshot: {
      ...submission.payloadSnapshot, bundledSubmissionIds: [submissionId, siblingId],
    } };
    repository.findById.mockImplementation(async (id) => id === submissionId
      ? row : { ...submission, _id: siblingId, status });
    repository.claimReadyForSubmit.mockResolvedValue({ ...row, status: 'SUBMITTING' });
    repository.transitionStatus.mockImplementation(async (_id, _from, patch) => ({ ...row, ...patch }));
    vendorPublic.getVendorIntegrationAssignment.mockResolvedValue({ providerKey: 'BURGERPRINTS', status: 'CONNECTED' });
    const adapter = { ...submitRegistry.getAdapter(), provider: 'BURGERPRINTS' };
    submitRegistry.getAdapter.mockReturnValue(adapter);

    await expect(service.submitToVendor(submissionId, { dryRun: false }, { system: true }))
      .rejects.toMatchObject({ statusCode: 409 });
    expect(adapter.submitPayload).not.toHaveBeenCalled();
  });

  test.each([true, false])('BurgerPrints sandbox metadata reaches %s dry run and dispatch', async (sandbox) => {
    orderPublic.findById.mockResolvedValue({ salesChannelCode: 'AMAZON', shippingService: { level: 'Expedited' } });
    const row = { ...submission, payloadSnapshot: { ...submission.payloadSnapshot,
      vendorCostCenter: { id: 'center-1', sku: 'USBCC1717DTF-BLACK-L' },
      fileChecks: [{ slotKey: 'FRONT', outputVendorUrl: 'https://cdn.example/front.png' }],
      orderSnapshot: { shippingAddress: { name: 'Jane', addressLine1: 'Main', city: 'Austin',
        stateOrProvinceCode: 'TX', postalCode: '78701', countryCode: 'US' } },
    } };
    repository.findById.mockResolvedValue(row);
    repository.claimReadyForSubmit.mockResolvedValue({ ...row, status: 'SUBMITTING' });
    repository.transitionStatus.mockImplementation(async (_id, _from, patch) => ({ ...row, ...patch }));
    vendorPublic.getVendorIntegrationAssignment.mockResolvedValue({ providerKey: 'BURGERPRINTS', status: 'CONNECTED', metadata: { sandbox } });
    vendorPublic.resolveBurgerprintsCatalogSkus.mockResolvedValue(['USBCC1717DTF-Black-L']);
    vendorPublic.listActiveVendorCostCentersByIds.mockResolvedValue([{ id: 'center-1' }]);
    vendorPublic.getBurgerprintsShipping.mockReturnValue({ method: 'express' });
    const realAdapter = require('../../../src/modules/vendorSubmission/services/submitAdapters/burgerprints.adapter');
    const adapter = { ...realAdapter, submitPayload: jest.fn().mockResolvedValue({ provider: 'BURGERPRINTS', externalId: 'BP-1' }) };
    submitRegistry.getAdapter.mockReturnValue(adapter);

    const preview = await service.submitToVendor(submissionId, { dryRun: true }, { system: true });
    expect(preview.payload).toMatchObject({ sandbox, shipping_method: 'express', items: [{ catalog_sku: 'USBCC1717DTF-Black-L' }] });
    await service.submitToVendor(submissionId, { dryRun: false }, { system: true });
    expect(adapter.submitPayload).toHaveBeenCalledWith(expect.objectContaining({
      sandbox, shipping_method: 'express', items: [expect.objectContaining({ catalog_sku: 'USBCC1717DTF-Black-L' })],
    }), expect.any(Object));
    expect(vendorPublic.resolveBurgerprintsCatalogSkus).toHaveBeenCalledWith(
      expect.any(Object), [{ productId: 'PRODUCT_1', sku: 'USBCC1717DTF-BLACK-L' }],
    );
  });

  test('does not send to BurgerPrints when catalog SKU resolution fails', async () => {
    vendorPublic.getVendorIntegrationAssignment.mockResolvedValue({ providerKey: 'BURGERPRINTS', status: 'CONNECTED' });
    vendorPublic.resolveBurgerprintsCatalogSkus.mockRejectedValue(new Error('BurgerPrints catalog SKU not found'));
    const adapter = submitRegistry.getAdapter();

    await expect(service.submitToVendor(submissionId, { dryRun: false }, { system: true }))
      .rejects.toThrow('BurgerPrints catalog SKU not found');

    expect(adapter.submitPayload).not.toHaveBeenCalled();
    expect(repository.transitionStatus).toHaveBeenLastCalledWith(submissionId, ['SUBMITTING'],
      expect.objectContaining({ status: 'FAILED' }));
  });

  test.each(['Priority', 'Expedited'])('blocks Amazon %s if any bundled BurgerPrints item has no matching shipping rate', async (level) => {
    const firstCenter = { id: 'center-1', sku: 'SKU-1' };
    const secondCenter = { id: 'center-2', sku: 'SKU-2' };
    const row = { ...submission, payloadSnapshot: { ...submission.payloadSnapshot,
      vendorCostCenter: firstCenter,
      bundledItems: [{ vendorCostCenter: firstCenter }, { vendorCostCenter: secondCenter }],
      orderSnapshot: { shippingAddress: { name: 'Jane', addressLine1: 'Main', city: 'Austin', stateOrProvinceCode: 'TX', postalCode: '78701', countryCode: 'US' } },
    } };
    repository.findById.mockResolvedValue(row);
    repository.claimReadyForSubmit.mockResolvedValue({ ...row, status: 'SUBMITTING' });
    repository.transitionStatus.mockImplementation(async (_id, _from, patch) => ({ ...row, ...patch }));
    orderPublic.findById.mockResolvedValue({ salesChannelCode: 'AMAZON', shippingService: { level } });
    vendorPublic.getVendorIntegrationAssignment.mockResolvedValue({ providerKey: 'BURGERPRINTS', status: 'CONNECTED' });
    vendorPublic.listActiveVendorCostCentersByIds.mockResolvedValue([firstCenter, secondCenter]);
    vendorPublic.getBurgerprintsShipping.mockImplementation((_order, center) =>
      level === 'Expedited' && center.id === firstCenter.id ? { method: 'express' } : null);
    const adapter = { ...require('../../../src/modules/vendorSubmission/services/submitAdapters/burgerprints.adapter'), submitPayload: jest.fn() };
    submitRegistry.getAdapter.mockReturnValue(adapter);
    await expect(service.submitToVendor(submissionId, { dryRun: false }, { system: true })).rejects.toThrow('shipping is unavailable');
    expect(vendorPublic.listActiveVendorCostCentersByIds).toHaveBeenCalledWith([firstCenter.id, secondCenter.id]);
    expect(vendorPublic.resolveBurgerprintsCatalogSkus).not.toHaveBeenCalled();
    expect(adapter.submitPayload).not.toHaveBeenCalled();
  });

  test.each(['available', 'not visible', 'wrong reference'])('syncs BurgerPrints cost with detail initially %s', async (scenario) => {
    const row = { ...submission, payloadSnapshot: { ...submission.payloadSnapshot,
      fulfillQty: 1, vendorCostCenter: { sku: 'USBG18000DTF-LIGHTBLUE-L', currency: 'USD' },
    } };
    repository.findById.mockResolvedValue(row);
    repository.claimReadyForSubmit.mockResolvedValue({ ...row, status: 'SUBMITTING' });
    let current = { ...row, status: 'SUBMITTING' };
    repository.transitionStatus.mockImplementation(async (_id, _from, patch) => {
      current = { ...current, ...patch };
      return current;
    });
    repository.listCostBundle.mockImplementation(async () => [current]);
    repository.recordVendorCostCheck.mockImplementation(async () => current);
    financePublic.updateActualVendorCost.mockResolvedValue({ id: 'finance-snapshot' });
    vendorPublic.getVendorIntegrationAssignment.mockResolvedValue({ providerKey: 'BURGERPRINTS', status: 'CONNECTED' });
    const adapter = { ...submitRegistry.getAdapter(), provider: 'BURGERPRINTS',
      submitPayload: jest.fn().mockResolvedValue({ externalId: 'BP-1', response: { is_success: true } }),
      fetchOrderDetail: jest.fn().mockResolvedValue({ id: 'BP-1', reference_id: '113-TEST-ORDER',
        currency: 'USD', items: [{ sku: 'USBG18000DTF-LightBlue-L', quantity: 1, currency: 'USD',
          sub_amount: '14.10', shipping_fee: '8.80', tax_amount: '0.00', amount: '22.90' }] }),
    };
    submitRegistry.getAdapter.mockReturnValue(adapter);
    if (scenario === 'not visible') adapter.fetchOrderDetail.mockRejectedValueOnce(new Error('Detail not visible yet'));
    if (scenario === 'wrong reference') {
      adapter.fetchOrderDetail.mockResolvedValueOnce({ id: 'BP-1', reference_id: 'another-order' });
    }

    const result = await service.submitToVendor(submissionId, { dryRun: false }, { system: true });
    expect(result.status).toBe('SUBMITTED');
    expect(adapter.fetchOrderDetail).not.toHaveBeenCalled();
    repository.listPendingVendorCosts.mockResolvedValue([current]);
    const { retryPendingCosts } = require('../../../src/modules/vendorSubmission/services/vendorOrderCost.service');
    await retryPendingCosts();
    expect(adapter.fetchOrderDetail).toHaveBeenCalledWith('BP-1', expect.any(Object));
    if (scenario !== 'available') {
      expect(financePublic.updateActualVendorCost).not.toHaveBeenCalled();
      await retryPendingCosts();
    }
    expect(adapter.submitPayload).toHaveBeenCalledTimes(1);
    expect(financePublic.updateActualVendorCost).toHaveBeenCalledWith(orderItemId, expect.objectContaining({
      source: 'BURGERPRINTS_ORDER_DETAIL', vendorBaseCostAmount: 1410, shippingAmount: 880, totalAmount: 2290,
    }), { persistSource: expect.any(Function) });
  });

  test.each([false, true])('uses the submitted bundle SKU only when cost center identity matches (mismatch=%s)', async (mismatch) => {
    const { trySyncSubmittedCosts } = require('../../../src/modules/vendorSubmission/services/vendorOrderCost.service');
    const siblingId = '660000000000000000120099';
    const siblingItemId = '660000000000000000120098';
    const common = { ...submission.payloadSnapshot, fulfillQty: 1, vendorClientOrderId: 'BP-reference' };
    const siblingSnapshot = { ...common, vendorCostCenter: { id: 'center-2', code: 'NOT-THE-SKU', currency: 'USD' } };
    const ownerSnapshot = { ...common, vendorCostCenter: { id: 'center-1', sku: 'SKU-1', currency: 'USD' },
      bundledSubmissionIds: [siblingId, submissionId], bundledItems: [
        { ...siblingSnapshot, vendorCostCenter: { id: mismatch ? 'other' : 'center-2', sku: 'SKU-2' } },
        { ...common, vendorCostCenter: { id: 'center-1', sku: 'SKU-1' } },
      ] };
    const owner = { ...submission, provider: 'BURGERPRINTS', status: 'SUBMITTED', vendorExternalOrderId: 'BP-1', payloadSnapshot: ownerSnapshot };
    const sibling = { ...owner, _id: siblingId, orderItemId: siblingItemId, payloadSnapshot: siblingSnapshot };
    repository.listCostBundle.mockResolvedValue([sibling, owner]);
    repository.recordVendorCostCheck.mockImplementation(async (id) => id === submissionId ? owner : sibling);
    const line = (sku, amount) => ({ sku, quantity: 1, currency: 'USD', sub_amount: amount,
      shipping_fee: '0.00', tax_amount: '0.00', amount });
    submitRegistry.getAdapter.mockReturnValue({ fetchOrderDetail: jest.fn().mockResolvedValue({ id: 'BP-1',
      reference_id: 'BP-reference', currency: 'USD', items: [line('SKU-1', '10.00'), line('SKU-2', '20.00')] }) });
    const result = await trySyncSubmittedCosts(owner);
    expect(result).toBe(!mismatch);
    if (mismatch) expect(financePublic.updateActualVendorCost).not.toHaveBeenCalled();
    else expect(financePublic.updateActualVendorCost).toHaveBeenCalledWith(siblingItemId,
      expect.objectContaining({ totalAmount: 2000 }), { persistSource: expect.any(Function) });
  });

  test('shares the full retry cadence across bundle members after a partial cost sync', async () => {
    const { trySyncSubmittedCosts } = require('../../../src/modules/vendorSubmission/services/vendorOrderCost.service');
    const siblingId = '660000000000000000120099';
    const siblingItemId = '660000000000000000120098';
    const payloadSnapshot = { ...submission.payloadSnapshot, fulfillQty: 1,
      vendorClientOrderId: 'BP-reference', vendorCostCenter: { sku: 'SKU-1', currency: 'USD' },
      bundledSubmissionIds: [submissionId, siblingId],
    };
    const owner = { ...submission, provider: 'BURGERPRINTS', status: 'SUBMITTED',
      vendorExternalOrderId: 'BP-1', payloadSnapshot };
    const sibling = { ...owner, _id: siblingId, orderItemId: siblingItemId };
    repository.listCostBundle.mockResolvedValue([sibling, owner]);
    repository.recordVendorCostCheck.mockImplementation(async (id, { previousCheckedAt, checkedAt, nextCheckAt }) => {
      const row = id === submissionId ? owner : sibling;
      if ((row.vendorCostCheckedAt ?? null) !== previousCheckedAt || row.vendorCostNextCheckAt > checkedAt) return null;
      Object.assign(row, { vendorCostCheckedAt: checkedAt, vendorCostNextCheckAt: nextCheckAt,
        vendorCostAttempts: (row.vendorCostAttempts || 0) + 1,
      });
      return row;
    });
    const item = { sku: 'SKU-1', quantity: 1, currency: 'USD',
      sub_amount: '12.00', shipping_fee: '3.00', tax_amount: '0.00', amount: '15.00' };
    const fetchOrderDetail = jest.fn().mockRejectedValue(new Error('Detail not visible'));
    submitRegistry.getAdapter.mockReturnValue({ fetchOrderDetail });
    jest.useFakeTimers({ now: new Date('2026-12-07T08:00:00Z') });
    try {
      await trySyncSubmittedCosts(owner);
      await trySyncSubmittedCosts(sibling);
      expect(fetchOrderDetail).toHaveBeenCalledTimes(1);
      expect(owner.vendorCostNextCheckAt.toISOString()).toBe('2026-12-07T08:15:00.000Z');

      // The retry remains anchored to the first submission when its own cost has been saved.
      owner.vendorCost = { totalAmount: 1500, vendorBaseCostAmount: 1200, shippingAmount: 300,
        taxAmount: 0, currency: 'USD' };
      for (const [attempt, next] of [
        ['2026-12-07T08:15:00Z', '2026-12-07T09:15:00.000Z'],
        ['2026-12-07T09:15:00Z', '2026-12-07T15:15:00.000Z'],
        ['2026-12-07T15:15:00Z', '2026-12-08T15:15:00.000Z'],
        ['2026-12-08T15:15:00Z', '2026-12-09T15:15:00.000Z'],
      ]) {
        const before = fetchOrderDetail.mock.calls.length;
        jest.setSystemTime(new Date(Date.parse(attempt) - 1));
        await trySyncSubmittedCosts(sibling);
        expect(fetchOrderDetail).toHaveBeenCalledTimes(before);
        jest.setSystemTime(new Date(attempt));
        await trySyncSubmittedCosts(sibling);
        expect(fetchOrderDetail).toHaveBeenCalledTimes(before + 1);
        expect(owner.vendorCostNextCheckAt.toISOString()).toBe(next);
      }

      fetchOrderDetail.mockResolvedValue({ id: 'BP-1', reference_id: 'BP-reference',
        currency: 'USD', items: [item, item] });
      jest.setSystemTime(new Date('2026-12-09T15:15:00Z'));
      await trySyncSubmittedCosts(sibling);
      expect(financePublic.updateActualVendorCost).toHaveBeenCalledTimes(1);
      expect(financePublic.updateActualVendorCost).toHaveBeenCalledWith(
        siblingItemId, expect.objectContaining({ totalAmount: 1500 }), { persistSource: expect.any(Function) },
      );
    } finally {
      jest.useRealTimers();
    }
  });

  test('reconciles duplicate SKUs by verified vendor line ID or explicitly pooled shipping', async () => {
    const { reconcileSubmittedCosts } = require('../../../src/modules/vendorSubmission/services/vendorOrderCost.service');
    const second = '660000000000000000120099';
    const snapshot = { ...submission.payloadSnapshot, fulfillQty: 1, vendorClientOrderId: 'ref',
      vendorCostCenter: { sku: 'SKU', currency: 'USD' }, bundledSubmissionIds: [submissionId, second] };
    const first = { ...submission, status: 'SUBMITTED', provider: 'BURGERPRINTS', vendorExternalOrderId: 'bp', payloadSnapshot: snapshot };
    repository.findById.mockResolvedValue(first);
    repository.listCostBundle.mockResolvedValue([{ ...first, _id: second, orderItemId: 'other' }, first]);
    const items = [{ id: 'heavy', amount: '23.54', shipping_fee: '9.54' }, { id: 'light', amount: '17.50', shipping_fee: '3.50' }]
      .map(line => ({ ...line, sub_amount: '14.00', tax_amount: '0', sku: 'SKU', quantity: 1, currency: 'USD' }));
    submitRegistry.getAdapter.mockReturnValue({ fetchOrderDetail: async () => ({ id: 'bp', reference_id: 'ref', currency: 'USD', items }) });
    const preview = options => reconcileSubmittedCosts(submissionId, { preview: true, ...options });
    await expect(preview({})).rejects.toThrow('Ambiguous');
    await expect(preview({ lineIds: { [submissionId]: 'light', [second]: 'light' } })).rejects.toThrow('does not match');
    expect((await preview({ lineIds: { [submissionId]: 'light', [second]: 'heavy' } })).map(x => x.cost.totalAmount)).toEqual([1750, 2354]);
    expect((await preview({ shareDuplicateShipping: true })).map(x => x.cost.shippingAmount)).toEqual([652, 652]);
    expect(financePublic.updateActualVendorCost).not.toHaveBeenCalled();
  });

  test('legacy MangoTee correction verifies both the paid bundle and the unpaid cancelled receipt', async () => {
    const { reconcileSubmittedCosts } = require('../../../src/modules/vendorSubmission/services/vendorOrderCost.service');
    const row = { ...submission, status: 'SUBMITTED', provider: 'MANGOTEE', vendorExternalOrderId: 'new',
      payloadSnapshot: { ...submission.payloadSnapshot, fulfillQty: 1, vendorCostCenter: { sku: 'A', currency: 'USD' } },
      submittedResponse: { data: { id: 'old-id', order_id: 'old', total: 23.2 } },
      vendorCost: { totalAmount: 2320, currency: 'USD', source: 'MANGOTEE_ORDER_RESPONSE' } };
    const sibling = { ...row, _id: 'other', orderItemId: 'second', vendorCost: null,
      payloadSnapshot: { ...row.payloadSnapshot, vendorCostCenter: { sku: 'B', currency: 'USD' } } };
    repository.findById.mockResolvedValue(row);
    repository.listCostBundle.mockResolvedValue([row, sibling]);
    const previous = { id: 'old-id', order_id: 'old', status: 'cancelled', payment_status: 'paid' };
    const current = { order_id: 'new', status: 'shipped', payment_status: 'paid', total: 40.4, shipping_fee: 12,
      subtotal: 28.4, items: [{ sku: 'B', quantity: 1 }, { sku: 'A', quantity: 1 }] };
    submitRegistry.getAdapter.mockReturnValue({ fetchOrderDetail: async id => id === 'new' ? current : previous });
    const run = () => reconcileSubmittedCosts(submissionId, { preview: true, reconcileMango: true });
    await expect(run()).rejects.toThrow('cancelled and unpaid');
    previous.payment_status = 'pending';
    const costs = await run();
    expect(costs.map(x => x.cost.totalAmount)).toEqual([2020, 2020]);
    expect(costs[0].cost.allocation.replacesVendorOrderId).toBe('old');
    current.items[0].sku = 'A';
    await expect(run()).rejects.toThrow('membership');
    expect(financePublic.updateActualVendorCost).not.toHaveBeenCalled();
  });

  test('syncs only Merchize fulfillment cost, ignoring the customer invoice', async () => {
    const row = { ...submission, provider: 'MERCHIZE', status: 'SUBMITTED', vendorExternalOrderId: 'receipt',
      vendorOrderCode: 'RB-1', payloadSnapshot: { ...submission.payloadSnapshot, fulfillQty: 1,
        vendorClientOrderId: 'marketplace-R2', vendorCostCenter: { currency: 'USD' } },
    };
    repository.recordVendorCostCheck.mockResolvedValue(row);
    repository.listCostBundle.mockResolvedValue([row]);
    financePublic.updateActualVendorCost.mockResolvedValue({ id: 'finance-snapshot' });
    submitRegistry.getAdapter.mockReturnValue({ fetchOrderDetail: jest.fn().mockResolvedValue({
      external_number: 'marketplace-R2', code: 'RB-1', items: [{ quantity: 1 }],
      invoice: { total: 50 }, fulfillment_cost: { total: 8.59, fulfillment_cost: 2.5,
        shipping_cost: 5.49, import_tax: 0.2, currency: 'USD' },
    }) });

    const { trySyncSubmittedCosts } = require('../../../src/modules/vendorSubmission/services/vendorOrderCost.service');
    await trySyncSubmittedCosts(row);
    expect(financePublic.updateActualVendorCost).toHaveBeenCalledWith(orderItemId, expect.objectContaining({
      source: 'MERCHIZE_ORDER_DETAIL', vendorBaseCostAmount: 250, shippingAmount: 549, taxAmount: 20,
      additionalFeesAmount: 40, totalAmount: 859, currency: 'USD',
    }), { persistSource: expect.any(Function) });
  });

  test('stores TwinklPrint quotes separately and syncs charges only for matching SKU and quantity', async () => {
    const row = { ...submission, provider: 'TWINKLPRINT', status: 'SUBMITTED', vendorExternalOrderId: 'TW-1',
      payloadSnapshot: { ...submission.payloadSnapshot, vendorClientOrderId: 'TW-1', fulfillQty: 1,
        vendorCostCenter: { sku: 'TEE', currency: 'USD' } } };
    repository.recordVendorCostCheck.mockResolvedValue(row);
    repository.listCostBundle.mockResolvedValue([row]);
    const detail = { order_id: 'TW-1', subtotal: 18.15, shipping_fee: 9, total: 28.15 };
    const fetchOrderDetail = jest.fn()
      .mockResolvedValueOnce({ ...detail, status: 'New', pendingCost: true, awaitingPaymentAmount: 2815,
        items: [{ sku: 'TEE', quantity: 1 }] })
      .mockResolvedValueOnce({ ...detail, items: [{ sku: 'WRONG', quantity: 1 }] })
      .mockResolvedValueOnce({ ...detail, items: [{ sku: 'TEE', quantity: 1 }] });
    submitRegistry.getAdapter.mockReturnValue({ fetchOrderDetail });
    const { trySyncSubmittedCosts } = require('../../../src/modules/vendorSubmission/services/vendorOrderCost.service');
    await trySyncSubmittedCosts(row);
    expect(repository.recordTwinklprintReadback).toHaveBeenCalledWith([row], 'New', 2815);
    expect(financePublic.updateActualVendorCost).not.toHaveBeenCalled();
    await trySyncSubmittedCosts(row);
    expect(financePublic.updateActualVendorCost).not.toHaveBeenCalled();
    await trySyncSubmittedCosts(row);
    expect(financePublic.updateActualVendorCost).toHaveBeenCalledWith(orderItemId, expect.objectContaining({
      source: 'TWINKLPRINT_ORDER_DETAIL', vendorBaseCostAmount: 1815, shippingAmount: 900, additionalFeesAmount: 100, totalAmount: 2815,
    }), { persistSource: expect.any(Function) });
  });

  test('reads MangoTee order detail when create response has no cost', async () => {
    const row = { ...submission, provider: 'MANGOTEE', status: 'SUBMITTED', vendorExternalOrderId: 'MT-1',
      payloadSnapshot: { ...submission.payloadSnapshot, fulfillQty: 1, vendorCostCenter: { currency: 'USD' } },
    };
    repository.recordVendorCostCheck.mockResolvedValue(row);
    repository.listCostBundle.mockResolvedValue([row]);
    financePublic.updateActualVendorCost.mockResolvedValue({ id: 'finance-snapshot' });
    const fetchOrderDetail = jest.fn().mockResolvedValue({ order_id: 'MT-1', subtotal: 18.15, shipping_fee: 9,
      ioss_fee: 0, total: 27.15, items: [{ quantity: 1 }] });
    submitRegistry.getAdapter.mockReturnValue({ fetchOrderDetail });

    await service.syncVendorCosts(row);
    expect(fetchOrderDetail).not.toHaveBeenCalled();
    const { trySyncSubmittedCosts } = require('../../../src/modules/vendorSubmission/services/vendorOrderCost.service');
    await trySyncSubmittedCosts(row);
    expect(fetchOrderDetail).toHaveBeenCalledWith('MT-1', expect.any(Object));
    const [checkedId, check] = repository.recordVendorCostCheck.mock.calls.at(-1);
    expect(checkedId).toBe(submissionId);
    expect(check.previousCheckedAt).toBeNull();
    expect(check.nextCheckAt.getTime() - check.checkedAt.getTime()).toBe(15 * 60000);
    expect(financePublic.updateActualVendorCost).toHaveBeenCalledWith(orderItemId, expect.objectContaining({
      source: 'MANGOTEE_ORDER_DETAIL', vendorBaseCostAmount: 1815, shippingAmount: 900, totalAmount: 2715,
    }), { persistSource: expect.any(Function) });
  });

  test.each(['LNG_GROUP', 'PRINTWAY', 'LENFUL', 'MERCHFOX', 'CUSTOM'])(
    '%s leaves Finance on estimate without a verified vendor price source', async (provider) => {
      await service.syncVendorCosts({ ...submission, provider, status: 'SUBMITTED', vendorExternalOrderId: 'vendor-1' });
      expect(submitRegistry.getAdapter).not.toHaveBeenCalled();
      expect(financePublic.updateActualVendorCost).not.toHaveBeenCalled();
    },
  );

  test('rejects a provider that does not match the mapped vendor snapshot', async () => {
    await expect(service.submitToVendor(submissionId, { provider: 'PRINTWAY', dryRun: false }, {
      permissions: ['VENDOR_SUBMISSIONS:WRITE'], accountId: actorId,
    })).rejects.toMatchObject({ statusCode: 400, code: 'VALIDATION_ERROR' });

    expect(repository.claimReadyForSubmit).not.toHaveBeenCalled();
  });

  test.each(['MANGOTEE', 'PRINTWAY', 'MERCHIZE', 'BURGERPRINTS', 'TWINKLPRINT'])('%s persists its client ID before dispatch and retains it on timeout', async (provider) => {
    vendorPublic.getVendorIntegrationAssignment.mockResolvedValue({ providerKey: provider, status: 'CONNECTED' });
    vendorOrderId.allocate.mockResolvedValue('113-ORDER-R3');
    const adapter = {
      provider,
      buildPayload: jest.fn((row) => ({ order_id: row.payloadSnapshot.vendorClientOrderId })),
      validatePayload: jest.fn(),
      submitPayload: jest.fn(async (payload) => {
        expect(payload.order_id).toBe('113-ORDER-R3');
        expect(repository.transitionStatus).toHaveBeenCalledWith(submissionId, ['SUBMITTING'], {
          payloadSnapshot: expect.objectContaining({ vendorClientOrderId: '113-ORDER-R3' }),
        });
        throw new Error('socket hang up');
      }),
    };
    submitRegistry.getAdapter.mockReturnValue(adapter);
    await expect(service.submitToVendor(submissionId, { dryRun: false }, { system: true })).rejects.toThrow('socket hang up');
    expect(vendorOrderId.allocate).toHaveBeenCalledTimes(1);
    expect(repository.transitionStatus).toHaveBeenLastCalledWith(submissionId, ['SUBMITTING'], expect.objectContaining({ status: 'NEEDS_REVIEW' }));
    repository.findById.mockResolvedValue({ ...submission, status: 'NEEDS_REVIEW' });
    await expect(service.retry(submissionId, {}, { system: true })).rejects.toMatchObject({ statusCode: 409 });
    expect(adapter.submitPayload).toHaveBeenCalledTimes(1);
  });

  describe('deferred manual vendor selection guard', () => {
    let previous;
    beforeEach(() => {
      previous = [config.mapping.manualApplyJobsEnabled, config.redis.enabled];
      config.mapping.manualApplyJobsEnabled = true;
      config.redis.enabled = true;
      productionPublic.getTasksByOrderId.mockResolvedValue([readyTask]);
    });
    afterEach(() => {
      [config.mapping.manualApplyJobsEnabled, config.redis.enabled] = previous;
    });

    test.each([1, 2])('sends a ready LNG order with %i stored production tasks', async (itemCount) => {
      const vendorProduct = { ...readyTask.vendorProduct, vendor: { id: vendorId, code: 'LNG_GROUP' } };
      const tasks = Array.from({ length: itemCount }, (_, index) => ({
        _id: index === 0 ? productionTaskId : '660000000000000000120020',
        orderItemId: index === 0 ? orderItemId : '660000000000000000120021',
        status: readyTask.status,
        vendorProductSnapshot: vendorProduct,
        vendorCostCenterSnapshot: { id: vendorCostCenterId, sku: `LNG-SKU-${index}` },
      }));
      productionPublic.getTasksByOrderId.mockResolvedValue(tasks);
      orderPublic.listItemsByOrder.mockResolvedValue(tasks.map(task => ({ _id: task.orderItemId, quantity: 1 })));
      vendorPublic.getVendorIntegrationAssignment.mockResolvedValue({ providerKey: 'LNG_GROUP', status: 'CONNECTED' });
      const ready = { ...submission, payloadSnapshot: { vendorProduct } };
      repository.findById.mockResolvedValue(ready);
      repository.transitionStatus.mockImplementation(async (_id, _statuses, patch) => Object.assign(ready, patch));
      repository.claimReadyForSubmit.mockImplementation(async () => ({ ...ready, status: 'SUBMITTING' }));
      const adapter = {
        provider: 'LNG_GROUP',
        buildPayload: jest.fn(row => row.payloadSnapshot.fulfillmentOrder),
        validatePayload: jest.fn(),
        submitPayload: jest.fn().mockResolvedValue({ externalId: 'LNG-ORDER-1', response: { success: true } }),
      };
      submitRegistry.getAdapter.mockReturnValue(adapter);

      await expect(service.submitToVendor(submissionId, { dryRun: false }, { system: true }))
        .resolves.toMatchObject({ status: 'SUBMITTED', vendorExternalOrderId: 'LNG-ORDER-1' });
      expect(repository.claimReadyForSubmit).toHaveBeenCalledWith(submissionId, expect.objectContaining({
        taskIds: tasks.map(task => task._id),
      }));
      expect(adapter.submitPayload).toHaveBeenCalledTimes(1);
      expect(adapter.submitPayload.mock.calls[0][0].items.map(item => item.costCenterSnapshot)).toEqual(tasks.map(task =>
        expect.objectContaining({ vendorProductId, vendorProductSKU: task.vendorCostCenterSnapshot.sku })));
    });

    test.each([true, false])('only bypasses an isolated, repairable case for the original approved production task (%s)', async ready => {
      const failed = { ...submission, status: 'FAILED', provider: 'PRINTWAY' };
      repository.findById.mockResolvedValueOnce(failed).mockResolvedValue({ ...failed, status: 'READY' });
      productionPublic.getTasksByOrderId.mockResolvedValue([{ ...readyTask, status: 'BLOCKED', blockers: ['OPEN_CASE'] }]);
      productionPublic.isReadyExceptCase.mockReturnValue(ready);
      orderPublic.listItemsByOrder.mockResolvedValue([{ id: orderItemId }]);
      orderPublic.assertMarketplaceAllowsFulfillment.mockResolvedValue({ _id: orderId, hasBlockingCase: true });
      orderPublic.hasBlockingOrderCase.mockImplementation(async (_, scope) => scope.action !== 'RETRY_VENDOR');
      vendorPublic.getVendorIntegrationAssignment.mockResolvedValue({ providerKey: 'PRINTWAY', status: 'CONNECTED' });
      const submitPayload = jest.fn().mockResolvedValue({ externalId: 'one' });
      submitRegistry.getAdapter.mockReturnValue({ provider: 'PRINTWAY', buildPayload: () => ({}), validatePayload: () => {}, submitPayload });
      const result = service.retry(submissionId, { resend: true }, { accountId: actorId, permissions: ['VENDOR_SUBMISSIONS:WRITE'] });
      if (ready) await expect(result).resolves.toMatchObject({ status: 'SUBMITTED' });
      else await expect(result).rejects.toMatchObject({ statusCode: 409 });
      expect(submitPayload).toHaveBeenCalledTimes(ready ? 1 : 0);
    });

    test('blocks actual dispatch for the order while a selection is pending', async () => {
      mappingPublic.isVendorSelectionSyncPending.mockResolvedValue(true);
      await expect(service.submitToVendor(submissionId, { dryRun: false }, { system: true }))
        .rejects.toMatchObject({ statusCode: 409, message: expect.stringMatching(/selection/i) });
      expect(withDistributedLock).toHaveBeenCalledWith(`manual-vendor-selection:${orderId}`, expect.any(Function));
      expect(mappingPublic.isVendorSelectionSyncPending).toHaveBeenCalledWith(orderId);
      expect(repository.claimReadyForSubmit).not.toHaveBeenCalled();
      expect(submitRegistry.getAdapter.mock.results[0].value.submitPayload).not.toHaveBeenCalled();
    });

    test('blocks claim when the order lock is already held', async () => {
      withDistributedLock.mockResolvedValue(null);
      await expect(service.submitToVendor(submissionId, { dryRun: false }, { system: true }))
        .rejects.toMatchObject({ statusCode: 409, message: expect.stringMatching(/selection/i) });
      expect(mappingPublic.isVendorSelectionSyncPending).not.toHaveBeenCalled();
      expect(repository.claimReadyForSubmit).not.toHaveBeenCalled();
    });

    test('rejects a READY submission snapshot that predates the completed rematch', async () => {
      productionPublic.getTasksByOrderId.mockResolvedValue([{ ...readyTask, vendorCostCenter: { id: 'new-center' } }]);
      await expect(service.submitToVendor(submissionId, { dryRun: false }, { system: true }))
        .rejects.toMatchObject({ statusCode: 409, message: expect.stringMatching(/selection/i) });
      expect(repository.claimReadyForSubmit).not.toHaveBeenCalled();
      expect(orderPublic.ensureOpenOrderCase).not.toHaveBeenCalled();
    });

    test('parks a stale selection after QC without retrying a stale submission or posting', async () => {
      productionPublic.getTasksByOrderId.mockResolvedValue([{ ...readyTask, vendorCostCenter: { id: 'new-center' } }]);
      repository.findActiveByProductionTask.mockResolvedValue(submission);
      await expect(service.dispatchAfterQc(productionTaskId, { system: true, source: 'PRODUCTION_QC_DISPATCH' }))
        .resolves.toMatchObject({ deferred: true, reason: 'VENDOR_SELECTION_CHANGED' });
      expect(orderPublic.ensureOpenOrderCase).toHaveBeenCalledWith(expect.objectContaining({
        orderId, orderItemId, caseType: 'VENDOR_SUBMISSION', title: expect.stringMatching(/selection/i),
      }), expect.objectContaining({ system: true }));
      expect(repository.claimReadyForSubmit).not.toHaveBeenCalled();
    });

    test('keeps a pending mapping retryable without opening a case', async () => {
      mappingPublic.isVendorSelectionSyncPending.mockResolvedValue(true);
      repository.findActiveByProductionTask.mockResolvedValue(submission);
      await expect(service.dispatchAfterQc(productionTaskId, { system: true, source: 'PRODUCTION_QC_DISPATCH' }))
        .rejects.toThrow(/synchronized/);
      expect(orderPublic.ensureOpenOrderCase).not.toHaveBeenCalled();
      expect(repository.claimReadyForSubmit).not.toHaveBeenCalled();
    });

    test('rejects a bundle whose sibling snapshot predates the completed rematch', async () => {
      const sibling = {
        ...readyTask,
        id: 'sibling-task',
        orderItemId: 'sibling-item',
        vendorCostCenter: { id: 'new-sibling-center' },
      };
      productionPublic.getTasksByOrderId.mockResolvedValue([readyTask, sibling]);
      repository.findById.mockResolvedValue({
        ...submission,
        payloadSnapshot: {
          ...submission.payloadSnapshot,
          bundledTaskIds: [productionTaskId, sibling.id],
          bundledItems: [
            { vendorProduct: readyTask.vendorProduct, vendorCostCenter: readyTask.vendorCostCenter, production: { taskId: productionTaskId } },
            { vendorProduct: sibling.vendorProduct, vendorCostCenter: { id: 'old-sibling-center' }, production: { taskId: sibling.id } },
          ],
        },
      });
      await expect(service.submitToVendor(submissionId, { dryRun: false }, { system: true }))
        .rejects.toMatchObject({ statusCode: 409, message: expect.stringMatching(/selection/i) });
      expect(repository.claimReadyForSubmit).not.toHaveBeenCalled();
    });

    test('blocks manual mark-submitted while the vendor selection is pending', async () => {
      mappingPublic.isVendorSelectionSyncPending.mockResolvedValue(true);
      await expect(service.markSubmitted(submissionId, { system: true }))
        .rejects.toMatchObject({ statusCode: 409, message: expect.stringMatching(/selection/i) });
      expect(repository.updateById).not.toHaveBeenCalled();
      expect(repository.transitionStatus).not.toHaveBeenCalled();
    });

    test('claims the current vendor selection while holding the lock and releases before dispatch', async () => {
      let held = false;
      withDistributedLock.mockImplementation(async (_key, run) => {
        held = true;
        try {
          return await run();
        } finally {
          held = false;
        }
      });
      const claim = repository.claimReadyForSubmit.getMockImplementation();
      repository.claimReadyForSubmit.mockImplementation(async (...args) => {
        expect(held).toBe(true);
        return claim(...args);
      });
      const adapter = submitRegistry.getAdapter();
      adapter.submitPayload.mockImplementation(async () => {
        expect(held).toBe(false);
        return { externalId: 'MZ-LOCK-SAFE', response: { success: true } };
      });

      await expect(service.submitToVendor(submissionId, { dryRun: false }, { system: true }))
        .resolves.toMatchObject({ status: 'SUBMITTED', vendorExternalOrderId: 'MZ-LOCK-SAFE' });
      expect(repository.claimReadyForSubmit).toHaveBeenCalledWith(submissionId, expect.objectContaining({
        taskIds: [productionTaskId],
      }));
    });

    test('exposes the protected bundle owner to the rematch guard', async () => {
      repository.findClaimedBundleOwner.mockResolvedValue({ _id: 'bundle-owner', status: 'SUBMITTING', unused: true });
      await expect(service.findClaimedBundleOwnerForProductionTask(orderId, productionTaskId))
        .resolves.toEqual({ id: 'bundle-owner', status: 'SUBMITTING' });
      expect(repository.findClaimedBundleOwner).toHaveBeenCalledWith({ orderId, productionTaskId },
        ['SUBMITTING', 'SUBMITTED', 'NEEDS_REVIEW']);
    });

    test('leaves dry-run and already-submitted reconciliation outside the gate', async () => {
      mappingPublic.isVendorSelectionSyncPending.mockResolvedValue(true);
      await service.submitToVendor(submissionId, { dryRun: true }, { system: true });
      repository.findById.mockResolvedValue({ ...submission, status: 'SUBMITTED' });
      await service.submitToVendor(submissionId, { dryRun: false }, { system: true });
      expect(withDistributedLock).not.toHaveBeenCalled();
      expect(repository.claimReadyForSubmit).not.toHaveBeenCalled();
      expect(productionPublic.markSentToVendor).toHaveBeenCalled();
    });
  });

  test.each(['MANGOTEE', 'PRINTWAY', 'TWINKLPRINT'])('%s dry run does not reserve an ID', async (provider) => {
    vendorPublic.getVendorIntegrationAssignment.mockResolvedValue({ providerKey: provider, status: 'CONNECTED' });
    submitRegistry.getAdapter.mockReturnValue({ provider, buildPayload: jest.fn(() => ({ order_id: '113-ORDER' })), validatePayload: jest.fn() });
    await service.submitToVendor(submissionId, {}, { system: true });
    expect(vendorOrderId.allocate).not.toHaveBeenCalled();
    expect(repository.claimReadyForSubmit).not.toHaveBeenCalled();
  });

  test.each([
    [true, 'ORM1', 'ALPHA', 'US', 'standard', undefined],
    [false, 'ORM1', 'ALPHA', 'US', 'standard', undefined],
    [true, 'US1', 'TIKTOK', 'US', 'standard', 'auto'],
    [false, 'US1', 'TIKTOK', 'US', 'standard', 'auto'],
    [true, 'TIKTOK', 'TIKTOK', 'CA', 'standard', undefined],
    [true, 'US1', 'US1', 'US', 'express', undefined],
    [true, 'US1', null, 'US', 'standard', 'unresolved'],
  ])('MangoTee uses variant lines for carrier eligibility (dryRun: %s, lines %s/%s, %s %s)', async (dryRun, firstLine, secondLine, countryCode, method, carrier) => {
    const mangoAdapter = require('../../../src/modules/vendorSubmission/services/submitAdapters/mangotee.adapter');
    const snapshot = {
      ...submission.payloadSnapshot,
      orderSnapshot: { shippingAddress: {
        name: 'Jane Buyer', addressLine1: '123 Main', city: 'Boise', stateOrProvince: 'ID',
        postalCode: '83701', countryCode,
      } },
      shippingMethod: method,
      mangoteeProductionLineId: 'STALE-LINE',
      vendorCostCenter: { sku: 'ACSO2MT4' },
    };
    const bundled = { ...submission, payloadSnapshot: { ...snapshot, bundledItems: [
      snapshot,
      { ...snapshot, vendorProduct: { id: '660000000000000000120099' }, vendorCostCenter: { sku: 'CTS-AC-0008' } },
    ] } };
    repository.findById.mockResolvedValue(bundled);
    repository.claimReadyForSubmit.mockResolvedValue({ ...bundled, status: 'SUBMITTING' });
    vendorPublic.getVendorIntegrationAssignment.mockResolvedValue({ providerKey: 'MANGOTEE', status: 'CONNECTED' });
    vendorPublic.getVendorProductOptions.mockImplementation(async (id) => ({
      allCandidates: id === vendorProductId
        ? [{ sku: 'ACSO2MT4', productionLine: firstLine }]
        : [{ sku: 'CTS-AC-0008', productionLine: secondLine }],
    }));
    const adapter = { ...mangoAdapter, submitPayload: jest.fn().mockResolvedValue({
      externalId: 'MANGO-1', response: { status: true },
    }) };
    submitRegistry.getAdapter.mockReturnValue(adapter);

    const submitted = service.submitToVendor(submissionId, { dryRun }, { system: true });
    if (carrier === 'unresolved') {
      await expect(submitted).rejects.toMatchObject({ code: 'VALIDATION_ERROR', details: { skus: ['CTS-AC-0008'] } });
      expect(adapter.submitPayload).not.toHaveBeenCalled();
      return;
    }
    const result = await submitted;
    const payload = dryRun ? result.payload : adapter.submitPayload.mock.calls[0][0];

    expect(payload.items.map((item) => item.sku)).toEqual(['ACSO2MT4', 'CTS-AC-0008']);
    expect(payload).not.toHaveProperty('production_line_id');
    if (carrier) expect(payload.preferred_carrier).toBe(carrier);
    else expect(payload).not.toHaveProperty('preferred_carrier');
    if (countryCode !== 'US' || method !== 'standard') {
      expect(vendorPublic.getVendorProductOptions).not.toHaveBeenCalled();
    }
    expect(vendorPublic.getVendorProductById).not.toHaveBeenCalled();
    expect(vendorPublic.getVendorProductionLines).not.toHaveBeenCalled();
    if (dryRun) expect(adapter.submitPayload).not.toHaveBeenCalled();
    else expect(result).toMatchObject({ status: 'SUBMITTED', vendorExternalOrderId: 'MANGO-1' });
  });

  test.each(['US1', 'TIKTOK'])('preserves an explicit USPS carrier for a confirmed %s SKU', async (productionLine) => {
    const mangoAdapter = require('../../../src/modules/vendorSubmission/services/submitAdapters/mangotee.adapter');
    repository.findById.mockResolvedValue({ ...submission, payloadSnapshot: {
      ...submission.payloadSnapshot,
      orderSnapshot: { shippingAddress: {
        name: 'Jane Buyer', addressLine1: '123 Main', city: 'Boise', stateOrProvince: 'ID',
        postalCode: '83701', countryCode: 'US',
      } },
      preferredCarrier: 'usps',
      vendorCostCenter: { sku: 'CONFIRMED-SKU' },
    } });
    vendorPublic.getVendorIntegrationAssignment.mockResolvedValue({ providerKey: 'MANGOTEE', status: 'CONNECTED' });
    vendorPublic.getVendorProductOptions.mockResolvedValueOnce({ allCandidates: [{ sku: 'CONFIRMED-SKU', productionLine }] });
    submitRegistry.getAdapter.mockReturnValue(mangoAdapter);

    const result = await service.submitToVendor(submissionId, { dryRun: true }, { system: true });
    expect(result.payload).toMatchObject({ preferred_carrier: 'usps' });
  });

  test('never sends if the allocated client ID cannot be persisted', async () => {
    vendorPublic.getVendorIntegrationAssignment.mockResolvedValue({ providerKey: 'MANGOTEE', status: 'CONNECTED' });
    vendorOrderId.allocate.mockResolvedValue('113-ORDER-R2');
    repository.transitionStatus.mockRejectedValueOnce(new Error('database unavailable'));
    const adapter = { provider: 'MANGOTEE', submitPayload: jest.fn() };
    submitRegistry.getAdapter.mockReturnValue(adapter);
    await expect(service.submitToVendor(submissionId, { dryRun: false }, { system: true })).rejects.toThrow('database unavailable');
    expect(adapter.submitPayload).not.toHaveBeenCalled();
  });

  test('a blocked sibling remains known-unsent and does not change the unresolved primary', async () => {
    vendorPublic.getVendorIntegrationAssignment.mockResolvedValue({ providerKey: 'MANGOTEE', status: 'CONNECTED' });
    vendorOrderId.allocate.mockRejectedValue(Object.assign(new Error('primary needs reconciliation'), { statusCode: 409 }));
    const adapter = { provider: 'MANGOTEE', submitPayload: jest.fn() };
    submitRegistry.getAdapter.mockReturnValue(adapter);
    await expect(service.submitToVendor(submissionId, { dryRun: false }, { system: true })).rejects.toThrow('primary needs reconciliation');
    expect(repository.transitionStatus).toHaveBeenCalledTimes(1);
    expect(repository.transitionStatus).toHaveBeenCalledWith(submissionId, ['SUBMITTING'], expect.objectContaining({ status: 'FAILED' }));
    expect(adapter.submitPayload).not.toHaveBeenCalled();
  });

  test('remote-found reconciliation marks bundle siblings submitted with the same client ID', async () => {
    const siblingId = '660000000000000000120088';
    const primary = { ...submission, provider: 'MANGOTEE', status: 'NEEDS_REVIEW', payloadSnapshot: {
      ...submission.payloadSnapshot, vendorClientOrderId: '113-ORDER-R2', bundledSubmissionIds: [submissionId, siblingId],
    } };
    repository.findById.mockResolvedValueOnce(primary).mockResolvedValueOnce({ ...submission, _id: siblingId });
    repository.transitionStatus.mockImplementation(async (id, _from, patch) => ({ ...(id === submissionId ? primary : submission), _id: id, ...patch }));
    await service.reconcile(submissionId, { outcome: 'REMOTE_FOUND', vendorExternalOrderId: '113-ORDER-R2' }, { system: true });
    expect(repository.transitionStatus).toHaveBeenCalledWith(siblingId, expect.any(Array), expect.objectContaining({
      status: 'SUBMITTED', vendorExternalOrderId: '113-ORDER-R2', payloadSnapshot: expect.objectContaining({ vendorClientOrderId: '113-ORDER-R2' }),
    }));
  });

  test.each(['MANGOTEE', 'PRINTWAY', 'BURGERPRINTS', 'MERCHIZE', 'LNG_GROUP', 'MERCHFOX', 'LENFUL', 'TWINKLPRINT'])('%s gateway timeout requires reconciliation instead of a new retry ID', async (provider) => {
    vendorPublic.getVendorIntegrationAssignment.mockResolvedValue({ providerKey: provider, status: 'CONNECTED' });
    vendorOrderId.allocate.mockResolvedValue('113-ORDER-R2');
    const error = Object.assign(new Error('gateway timeout'), { details: { statusCode: 504, response: { message: 'timeout' } } });
    submitRegistry.getAdapter.mockReturnValue({ provider, buildPayload: jest.fn(() => ({ order_id: '113-ORDER-R2' })), validatePayload: jest.fn(), submitPayload: jest.fn().mockRejectedValue(error) });
    await expect(service.submitToVendor(submissionId, { dryRun: false }, { system: true })).rejects.toThrow('gateway timeout');
    expect(repository.transitionStatus).toHaveBeenLastCalledWith(submissionId, ['SUBMITTING'], expect.objectContaining({ status: 'NEEDS_REVIEW' }));
  });

  test.each(['SUBMITTING', 'NEEDS_REVIEW'])('cannot cancel %s to bypass reconciliation and create a new ID', async (status) => {
    repository.findById.mockResolvedValue({ ...submission, status });
    await expect(service.cancel(submissionId, {}, { system: true })).rejects.toMatchObject({ statusCode: 409 });
    expect(repository.transitionStatus).not.toHaveBeenCalled();
  });

  test('cancellation loses safely to a concurrent submission claim', async () => {
    repository.transitionStatus.mockResolvedValueOnce(null);
    await expect(service.cancel(submissionId, {}, { system: true })).rejects.toMatchObject({ statusCode: 409 });
    expect(auditPublic.record).not.toHaveBeenCalled();
  });

  test('retry cannot reopen a submission cancelled by a concurrent rematch', async () => {
    repository.findById.mockResolvedValueOnce({ ...submission, status: 'FAILED' });
    repository.transitionStatus.mockResolvedValueOnce(null);
    await expect(service.retry(submissionId, {}, { system: true })).rejects.toMatchObject({ statusCode: 409 });
    expect(repository.transitionStatus).toHaveBeenCalledWith(submissionId, ['FAILED'], expect.objectContaining({ status: 'READY' }));
    expect(auditPublic.record).not.toHaveBeenCalled();
  });

  test('failed rematch does not cancel a submission that has already moved to ready', async () => {
    repository.findById.mockResolvedValueOnce({ ...submission, status: 'READY' });
    await expect(service.cancel(submissionId, { expectedStatus: 'FAILED' }, { system: true }))
      .rejects.toMatchObject({ statusCode: 409 });
    expect(repository.transitionStatus).not.toHaveBeenCalled();
  });

  test('does not dispatch a submission when the vendor has no integration', async () => {
    vendorPublic.getVendorIntegrationAssignment.mockResolvedValueOnce(null);

    await expect(service.submitToVendor(submissionId, { dryRun: false }, {
      permissions: ['VENDOR_SUBMISSIONS:WRITE'], accountId: actorId,
    })).rejects.toMatchObject({ statusCode: 400, code: 'VALIDATION_ERROR' });

    expect(submitRegistry.getAdapter).not.toHaveBeenCalled();
    expect(repository.claimReadyForSubmit).not.toHaveBeenCalled();
  });

  test('does not dispatch a Generic API integration through a native adapter', async () => {
    vendorPublic.getVendorIntegrationAssignment.mockResolvedValueOnce({ providerKey: 'CUSTOM' });

    await expect(service.submitToVendor(submissionId, { dryRun: false }, {
      permissions: ['VENDOR_SUBMISSIONS:WRITE'], accountId: actorId,
    })).rejects.toMatchObject({ statusCode: 400, code: 'VALIDATION_ERROR' });

    expect(submitRegistry.getAdapter).not.toHaveBeenCalled();
    expect(repository.claimReadyForSubmit).not.toHaveBeenCalled();
  });

  test('does not claim a submission for a disconnected native integration', async () => {
    vendorPublic.getVendorIntegrationAssignment.mockResolvedValueOnce({
      providerKey: 'MERCHIZE', status: 'DISCONNECTED',
    });

    await expect(service.submitToVendor(submissionId, { dryRun: false }, {
      permissions: ['VENDOR_SUBMISSIONS:WRITE'], accountId: actorId,
    })).rejects.toMatchObject({ statusCode: 400, code: 'VALIDATION_ERROR' });

    expect(repository.claimReadyForSubmit).not.toHaveBeenCalled();
  });

  test('allows only one atomic claim to invoke the provider', async () => {
    repository.claimReadyForSubmit.mockResolvedValueOnce(null);

    await expect(service.submitToVendor(submissionId, { dryRun: false }, {
      permissions: ['VENDOR_SUBMISSIONS:WRITE'], accountId: actorId,
    })).rejects.toMatchObject({ statusCode: 409 });

    expect(submitRegistry.getAdapter.mock.results[0].value.submitPayload).not.toHaveBeenCalled();
  });

  test('moves an ambiguous transport outcome to needs review', async () => {
    submitRegistry.getAdapter.mockReturnValueOnce({
      provider: 'MERCHIZE', buildPayload: jest.fn(() => ({ order_id: 'stable' })),
      validatePayload: jest.fn(),
      submitPayload: jest.fn().mockRejectedValueOnce(Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' })),
    });

    await expect(service.submitToVendor(submissionId, { dryRun: false }, {
      permissions: ['VENDOR_SUBMISSIONS:WRITE'], accountId: actorId,
    })).rejects.toMatchObject({ code: 'ECONNRESET' });

    expect(repository.transitionStatus).toHaveBeenCalledWith(
      submissionId,
      ['SUBMITTING'],
      expect.objectContaining({ status: 'NEEDS_REVIEW', failureReason: 'socket hang up' }),
    );
  });

  test('redelivery after the vendor accepted but the connection dropped never posts twice', async () => {
    const remote = jest.fn().mockRejectedValueOnce(Object.assign(new Error('lost reply'), { code: 'ECONNRESET' }));
    submitRegistry.getAdapter.mockReturnValue({
      provider: 'MERCHIZE', buildPayload: () => ({}), validatePayload: jest.fn(), submitPayload: remote,
    });
    let status = 'READY';
    repository.transitionStatus.mockImplementation(async (_id, _from, patch) => {
      if (patch.status) status = patch.status;
      return { ...submission, ...patch, status };
    });
    await expect(service.submitToVendor(submissionId, { dryRun: false }, { system: true })).rejects.toThrow('lost reply');
    expect(status).toBe('NEEDS_REVIEW');
    repository.findQcDispatchState.mockResolvedValue({ ...submission, status });
    await service.dispatchAfterQc(productionTaskId, { system: true });
    expect(remote).toHaveBeenCalledTimes(1);
  });

  test('a worker crash during an external send parks the expired claim for reconciliation', async () => {
    const claimedAt = new Date(Date.now() - 3600000);
    repository.findQcDispatchState.mockResolvedValue({ ...submission, status: 'SUBMITTING', submitClaimedAt: claimedAt });
    repository.quarantineStaleClaim.mockResolvedValue({ modifiedCount: 1 });
    await service.dispatchAfterQc(productionTaskId, { system: true });
    expect(repository.quarantineStaleClaim).toHaveBeenCalledWith(submissionId, claimedAt, expect.any(Date));
    expect(submitRegistry.getAdapter).not.toHaveBeenCalled();
  });

  test.each([200, 409])('an inconclusive vendor receipt (HTTP %s) in the QC worker is held for review', async statusCode => {
    const error = Object.assign(new Error('missing vendor receipt'), { details: { statusCode, response: {} } });
    submitRegistry.getAdapter.mockReturnValue({
      provider: 'MERCHIZE', buildPayload: () => ({}), validatePayload: jest.fn(), submitPayload: jest.fn().mockRejectedValue(error),
    });
    await expect(service.submitToVendor(submissionId, { dryRun: false }, { system: true, source: 'PRODUCTION_QC_DISPATCH' }))
      .rejects.toThrow('missing vendor receipt');
    expect(repository.transitionStatus).toHaveBeenLastCalledWith(submissionId, ['SUBMITTING'], expect.objectContaining({ status: 'NEEDS_REVIEW' }));
  });

  test('a retryable failure before the first POST releases the claim', async () => {
    vendorPublic.getVendorIntegrationCredential.mockRejectedValueOnce(new Error('temporary lookup failure'));
    await expect(service.submitToVendor(submissionId, { dryRun: false }, { system: true, source: 'PRODUCTION_QC_DISPATCH' })).rejects.toThrow('temporary lookup');
    expect(repository.transitionStatus).toHaveBeenLastCalledWith(submissionId, ['SUBMITTING'], {
      status: 'READY', submitClaimedAt: null,
    });
    expect(submitRegistry.getAdapter.mock.results[0].value.submitPayload).not.toHaveBeenCalled();
  });

  test('concurrent sibling QC jobs select the same bundle owner before the external send', async () => {
    const otherTaskId = '660000000000000000120022';
    const otherItemId = '660000000000000000120024';
    const otherSubmissionId = '660000000000000000120021';
    const task = { ...readyTask, qcStatus: 'PASSED', vendorProduct: { vendor: { code: 'MERCHIZE' } } };
    const sibling = { ...task, id: otherTaskId, orderItemId: otherItemId };
    productionPublic.getTaskById.mockImplementation(async id => id === otherTaskId ? sibling : task);
    productionPublic.getTasksByOrderId.mockResolvedValue([sibling, task]);
    orderPublic.listItemsByOrder.mockResolvedValue([{ id: otherItemId }, { id: orderItemId }]);
    repository.findActiveByProductionTask.mockImplementation(async id => ({
      ...submission, _id: id === otherTaskId ? otherSubmissionId : submissionId, productionTaskId: id, payloadSnapshot: {},
    }));
    repository.transitionStatus.mockResolvedValue(null);
    const results = await Promise.allSettled([productionTaskId, otherTaskId].map(id =>
      service.createAndSubmitFromProductionTask(id, { system: true })));
    expect(results.map(r => r.status)).toEqual(['rejected', 'rejected']);
    expect(repository.transitionStatus.mock.calls.map(([id]) => id)).toEqual([submissionId, submissionId]);
  });

  test('moves missing vendor credentials to failed without masking the validation error', async () => {
    vendorPublic.getVendorIntegrationCredential.mockResolvedValueOnce(null);

    await expect(service.submitToVendor(submissionId, { dryRun: false }, {
      permissions: ['VENDOR_SUBMISSIONS:WRITE'], accountId: actorId,
    })).rejects.toMatchObject({ statusCode: 400, code: 'VALIDATION_ERROR' });

    expect(repository.transitionStatus).toHaveBeenCalledWith(
      submissionId,
      ['SUBMITTING'],
      expect.objectContaining({ status: 'FAILED', submittedResponse: null }),
    );
  });

  test('repairs production handoff for an already submitted submission without posting again', async () => {
    repository.findById.mockResolvedValueOnce({ ...submission, status: 'SUBMITTED' });

    const result = await service.submitToVendor(submissionId, { dryRun: false }, {
      permissions: ['VENDOR_SUBMISSIONS:WRITE'], accountId: actorId,
    });

    expect(productionPublic.markSentToVendor).toHaveBeenCalled();
    expect(shipmentPublic.ensureFromVendorSubmission).toHaveBeenCalledWith(
      submissionId,
      expect.objectContaining({ permissions: ['VENDOR_SUBMISSIONS:WRITE'] }),
    );
    expect(submitRegistry.getAdapter).not.toHaveBeenCalled();
    expect(result.status).toBe('SUBMITTED');
  });

  test('preview of an already submitted order never repairs or writes costs', async () => {
    repository.findById.mockResolvedValueOnce({ ...submission, status: 'SUBMITTED', submittedResponse: { total: 10 } });
    await service.submitToVendor(submissionId, {}, { permissions: ['VENDOR_SUBMISSIONS:WRITE'], accountId: actorId });
    expect(productionPublic.markSentToVendor).not.toHaveBeenCalled();
    expect(shipmentPublic.ensureFromVendorSubmission).not.toHaveBeenCalled();
    expect(repository.transitionStatus).not.toHaveBeenCalled();
  });

  test('reconciles a remotely found order and repairs production handoff', async () => {
    repository.findById.mockResolvedValueOnce({ ...submission, status: 'NEEDS_REVIEW' });
    repository.transitionStatus.mockResolvedValueOnce({
      ...submission, status: 'SUBMITTED', vendorExternalOrderId: 'MZ-REMOTE-1',
    });

    const result = await service.reconcile(submissionId, {
      outcome: 'REMOTE_FOUND', vendorExternalOrderId: 'MZ-REMOTE-1', reason: 'Found in provider portal',
    }, { permissions: ['VENDOR_SUBMISSIONS:WRITE'], accountId: actorId });

    expect(repository.transitionStatus).toHaveBeenCalledWith(submissionId, ['NEEDS_REVIEW'], expect.objectContaining({
      status: 'SUBMITTED', vendorExternalOrderId: 'MZ-REMOTE-1',
    }));
    expect(productionPublic.markSentToVendor).toHaveBeenCalled();
    expect(result.status).toBe('SUBMITTED');
  });

  test('reconciles a confirmed missing remote order back to ready without posting', async () => {
    repository.findById.mockResolvedValueOnce({ ...submission, status: 'NEEDS_REVIEW' });
    repository.transitionStatus.mockResolvedValueOnce({ ...submission, status: 'READY', submitClaimedAt: null });

    const result = await service.reconcile(submissionId, {
      outcome: 'REMOTE_NOT_FOUND', reason: 'Provider lookup returned no order',
    }, { permissions: ['VENDOR_SUBMISSIONS:WRITE'], accountId: actorId });

    expect(result.status).toBe('READY');
    expect(productionPublic.markSentToVendor).not.toHaveBeenCalled();
  });

  test('submit to vendor posts payload, marks submission submitted, and calls production handoff', async () => {
    const result = await service.submitToVendor(submissionId, { provider: 'MERCHIZE', dryRun: false }, {
      permissions: ['VENDOR_SUBMISSIONS:WRITE'],
      accountId: actorId,
    });

    const adapter = submitRegistry.getAdapter.mock.results[0].value;
    expect(adapter.submitPayload).toHaveBeenCalledWith(
      expect.objectContaining({ order_id: '113-TEST-ORDER' }),
      expect.objectContaining({ idempotencyKey: `vendor-submission:${submissionId}` }),
    );
    expect(repository.transitionStatus).toHaveBeenCalledWith(submissionId, ['SUBMITTING'], expect.objectContaining({
      status: 'SUBMITTED',
      provider: 'MERCHIZE',
      vendorExternalOrderId: 'MZ-ORDER-1',
      submittedBy: actorId,
      submittedAt: expect.any(Date),
      submittedResponse: { success: true, data: { _id: 'MZ-ORDER-1' } },
    }));
    expect(productionPublic.markSentToVendor).toHaveBeenCalledWith(productionTaskId, submissionId, expect.objectContaining({
      accountId: actorId,
      auditActorType: 'ACCOUNT',
      auditSource: 'HTTP',
    }));
    expect(result).toMatchObject({
      status: 'SUBMITTED',
      provider: 'MERCHIZE',
      vendorExternalOrderId: 'MZ-ORDER-1',
    });
    expect(auditPublic.record).toHaveBeenCalledWith(expect.objectContaining({
      action: 'VENDOR_SUBMISSION_SUBMITTED',
      metadata: { provider: 'MERCHIZE' },
    }), {});
    expect(JSON.stringify(auditPublic.record.mock.calls[0][0])).not.toContain('MZ-ORDER-1');
  });

  test('persists an R2 reference for a new Merchize submission after reset', async () => {
    vendorOrderId.allocate.mockResolvedValue('113-TEST-ORDER-R2');
    const retrySubmission = {
      ...submission,
      submitAttemptCount: 1,
      payloadSnapshot: {
        ...submission.payloadSnapshot,
        orderItem: { ...submission.payloadSnapshot.orderItem, externalOrderId: '113-TEST-ORDER' },
      },
    };
    repository.findById.mockResolvedValueOnce(retrySubmission);
    repository.claimReadyForSubmit.mockResolvedValueOnce({
      ...retrySubmission,
      status: 'SUBMITTING',
      provider: 'MERCHIZE',
      submitAttemptCount: 1,
    });
    repository.updateById.mockImplementation(async (_id, patch) => ({ ...retrySubmission, ...patch }));

    await service.submitToVendor(submissionId, { provider: 'MERCHIZE', dryRun: false }, {
      permissions: ['VENDOR_SUBMISSIONS:WRITE'], accountId: actorId,
    });

    expect(repository.transitionStatus).toHaveBeenCalledWith(submissionId, ['SUBMITTING'], expect.objectContaining({
      payloadSnapshot: expect.objectContaining({ merchizeExternalOrderId: '113-TEST-ORDER-R2' }),
    }));
  });

  test('submit to vendor stores failed status when vendor rejects after POST', async () => {
    submitRegistry.getAdapter.mockReturnValueOnce({
      provider: 'MERCHIZE',
      buildPayload: jest.fn(() => ({ order_id: '113-TEST-ORDER' })),
      validatePayload: jest.fn(),
      submitPayload: jest.fn().mockRejectedValueOnce(Object.assign(new Error('Merchize rejected order'), {
        statusCode: 409,
        code: 'CONFLICT_ERROR',
        details: { response: { success: false, message: 'Invalid Merchize SKU' } },
      })),
    });

    await expect(service.submitToVendor(submissionId, { provider: 'MERCHIZE', dryRun: false }, {
      permissions: ['VENDOR_SUBMISSIONS:WRITE'],
      accountId: actorId,
    })).rejects.toMatchObject({
      statusCode: 409,
      code: 'CONFLICT_ERROR',
    });

    expect(repository.transitionStatus).toHaveBeenCalledWith(submissionId, ['SUBMITTING'], expect.objectContaining({
      status: 'FAILED',
      provider: 'MERCHIZE',
      failedBy: actorId,
      failedAt: expect.any(Date),
      failureReason: 'Merchize rejected order',
      submittedResponse: { success: false, message: 'Invalid Merchize SKU' },
    }));
    expect(productionPublic.markSentToVendor).not.toHaveBeenCalled();
    expect(auditPublic.record).toHaveBeenCalledWith(expect.objectContaining({
      action: 'VENDOR_SUBMISSION_FAILED',
      changes: expect.objectContaining({ reasonCode: 'VENDOR_SUBMIT_REJECTED' }),
    }), {});
    expect(JSON.stringify(auditPublic.record.mock.calls[0][0])).not.toContain('Invalid Merchize SKU');
    expect(orderPublic.ensureOpenOrderCase).toHaveBeenCalledWith(expect.objectContaining({
      orderId, orderItemId, caseType: 'VENDOR_SUBMISSION', severity: 'HIGH',
      title: expect.stringContaining('MERCHIZE'),
    }), expect.objectContaining({ system: true }));
    expect(JSON.stringify(orderPublic.ensureOpenOrderCase.mock.calls)).not.toContain('Invalid Merchize SKU');
  });

  test('keeps the failed submission intact until CS resolves the case', async () => {
    repository.findById.mockResolvedValue({ ...submission, status: 'FAILED' });
    orderPublic.assertMarketplaceAllowsFulfillment.mockResolvedValue({ caseStatus: 'OPEN' });
    await expect(service.retry(submissionId, {}, { system: true })).rejects.toThrow(/case/i);
    expect(repository.transitionStatus).not.toHaveBeenCalled();
  });

  test('quarantines an ambiguous provider transport failure for review', async () => {
    submitRegistry.getAdapter.mockReturnValueOnce({
      provider: 'MERCHIZE',
      buildPayload: jest.fn(() => ({ order_id: '113-TEST-ORDER' })),
      validatePayload: jest.fn(),
      submitPayload: jest.fn().mockRejectedValueOnce(Object.assign(new Error('socket hang up'), {
        code: 'ECONNRESET',
      })),
    });

    await expect(service.submitToVendor(submissionId, { provider: 'MERCHIZE', dryRun: false }, {
      permissions: ['VENDOR_SUBMISSIONS:WRITE'],
      accountId: actorId,
    })).rejects.toMatchObject({
      message: 'socket hang up',
      code: 'ECONNRESET',
    });

    expect(repository.transitionStatus).toHaveBeenCalledWith(submissionId, ['SUBMITTING'], expect.objectContaining({
      status: 'NEEDS_REVIEW',
    }));
    expect(productionPublic.markSentToVendor).not.toHaveBeenCalled();
    expect(orderPublic.ensureOpenOrderCase).not.toHaveBeenCalled();
  });

  test('does not repost a submission that is already submitted', async () => {
    repository.findById.mockResolvedValueOnce({ ...submission, status: 'SUBMITTED' });

    await expect(service.submitToVendor(submissionId, { provider: 'MERCHIZE', dryRun: false }, {
      permissions: ['VENDOR_SUBMISSIONS:WRITE'],
      accountId: actorId,
    })).resolves.toMatchObject({ status: 'SUBMITTED' });

    expect(submitRegistry.getAdapter).not.toHaveBeenCalled();
    expect(productionPublic.markSentToVendor).toHaveBeenCalled();
    expect(repository.updateById).not.toHaveBeenCalled();
  });

  test('accepts an already-completed production handoff for the same submission', async () => {
    productionPublic.markSentToVendor.mockRejectedValueOnce(Object.assign(new Error('already sent'), {
      statusCode: 409,
      details: { status: 'SENT_TO_VENDOR', vendorSubmissionId: submissionId },
    }));

    await expect(service.submitToVendor(submissionId, { provider: 'MERCHIZE', dryRun: false }, {
      permissions: ['VENDOR_SUBMISSIONS:WRITE'],
      accountId: actorId,
    })).resolves.toMatchObject({ status: 'SUBMITTED' });
  });

  test('removes unsafe fields from the provider response before persisting it', async () => {
    submitRegistry.getAdapter.mockReturnValueOnce({
      provider: 'MERCHIZE',
      buildPayload: jest.fn(() => ({ order_id: '113-TEST-ORDER' })),
      validatePayload: jest.fn(),
      submitPayload: jest.fn().mockResolvedValueOnce({
        provider: 'MERCHIZE',
        externalId: 'MZ-ORDER-1',
        response: { success: true, token: 'do-not-store', localPath: 'C:\\private\\order.json' },
      }),
    });

    await service.submitToVendor(submissionId, { provider: 'MERCHIZE', dryRun: false }, {
      permissions: ['VENDOR_SUBMISSIONS:WRITE'],
      accountId: actorId,
    });

    const patch = repository.transitionStatus.mock.calls.find(([, , update]) => update.status === 'SUBMITTED')[2];
    expect(patch.submittedResponse).toEqual({ success: true });
  });
});


test('replays a submitted vendor bundle with conserved per-item costs', async () => {
  const primary = { _id: 'a', orderId: 'order', shopId: 'shop', orderItemId: 'item-a', status: 'SUBMITTED', provider: 'MANGOTEE', vendorExternalOrderId: 'remote', submittedResponse: { data: { total: 35.64, subtotal: 25.59, shipping_fee: 10.05 } }, payloadSnapshot: { bundledSubmissionIds: ['a', 'b', 'c'], orderItem: { quantity: 1, price: { currency: 'USD' } } } };
  const siblings = ['b', 'c'].map(id => ({ ...primary, _id: id, orderItemId: `item-${id}`, payloadSnapshot: { orderItem: { quantity: 1, price: { currency: 'USD' } } } }));
  repository.findById.mockImplementation(async id => [primary, ...siblings].find(row => row._id === id));
  repository.updateById.mockImplementation(async (id, patch) => ({ ...[primary, ...siblings].find(row => row._id === id), ...patch }));
  const beforeWrites = repository.updateById.mock.calls.length;
  repository.findById.mockResolvedValueOnce(null);
  await expect(service.previewVendorCosts(primary)).rejects.toThrow('Vendor cost bundle needs reconciliation');
  const preview = await service.previewVendorCosts(primary);
  expect(preview.map(row => row.vendorCost.totalAmount)).toEqual([1188, 1188, 1188]);
  expect(repository.updateById.mock.calls).toHaveLength(beforeWrites);
  await service.syncVendorCosts(primary);
  const costs = require('../../../src/modules/finance/public').updateActualVendorCost.mock.calls.slice(-3).map(call => call[1].totalAmount);
  expect(costs).toEqual([1188, 1188, 1188]);
  repository.listCostBundle.mockResolvedValue([primary, ...siblings]);
  await service.syncVendorCosts(siblings[0]);
  expect(require('../../../src/modules/finance/public').updateActualVendorCost.mock.calls.slice(-3).map(call => call[1].totalAmount)).toEqual([1188, 1188, 1188]);
});

describe('recordVendorOrderCode internal port', () => {
  test('rejects a changed identity and invalid code', async () => {
    repository.recordVendorOrderCode.mockResolvedValue(null);
    await expect(service.recordVendorOrderCode('660000000000000000120001','660000000000000000120005','receipt','RY-1'))
      .rejects.toMatchObject({statusCode:409});
    await expect(service.recordVendorOrderCode('660000000000000000120001','660000000000000000120005','receipt',''))
      .rejects.toMatchObject({statusCode:400});
  });
});

describe('buildCostCenterSnapshot', () => {
  test('maps vendorProduct and vendorCostCenter fields for fulfillment handoff', () => {
    expect(
      service.buildCostCenterSnapshot({
        vendorProduct: {
          id: '6afa5c4206fe3db47d616e5f',
          name: 'Custom Shape Acrylic Ornament Copy',
        },
        vendorCostCenter: {
          sku: 'PW-CSAONMT-3.93X3.93 INCHES-TWO SIDES',
          vendorSize: '3.93X3.93 INCHES/TWO SIDES',
          vendorColor: null,
          standardSize: '3.93X3.93 INCHES/TWO SIDES',
          standardColor: null,
        },
      })
    ).toEqual({
      vendorProductId: '6afa5c4206fe3db47d616e5f',
      vendorProductDisplayName: 'Custom Shape Acrylic Ornament Copy',
      vendorProductSKU: 'PW-CSAONMT-3.93X3.93 INCHES-TWO SIDES',
      sizeValue: '3.93X3.93 INCHES/TWO SIDES',
      colorValue: null,
    });
  });

  test('returns null when neither vendorProduct nor vendorCostCenter is present', () => {
    expect(service.buildCostCenterSnapshot({})).toBeNull();
    expect(service.buildCostCenterSnapshot(null)).toBeNull();
  });
});
