const production = require('../../../src/modules/production/public');
const { submissionReason, getVendorCaseSignals } = require('../../../src/modules/vendorSubmission/services/submissionCaseSignals');

const order = { _id: 'o', shopId: 's' };
const failedAt = new Date('2026-12-15T03:00:00Z');
const row = { _id: 'v', shopId: 's', orderId: 'o', orderItemId: 'i', status: 'FAILED', failedAt,
  payloadSnapshot: { vendorProduct: { vendor: { id: 'a' } } } };

test.each([
  [{ status: 'FAILED', outOfStock: true }, 'VENDOR_OUT_OF_STOCK'],
  [{ status: 'FAILED' }, 'VENDOR_SUBMIT_FAILED'],
  [{ status: 'NEEDS_REVIEW' }, 'VENDOR_NEEDS_REVIEW'],
  [{ status: 'READY', selectionChanged: true }, 'VENDOR_SELECTION_CHANGED'],
  [{ status: 'READY' }, null],
])('classifies %j', (input, expected) => expect(submissionReason(input)).toBe(expected));

test('keeps two rejected items distinct, with no unsafe vendor response in the signal', () => {
  const rows = [row, { ...row, _id: 'w', orderItemId: 'j',
    submittedResponse: { errors: [{ error: 'Out of stock', secret: 'secret' }] } }];
  const signals = getVendorCaseSignals(order, rows);
  expect(signals.filter(s => s.state === 'ACTIVE')).toMatchObject([
    { scopeType: 'SUBMISSION', scopeId: 'v', vendorId: 'a', reasonCode: 'VENDOR_SUBMIT_FAILED', evidenceAt: failedAt },
    { scopeId: 'w', orderItemId: 'j', reasonCode: 'VENDOR_OUT_OF_STOCK' },
  ]);
  expect(JSON.stringify(signals)).not.toContain('secret');
});

test('only confirmed success clears a submission, never another attempt, order or shop', () => {
  const submitted = { ...row, _id: 'new', status: 'SUBMITTED', submittedAt: new Date(+failedAt + 1) };
  const signals = getVendorCaseSignals(order, [submitted, { ...row, status: 'READY' },
    { ...submitted, shopId: 'other' }, { ...submitted, orderId: 'other' }]);
  expect(signals).toHaveLength(4);
  expect(signals.every(s => s.vendorSubmissionId === 'new' && s.state === 'CLEARED')).toBe(true);
  expect(getVendorCaseSignals({ ...order, status: 'CANCELLED' }, [row])).toEqual([]);
  expect(getVendorCaseSignals(order, [row], { items: [{ _id: 'i', status: 'CANCELLED' }] })).toEqual([]);
  expect(getVendorCaseSignals(order, [{ ...row, status: 'SUBMITTED' }])).toEqual([]);
});

test('retry preflight still requires production QC and excludes all unrelated blockers', () => {
  const output = { required: false, sourceType: 'CUSTOMER_IMAGE', outputAssetId: 'asset', qcStatus: 'PASSED' };
  const task = { status: 'BLOCKED', blockers: ['OPEN_CASE'], fileChecks: [output] };
  expect(production.isReadyExceptCase(task)).toBe(true);
  expect(production.isReadyExceptCase({ ...task, blockers: ['OPEN_CASE', 'PSD_MISSING'] })).toBe(false);
  expect(production.isReadyExceptCase({ ...task, fileChecks: [{ ...output, qcStatus: 'PENDING' }] })).toBe(false);
  expect(production.isReadyExceptCase({ ...task, status: 'CANCELLED' })).toBe(false);
});

test('only a linked and confirmed remap clears original stock and selection cases', () => {
  const prior = { ...row, status: 'CANCELLED', productionTaskId: 't', vendorProductId: 'old',
    vendorCostCenterId: 'center', rematchRequested: true };
  const next = { ...prior, _id: 'next', replacesSubmissionId: 'v', status: 'SUBMITTED',
    vendorProductId: 'new', submittedAt: new Date(+failedAt + 50) };
  const oldSignals = candidate => getVendorCaseSignals(order, [prior, candidate]).filter(s => s.scopeId === 'v');
  expect(oldSignals(next)).toEqual([
    expect.objectContaining({ state: 'CLEARED', successorSubmissionId: 'next', reasonCode: 'VENDOR_OUT_OF_STOCK' }),
    expect.objectContaining({ state: 'CLEARED', successorSubmissionId: 'next', reasonCode: 'VENDOR_SELECTION_CHANGED' }),
  ]);
  for (const patch of [{ status: 'READY' }, { orderItemId: 'x' }, { productionTaskId: 'x' },
    { replacesSubmissionId: null }, { vendorProductId: 'old' }]) expect(oldSignals({ ...next, ...patch })).toEqual([]);
});
