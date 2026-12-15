const { missingTrackingReasons, deadlineSignals } = require('../../../src/modules/shipment/services/trackingCasePolicy');

const start = new Date('2026-12-01T00:00:00Z');
const hour = 3600000;
const now = new Date(+start + 49 * hour);
const order = { _id: 'o', shopId: 'h', shipByDate: now, salesChannelCode: 'AMAZON' };
const item = { _id: 'i', orderId: 'o', marketplaceQuantity: 1 };
const sub = { _id: 'v', orderId: 'o', shopId: 'h', orderItemId: 'i', submittedAt: start, status: 'SUBMITTED' };
const shipment = { _id: 's', shopId: 'h', orderId: 'o', orderItemId: 'i', vendorSubmissionId: 'v', status: 'TRACKING_PENDING' };
test('48-hour and Ship By thresholds are independent and inclusive to the millisecond', () => {
  const input = { submittedAt: start, shipByDate: now, eligible: true, validTracking: false };
  const at = ms => missingTrackingReasons(input, new Date(+start + ms));
  expect(at(48 * hour - 1)).toEqual([]);
  expect(at(48 * hour)).toEqual(['TRACKING_DELAYED']);
  expect(at(49 * hour)).toEqual(['TRACKING_DELAYED', 'SHIP_BY_OVERDUE']);
  expect(missingTrackingReasons({ ...input, submittedAt: null }, now)).toEqual(['SHIP_BY_OVERDUE']);
  expect(missingTrackingReasons({ ...input, validTracking: true }, now)).toEqual([]);
});
const evaluate = (shipments, current = order, submissions = [sub]) =>
  deadlineSignals(current, [item], submissions, shipments, now);
const active = signals => signals.filter(s => s.state === 'ACTIVE').map(s => [s.reasonCode, s.scopeId]);
test('moves missing scopes to each verified package without resolving another shipment', () => {
  expect(active(evaluate([], order, []))).toEqual([['SHIP_BY_OVERDUE', 'i']]);
  expect(active(evaluate([]))).toEqual([['TRACKING_DELAYED', 'v'], ['SHIP_BY_OVERDUE', 'v']]);
  const other = { ...shipment, _id: 'other', trackingNumber: 'ABC123456' };
  const split = evaluate([shipment, other]);
  expect(active(split)).toEqual([['TRACKING_DELAYED', 's'], ['SHIP_BY_OVERDUE', 's'], ['TRACKING_INCOMPLETE', 'other']]);
  expect(split).toContainEqual(expect.objectContaining({ scopeId: 'v', reasonCode: 'TRACKING_DELAYED', state: 'CLEARED' }));
  expect(split).toContainEqual(expect.objectContaining({ scopeId: 'other', reasonCode: 'TRACKING_DELAYED', state: 'CLEARED' }));
  expect(evaluate([{ ...shipment, vendorSubmissionId: 'unmatched' }]).every(s => s.state === 'UNKNOWN')).toBe(true);
});
test('a cancelled package retires prior deadlines without inventing another shipment for the same submission', () => {
  const cancelled = { ...shipment, status: 'CANCELLED' };
  for (const status of ['SUBMITTED', 'CANCELLED']) {
    const signals = deadlineSignals({ ...order, status: 'SHIPPED' }, [{ ...item, status: 'SHIPPED' }],
      [{ ...sub, status }], [cancelled], now);
    expect(active(signals)).toEqual([]);
    expect(signals).toContainEqual(expect.objectContaining({ scopeId: 's', reasonCode: 'TRACKING_DELAYED', state: 'OBSOLETE' }));
    expect(signals).toContainEqual(expect.objectContaining({ scopeId: 'v', reasonCode: 'SHIP_BY_OVERDUE', state: 'OBSOLETE' }));
    expect(signals).toContainEqual(expect.objectContaining({ scopeId: 'i', reasonCode: 'SHIP_BY_OVERDUE', state: 'OBSOLETE' }));
  }
  expect(active(evaluate([cancelled], order, [{ ...sub, status: 'CANCELLED' }, { ...sub, _id: 'new' }]))).toEqual([
    ['TRACKING_DELAYED', 'new'], ['SHIP_BY_OVERDUE', 'new'],
  ]);
  expect(active(evaluate([cancelled, { ...shipment, _id: 'split' }]))).toEqual([
    ['TRACKING_DELAYED', 'split'], ['SHIP_BY_OVERDUE', 'split'],
  ]);
});
test('invalid numbers open only incomplete and never clear lateness, valid fallback clears all', () => {
  const bad = evaluate([{ ...shipment, trackingNumber: 'bad' }]);
  expect(active(bad)).toEqual([['TRACKING_INCOMPLETE', 's']]);
  expect(bad.some(s => s.state === 'CLEARED')).toBe(false);
  const complete = evaluate([{ ...shipment, externalOrderId: 'x', trackingNumber: '9214490123456700000018', reportedShippedAt: start }]);
  expect(active(complete)).toEqual([]);
  expect(complete).toContainEqual(expect.objectContaining({ scopeId: 's', reasonCode: 'TRACKING_INCOMPLETE', state: 'CLEARED' }));
});
test('only a future Ship By date clears overdue while waiting, terminal obligations do not open', () => {
  const delayed = evaluate([shipment], { ...order, shipByDate: new Date(+now + 1) });
  expect(active(delayed)).toEqual([['TRACKING_DELAYED', 's']]);
  expect(delayed).toContainEqual(expect.objectContaining({ scopeId: 's', reasonCode: 'SHIP_BY_OVERDUE', state: 'CLEARED' }));
  for (const status of ['CANCELLED', 'REFUNDED']) expect(active(evaluate([shipment], { ...order, status }))).toEqual([]);
  expect(active(evaluate([{ ...shipment, status: 'DELIVERED' }]))).toEqual([]);
});
