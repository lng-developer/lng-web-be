const { toFulfillmentSubmissionDto, toVendorSubmissionDto } = require('../../../src/modules/vendorSubmission/dtos/vendorSubmission.dto');

describe('vendorSubmission.dto', () => {
  test('exposes display fields from safe payload snapshot', () => {
    const dto = toVendorSubmissionDto({
      _id: '660000000000000000120001',
      productionTaskId: '660000000000000000120002',
      orderId: '660000000000000000120003',
      orderItemId: '660000000000000000120004',
      shopId: '660000000000000000120005',
      status: 'READY',
      vendorExternalOrderId: 'MZ-ORDER-1',
      payloadSnapshot: {
        orderItem: {
          externalOrderId: '112-1234567-1234567',
          sku: 'J2520-TS1',
          title: 'Personalized Shirt',
        },
        listing: {
          title: 'Listing Title',
          sku: 'LISTING-SKU',
        },
        vendorProduct: {
          name: 'Vendor Product',
          vendor: { name: 'Merchize' },
        },
        vendorCostCenter: {
          code: 'CC-TS-M-BLACK',
        },
      },
    });

    expect(dto).toMatchObject({
      externalOrderId: '112-1234567-1234567',
      listingTitle: 'Listing Title',
      sku: 'J2520-TS1',
      vendorName: 'Merchize',
      vendorProductName: 'Vendor Product',
      costCenterCode: 'CC-TS-M-BLACK',
    });
  });
});

test('separates Merchize code, retry reference and technical receipt', () => {
  expect(toVendorSubmissionDto({provider:'MERCHIZE',vendorExternalOrderId:'receipt',vendorOrderCode:'RY-1',payloadSnapshot:{merchizeExternalOrderId:'AMZ-R2'}})).toMatchObject({
    vendorOrderCode:'RY-1',vendorOrderReference:'AMZ-R2',vendorExternalOrderId:'receipt',
  });
});

test('shows MangoTee validation fields without exposing submitted values', () => {
  const result = toFulfillmentSubmissionDto({
    status: 'FAILED',
    provider: 'MANGOTEE',
    failureReason: 'MangoTee rejected order',
    submittedResponse: {
      code: 'VALIDATION_ERROR',
      message: 'Request validation failed',
      data: { errors: [{
        field: 'production_line_id',
        message: 'Extra inputs are not permitted',
        type: 'extra_forbidden',
        input: 'private-input-value',
      }] },
    },
  });

  expect(result.failureDetails).toEqual([{
    sku: null, field: 'production_line_id', message: 'Extra inputs are not permitted',
  }]);
  expect(result).not.toHaveProperty('submittedResponse');
  expect(JSON.stringify(result)).not.toContain('private-input-value');
});

test.each(['PRINTWAY', 'TWINKLPRINT'])('shows %s rejection messages without exposing links or email addresses', provider => {
  const result = toFulfillmentSubmissionDto({
    status: 'FAILED',
    provider,
    failureReason: provider + ' rejected order',
    submittedResponse: {
      success: false,
      message: 'Sku or variant not found or not activated. Sku/Variant: PW-3DEHP-LARGE-PURPLE',
      apiKey: 'private-key',
    },
  });
  expect(result.failureDetails).toEqual([{
    sku: null, message: 'Sku or variant not found or not activated. Sku/Variant: PW-3DEHP-LARGE-PURPLE',
  }]);
  expect(result).not.toHaveProperty('submittedResponse');

  const redacted = toFulfillmentSubmissionDto({
    status: 'NEEDS_REVIEW',
    provider,
    submittedResponse: { message: 'Cannot send to customer@example.com from https://vendor.example/design?token=private' },
  });
  expect(redacted.failureDetails).toEqual([{ sku: null, message: 'Cannot send to [email] from [URL]' }]);
});

test('keeps the generic reason when no displayable vendor detail is present', () => {
  const result = toFulfillmentSubmissionDto({
    status: 'FAILED',
    provider: 'MANGOTEE',
    failureReason: 'MangoTee rejected order',
    submittedResponse: { data: { errors: [{ input: 'private-input-value' }] } },
  });
  expect(result.failureReason).toBe('MangoTee rejected order');
  expect(result).not.toHaveProperty('failureDetails');
});
