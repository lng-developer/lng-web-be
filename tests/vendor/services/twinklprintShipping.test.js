const { shippingRates } = require('../../../src/modules/vendor/services/twinklprint.adapter');

const product = {
  shipping: [
    { id: 's', name: 'Standard', base_price: 8.5, addition_price: 3.5 },
    { id: 'p', name: 'Priority', base_price: 13.5, addition_price: 4.5 },
    { id: 't', name: 'Tiktok Label', base_price: 0.6, addition_price: null },
  ],
};

test('maps TwinklPrint base and extra shipping per method when no account discounts apply', () => {
  expect(shippingRates(product, { shippings: [] })).toEqual({
    domesticShipping: { economyAmount: 850, additionalAmount: 350 },
    priorityShipping: { economyAmount: 1350, additionalAmount: 450 },
  });
});

test('matches discounted shipping by id, including zero additional shipping', () => {
  expect(shippingRates(product, { shippingInfos: [
    { id: 'another', final_base_price: 1 }, { id: 's', final_base_price: '5.50', final_addition_price: 0 },
  ] })).toMatchObject({ domesticShipping: { economyAmount: 550, additionalAmount: 0 } });
});

test('rejects missing pricing, ambiguous rates and invalid money instead of silently charging zero', () => {
  expect(() => shippingRates(product, {})).toThrow();
  expect(() => shippingRates({ shipping: [...product.shipping, product.shipping[0]] }, { shippings: [] })).toThrow();
  for (const amount of [null, '', -1, 1.111, false]) {
    expect(() => shippingRates({ shipping: [{ ...product.shipping[0], addition_price: amount }] }, { shippings: [] })).toThrow();
  }
});
