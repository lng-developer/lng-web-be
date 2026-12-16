const { buildOrderCreatePayload, buildOrderUpdatePayload, shippingAddressChanged } = require('../../src/modules/order/services/orderImport.payloads');
const { computeAddressKey } = require('../../src/modules/order/repositories/addressValidationCache.repository');

const raw = { addressLine1: '100 Main Street', city: 'Dallas', postalCode: '75001', countryCode: 'US' };
const normalized = { ...raw, addressLine1: '100 Main St', postalCode: '75001-1234' };

test.each(['VALID', 'OVERRIDDEN'])('reimport keeps %s evidence and normalized address when unchanged', (status) => {
  const validation = { status, inputKey: computeAddressKey(raw) };
  const order = { shippingAddress: normalized, addressValidationStatus: status, externalData: { addressValidation: validation } };
  const dto = { source: 'MANUAL_EXCEL', shippingAddress: { ...raw, name: 'New recipient' }, externalData: { source: 'new' } };
  const { set } = buildOrderUpdatePayload(dto, new Date(), order);
  if (status === 'OVERRIDDEN') expect(set).not.toHaveProperty('shippingAddress');
  else expect(set.shippingAddress).toMatchObject({ ...normalized, name: 'New recipient' });
  expect(set.externalData).toEqual({ source: 'new', addressValidation: validation });
  expect(set).not.toHaveProperty('addressValidationStatus');
});

test.each(['AMAZON_EXTENSION_REPORT', 'MANUAL_EXCEL'])('%s cannot reset a manual override without an input key', (source) => {
  const validation = { status: 'OVERRIDDEN', provider: 'manual', reason: 'Confirmed' };
  const order = {
    shippingAddress: { ...raw, addressLine2: 'Apt 7' }, addressValidationStatus: 'OVERRIDDEN',
    externalData: { addressValidation: validation },
  };
  const dto = { source, externalStatus: 'SHIPPED', shippingAddress: raw, externalData: { ref: 'new' } };
  const { set } = buildOrderUpdatePayload(dto, new Date(), order);
  expect(set).not.toHaveProperty('shippingAddress');
  expect(set).not.toHaveProperty('addressValidationStatus');
  expect(set).toMatchObject({ externalStatus: 'SHIPPED', externalData: { ref: 'new', addressValidation: validation } });
  expect(shippingAddressChanged(dto, { ...order, ...set })).toBe(false);
});

test('a sparse reimport cannot clear override evidence with empty source data', () => {
  const order = {
    addressValidationStatus: 'OVERRIDDEN', shippingAddress: normalized,
    externalData: { addressValidation: { provider: 'manual', status: 'OVERRIDDEN' } },
  };
  const { set } = buildOrderUpdatePayload({ source: 'MANUAL_EXCEL', externalData: null, shippingAddress: null }, new Date(), order);
  expect(set).not.toHaveProperty('externalData');
  expect(set).not.toHaveProperty('shippingAddress');
  expect(set).not.toHaveProperty('lastImportedAddressKey');
});

test('source fingerprint follows imports independently of manual edits and validation', () => {
  const dto = { source: 'AMAZON_EXTENSION_REPORT', shippingAddress: raw };
  const order = {
    ...buildOrderCreatePayload(dto, {}, new Date()),
    shippingAddress: { ...raw, addressLine2: 'Apt 7' }, addressValidationStatus: 'OVERRIDDEN',
  };
  expect(shippingAddressChanged(dto, order)).toBe(false);
  const next = { ...dto, shippingAddress: { ...raw, addressLine2: 'Apt 2' } };
  expect(shippingAddressChanged(next, order)).toBe(true);
  const { set } = buildOrderUpdatePayload(next, new Date(), order);
  expect(shippingAddressChanged(next, { ...order, ...set })).toBe(false);
  expect(shippingAddressChanged(dto, { ...order, ...set })).toBe(true);
});

test.each(['VALID', 'WARNING', 'INVALID', 'NOT_CHECKED'])('changed apartment resets %s on reimport', (status) => {
  const order = { shippingAddress: raw, addressValidationStatus: status, externalData: { addressValidation: { status } } };
  const dto = { source: 'MANUAL_EXCEL', shippingAddress: { ...raw, addressLine2: 'Apt 2' } };
  const { set } = buildOrderUpdatePayload(dto, new Date(), order);
  expect(set.addressValidationStatus).toBe('NOT_CHECKED');
  expect(set.shippingAddress).toEqual(dto.shippingAddress);
  expect(set.externalData?.addressValidation).toBeFalsy();
});

test('persists explicit imported payment state without changing internal order lifecycle', () => {
  const dto = { source: 'MANUAL_EXCEL', paymentStatus: 'PAID', externalStatus: 'Completed' };
  expect(buildOrderCreatePayload(dto, {}, new Date())).toMatchObject({ paymentStatus: 'PAID', externalStatus: 'Completed', status: 'IMPORTED' });
  expect(buildOrderUpdatePayload(dto, new Date()).set).toMatchObject({ paymentStatus: 'PAID' });
  expect(buildOrderUpdatePayload({ source: 'MANUAL_EXCEL' }, new Date()).set).not.toHaveProperty('paymentStatus');
});
