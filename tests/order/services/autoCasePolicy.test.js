const {
  summarizeCases,
  blocksItem,
  rules,
  decide,
  canRepair,
} = require('../../../src/modules/order/services/autoCasePolicy');
const Model = require('../../../src/modules/order/models/orderCase.model');
const warning = { status: 'OPEN', blocking: false, source: 'SYSTEM' };
test('unique key applies only to open system cases', () => {
  const index = Model.schema.indexes().find(([keys]) => keys.deduplicationKey);
  expect(index[1]).toMatchObject({
    unique: true,
    partialFilterExpression: { source: 'SYSTEM', status: 'OPEN', deduplicationKey: { $type: 'string' } },
  });
  expect(Object.keys(rules)).toHaveLength(16);
});
test('open warning is visible but cannot block, including after the blocker closes', () => {
  const item = { ...warning, blocking: true, orderItemId: 'a' };
  const view = summarizeCases([warning, item]);
  expect(view).toMatchObject({
    caseStatus: 'OPEN',
    openCaseCount: 2,
    blockingCaseCount: 1,
    hasBlockingCase: true,
    blockingOrderItemIds: ['a'],
    hasOrderLevelBlock: false,
  });
  expect(blocksItem(view, 'a')).toBe(true);
  expect(blocksItem(view, 'b')).toBe(false);
  expect(blocksItem(summarizeCases([warning, { ...item, status: 'RESOLVED' }]), 'a')).toBe(false);
  expect(blocksItem({ caseStatus: 'OPEN' }, 'a')).toBe(true);
  expect(blocksItem(summarizeCases([{ status: 'OPEN' }]), 'b')).toBe(true);
});
test('retry can only clear the same definite submit failure', () => {
  const row = { source: 'SYSTEM', reasonCode: 'VENDOR_SUBMIT_FAILED', vendorSubmissionId: 'v' };
  const ctx = { action: 'RETRY_VENDOR', vendorSubmissionId: 'v' };
  expect(canRepair(row, ctx)).toBe(true);
  for (const override of [
    { vendorSubmissionId: 'w' },
    { source: 'MANUAL' },
    { reasonCode: 'VENDOR_NEEDS_REVIEW' },
    { reasonCode: 'ADDRESS_INVALID' },
  ])
    expect(canRepair({ ...row, ...override }, ctx)).toBe(false);
});
test('manual closure suppresses an ongoing incident, stale and repeated signals do nothing', () => {
  const last = { source: 'SYSTEM', status: 'RESOLVED', resolvedSource: 'MANUAL', evidenceAt: new Date(10) };
  const signal = { state: 'ACTIVE', evidenceAt: new Date(20), reasonCode: 'ADDRESS_INVALID' };
  expect(decide(last, signal)).toBe('UNCHANGED');
  expect(decide({ ...last, recoveredAt: new Date(12) }, signal)).toBe('OPENED');
  expect(decide({ ...last, resolvedSource: 'SYSTEM' }, { ...signal, evidenceAt: new Date(8) })).toBe(
    'UNCHANGED',
  );
  expect(decide({ ...last, status: 'OPEN' }, { ...signal, state: 'CLEARED', reasonCode: 'REFUND' })).toBe(
    'UNCHANGED',
  );
});

test('verified successor may repair the remapped selection only', () => {
  const row = { source: 'SYSTEM', reasonCode: 'VENDOR_SELECTION_CHANGED', vendorSubmissionId: 'v' };
  const repair = { action: 'REMAP', vendorSubmissionId: 'new', replacesSubmissionId: 'v' };
  expect(canRepair(row, repair)).toBe(true);
  expect(
    canRepair({ ...row, reasonCode: 'VENDOR_OUT_OF_STOCK' }, { ...repair, action: 'RETRY_VENDOR' }),
  ).toBe(true);
  for (const override of [
    { vendorSubmissionId: 'new' },
    { source: 'MANUAL' },
    { reasonCode: 'VENDOR_SUBMIT_FAILED' },
    { reasonCode: 'VENDOR_NEEDS_REVIEW' },
  ])
    expect(canRepair({ ...row, ...override }, repair)).toBe(false);
});
