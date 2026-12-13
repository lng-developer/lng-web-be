const Joi = require('joi');
const AppError = require('../../../../shared/errors/appError');
const errorCodes = require('../../../../shared/constants/errorCodes');

const provider = 'TWINKLPRINT';
const invalid = message => new AppError(message, 400, true, errorCodes.VALIDATION_ERROR);
const slots = {
  FRONT: 'front_url', BACK: 'back_url', LEFT_SLEEVE: 'left_sleeve', RIGHT_SLEEVE: 'right_sleeve',
};
const media = Joi.string().uri({ scheme: ['https', 'http'] });
const required = Joi.string().trim().required();
const itemSchema = Joi.object({
  sku: required.max(50), quantity: Joi.number().integer().min(1).max(1000).required(), print_tech: required,
  front_url: media, mockup_front_url: media, print_size_front: Joi.string(),
  back_url: media, mockup_back_url: media, print_size_back: Joi.string(),
  left_sleeve: media, mockup_left_sleeve: media, right_sleeve: media, mockup_right_sleeve: media,
}).or(...Object.values(slots)).and('front_url', 'mockup_front_url', 'print_size_front')
  .and('back_url', 'mockup_back_url', 'print_size_back').and('left_sleeve', 'mockup_left_sleeve')
  .and('right_sleeve', 'mockup_right_sleeve');
const schema = Joi.object({
  OrderId: required.pattern(/^(?!\.{1,2}$)[A-Za-z0-9#_+.\-]{1,64}$/), shipping_method: required,
  FirstName: required.max(50), LastName: Joi.string().allow('').max(50), Phone: required.pattern(/^(?=.*\d)[^*]+$/),
  AddressLine1: required.max(50), AddressLine2: Joi.string().allow('').max(50),
  City: required, StateOrRegion: required, CountryCode: required.length(2),
  Zip: Joi.when('CountryCode', { is: 'US', then: required.pattern(/^\d{5}(-\d{4})?$/), otherwise: required }),
  items: Joi.array().items(itemSchema).min(1).required(),
});

function buildItem(snapshot, metadata) {
  const item = snapshot.orderItemSnapshot || snapshot.orderItem || {};
  const listing = snapshot.listing || snapshot.listingSnapshot || {};
  const result = { sku: snapshot.vendorCostCenter?.sku, quantity: Number(snapshot.fulfillQty ?? item.quantity),
    print_tech: metadata.printTech };
  for (const file of snapshot.fileChecks || []) {
    const url = file.outputVendorUrl || file.outputUrl;
    if (!url) continue;
    const slot = slots[String(file.slotKey).toUpperCase()];
    if (!slot || result[slot]) throw invalid('TwinklPrint unsupported or duplicate artwork slot');
    result[slot] = url;
    result['mockup_' + slot] = file.mockupUrl || listing.previewVendorUrl || item.productImageUrl || listing.thumbnailUrl;
    if (slot === 'front_url') result.print_size_front = metadata.printSize;
    if (slot === 'back_url') result.print_size_back = metadata.printSize;
  }
  return result;
}

function buildPayload(submission, { metadata = {} } = {}) {
  const snapshot = submission.payloadSnapshot;
  const order = snapshot.orderSnapshot || snapshot.order || {};
  const address = order.shippingAddress || {};
  const [FirstName, ...rest] = String(address.name || address.fullName || address.recipientName || '').trim().split(/\s+/);
  const items = snapshot.bundledItems?.length ? snapshot.bundledItems : [snapshot];
  return {
    OrderId: snapshot.vendorClientOrderId || snapshot.orderItem?.externalOrderId || snapshot.orderItemSnapshot?.externalOrderId
      || snapshot.externalOrderId || String(submission.orderId || ''),
    shipping_method: metadata.shippingMethod,
    FirstName, LastName: rest.join(' '), Phone: address.phone || address.phoneNumber || address.phoneMasked,
    AddressLine1: address.addressLine1 || address.address1, AddressLine2: address.addressLine2 || address.address2 || '',
    City: address.city, StateOrRegion: address.stateOrProvinceCode || address.stateOrProvince || address.state,
    Zip: address.postalCode || address.zip, CountryCode: address.countryCode?.toUpperCase(),
    items: items.map(item => buildItem(item, metadata)),
  };
}

function validatePayload(payload) {
  const { error } = schema.validate(payload, { convert: false });
  if (error) {
    const issue = error.details[0];
    const fields = issue.context.missing || issue.context.peers;
    throw invalid('Invalid TwinklPrint field: ' + [issue.path.join('.'), ...(fields || [])].join(' '));
  }
}

async function submitPayload(payload, { credential }) {
  validatePayload(payload);
  const externalId = payload.OrderId;
  const vendor = require('../../../vendor/public');
  let data;
  try {
    data = await vendor.createTwinklprintOrder(credential, payload);
  } catch (error) {
    if ([401, 403, 429].includes(error.vendorHttpStatus)) throw invalid(error.message);
    throw error;
  }
  const created = data?.success_orders;
  if (created?.length !== 1 || created[0].order_id !== externalId || data.skip_orders?.length) {
    const skipped = data?.skip_orders?.find(row => row.order_id === externalId);
    if (skipped?.msg && !created?.length && !/duplicate|exist|already|trùng|tồn tại/i.test(skipped.msg)) {
      throw invalid('TwinklPrint rejected order ' + externalId);
    }
    throw new AppError('Verify TwinklPrint order ' + externalId + ' before resending', 409, true, errorCodes.CONFLICT_ERROR);
  }
  const response = { order_id: externalId, cost: created[0].cost, placed: false };
  if (credential.metadata?.autoPlace === true) {
    try {
      const order = await vendor.getTwinklprintOrder(externalId, { credential });
      response.status = order.Status;
      if (order.Status === 'New') {
        const receipt = await vendor.placeTwinklprintOrder(credential, externalId);
        if (receipt?.order_id !== externalId || receipt.status !== 'Confirmed') throw new Error();
        response.status = receipt.status;
        response.placed = true;
      } else if (order.Status !== 'Test') throw new Error();
    } catch {
      // Creation succeeded. Never turn an uncertain charge into a fresh create.
      throw new AppError('Verify TwinklPrint order and payment for ' + externalId, 409, true, errorCodes.CONFLICT_ERROR);
    }
  }
  return { provider, externalId, response };
}

async function fetchOrderDetail(externalId, options) {
  const order = await require('../../../vendor/public').getTwinklprintOrder(externalId, options);
  if (externalId !== options.reference || !order.Status || /^(New|Test|Cancelled|Canceled|Refunded)$/i.test(order.Status)
    || (!order.payment_id && !/^(Confirmed|Producing|Shipped|Delivered)$/i.test(order.Status))) {
    throw new Error('TwinklPrint charge is not confirmed');
  }
  return { order_id: externalId, status: order.Status, total: order.total, subtotal: order.product_fee,
    shipping_fee: order.ship_fee, items: order.items };
}

module.exports = { provider, buildPayload, validatePayload, submitPayload, fetchOrderDetail };
