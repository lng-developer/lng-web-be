const { buildFilter } = require('../../src/modules/order/repositories/orderCase.repository');
const { toOrderCaseDto } = require('../../src/modules/order/dtos/orderCase.dto');
const {
  listOrderCasesQuerySchema,
  createOrderCaseSchema,
} = require('../../src/modules/order/validators/order.validator');
const { allowedActions, overdue } = require('../../src/modules/order/services/caseRead.service');
const shopId = '660000000000000000000001';
test('composes filters including false and escaped search, validates trusted fields', () => {
  const { error, value } = listOrderCasesQuerySchema.validate({
    reasonCode: 'TRACKING_DELAYED',
    source: 'SYSTEM',
    blocking: 'false',
    shipByOverdue: 'false',
    vendorId: shopId,
    minAgeHours: '48',
    q: 'a.b',
  });
  expect(error).toBeUndefined();
  expect(value.shipByOverdue).toBe(false);
  expect(buildFilter(value)).toMatchObject({
    source: 'SYSTEM',
    reasonCode: 'TRACKING_DELAYED',
    blocking: false,
    vendorId: shopId,
    $and: expect.any(Array),
  });
  expect(buildFilter(value).$or[0].title.$regex).toEqual('a\\.b');
  expect(
    createOrderCaseSchema.validate({ orderId: shopId, title: 'case', source: 'SYSTEM' }).error,
  ).toBeTruthy();
  expect(
    createOrderCaseSchema.validate({ orderId: shopId, title: 'case', blocking: false }).error,
  ).toBeUndefined();
});
test('legacy DTO preserves blocking and avoids exposing internal evidence', () => {
  const row = toOrderCaseDto({ _id: shopId, status: 'OPEN', eventId: 'secret' });
  expect(row).toMatchObject({ source: 'LEGACY', blocking: true, reasonCode: null });
  expect(row.eventId).toBeUndefined();
});
test('case actions are gated by scope, permission, blocking and reason', () => {
  const row = {
    shopId,
    source: 'SYSTEM',
    reasonCode: 'VENDOR_SUBMIT_FAILED',
    status: 'OPEN',
    orderItemId: shopId,
    vendorSubmissionId: shopId,
  };
  expect(allowedActions(row, {}, {})).toEqual([]);
  const auth = { permissions: ['VENDOR_SUBMISSIONS:WRITE', 'ORDERS:WRITE', 'ORDERS:CASE_MANAGE'] };
  const failed = { status: 'FAILED', canRetry: true };
  const actions = allowedActions(row, { status: 'PROCESSING' }, auth, failed);
  expect(actions).toContain('RETRY_VENDOR');
  expect(actions).not.toContain('EDIT');
  expect(allowedActions({ ...row, reasonCode: 'VENDOR_NEEDS_REVIEW' }, {}, auth, failed)).not.toContain(
    'RETRY_VENDOR',
  );
  expect(allowedActions(row, { status: 'CANCELLED' }, auth, failed)).not.toContain('RETRY_VENDOR');
});
test('overdue counts outstanding items even if another has shipped', () => {
  const order = { shipByDate: new Date(1), status: 'PROCESSING' };
  const rows = [
    { _id: 'i', status: 'SHIPPED' },
    { _id: 'j', status: 'PROCESSING' },
  ];
  expect(overdue(order, rows, [], () => true)).toBe(true);
  expect(overdue(order, rows, [{ orderItemId: 'j', trackingNumber: 'valid' }], () => true)).toBe(false);
  expect(overdue({ ...order, status: 'CANCELLED' }, rows, [], () => false)).toBe(false);
});

test('comment requires write, open blockers precede ready, and warning cases do not prevent submission', () => {
  const { deriveOrderItemWorkflow } = require('../../src/modules/order/services/orderWorkflow.service');
  expect(allowedActions({ status: 'RESOLVED' }, {}, { permissions: ['ORDERS:WRITE'] })).toEqual(['COMMENT']);
  const item = { _id: 'a', status: 'READY_TO_SEND_VENDOR' };
  const order = { hasBlockingCase: true, hasOrderLevelBlock: false, blockingOrderItemIds: ['a'] };
  expect(deriveOrderItemWorkflow({ item, order }).stage).toBe('OPEN_CASE');
  expect(deriveOrderItemWorkflow({ item: { ...item, _id: 'b' }, order }).stage).toBe(item.status);
  expect(deriveOrderItemWorkflow({ item, order: null }).stage).toBe(item.status);
  expect(deriveOrderItemWorkflow({ item, order: { caseStatus: 'OPEN', hasBlockingCase: false } }).stage).toBe(
    item.status,
  );
});
