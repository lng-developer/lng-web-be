const Joi = require('joi');
const AppError = require('../../../../shared/errors/appError');
const errorCodes = require('../../../../shared/constants/errorCodes');
const { twinklprintTerminalCostStatus } = require('../../constants/vendorSubmission.constants');
const { publicFailureDetail } = require('../../dtos/vendorSubmission.dto');

const provider = 'TWINKLPRINT';
const invalid = message => new AppError(message, 400, true, errorCodes.VALIDATION_ERROR);
const slots = {
  FRONT: 'front_url', BACK: 'back_url', LEFT_SLEEVE: 'left_sleeve', RIGHT_SLEEVE: 'right_sleeve',
};
const media = Joi.string().uri({ scheme: ['https', 'http'] });
const required = Joi.string().trim().required();
const itemSchema = Joi.object({
  sku: required.max(50), quantity: Joi.number().integer().min(1).max(1000).required(), print_tech: required,
  note: Joi.string().max(500),
  front_url: media, mockup_front_url: media, print_size_front: Joi.string(),
  back_url: media, mockup_back_url: media, print_size_back: Joi.string(),
  left_sleeve: media, mockup_left_sleeve: media, right_sleeve: media, mockup_right_sleeve: media,
}).or(...Object.values(slots)).and('front_url', 'mockup_front_url', 'print_size_front')
  .and('back_url', 'mockup_back_url', 'print_size_back').and('left_sleeve', 'mockup_left_sleeve')
  .and('right_sleeve', 'mockup_right_sleeve');
const schema = Joi.object({
  OrderId: required.pattern(/^(?!\.{1,2}$)[A-Za-z0-9#_+.\-]{1,64}$/), shipping_method: required,
  FirstName: required.max(50), LastName: Joi.string().allow('').max(50),
  Phone: required.pattern(/^\(?\+?\d{1,4}\)?[\s.-]?(\(\d{1,5}\)|\d{1,5})?[\s.-]?\d{1,4}[\s.-]?\d{1,4}[\s.-]?\d{1,9}$/),
  AddressLine1: required.max(50), AddressLine2: Joi.string().allow('').max(50),
  City: required, StateOrRegion: required, CountryCode: required.length(2),
  Zip: Joi.when('CountryCode', { is: 'US', then: required.pattern(/^\d{5}(-\d{4})?$/), otherwise: required }),
  items: Joi.array().items(itemSchema).min(1).required(),
});

function buildItem(snapshot, metadata, taskImage) {
  const printTech = snapshot.vendorCostCenter?.metadata?.twinklprint?.printTech;
  if (!printTech) throw invalid('Sync the TwinklPrint catalog for this SKU before submitting');
  const item = snapshot.orderItemSnapshot || snapshot.orderItem || {};
  const listing = snapshot.listing || snapshot.listingSnapshot || {};
  const result = { sku: snapshot.vendorCostCenter?.sku, quantity: Number(snapshot.fulfillQty ?? item.quantity),
    print_tech: printTech };
  for (const file of snapshot.fileChecks || []) {
    const url = file.outputVendorUrl || file.outputUrl;
    if (!url) continue;
    const slot = slots[String(file.slotKey).toUpperCase()];
    if (!slot || result[slot]) throw invalid('TwinklPrint unsupported or duplicate artwork slot');
    result[slot] = url;
    result['mockup_' + slot] = file.mockupUrl || listing.previewVendorUrl || taskImage || item.productImageUrl || listing.thumbnailUrl;
    if (slot === 'front_url') result.print_size_front = metadata.printSize;
    if (slot === 'back_url') result.print_size_back = metadata.printSize;
  }
  return result;
}

function buildPayload(submission, { metadata = {}, taskImages } = {}) {
  const snapshot = submission.payloadSnapshot;
  const order = snapshot.orderSnapshot || snapshot.order || {};
  const address = order.shippingAddress || {};
  const [FirstName, ...rest] = String(address.name || address.fullName || address.recipientName || '').trim().split(/\s+/);
  const phone = String(address.phone || address.phoneNumber || address.phoneMasked || '').trim();
  const extension = phone.match(/\s*(?:ext(?:ension)?\.?|x)\s*(\d+)$/i);
  const items = snapshot.bundledItems?.length ? snapshot.bundledItems : [snapshot];
  return {
    OrderId: snapshot.vendorClientOrderId || snapshot.orderItem?.externalOrderId || snapshot.orderItemSnapshot?.externalOrderId
      || snapshot.externalOrderId || String(submission.orderId || ''),
    shipping_method: metadata.shippingMethod,
    FirstName, LastName: rest.join(' '), Phone: extension ? phone.slice(0, extension.index).trim() : phone,
    AddressLine1: address.addressLine1 || address.address1, AddressLine2: address.addressLine2 || address.address2 || '',
    City: address.city, StateOrRegion: address.stateOrProvinceCode || address.stateOrProvince || address.state,
    Zip: address.postalCode || address.zip, CountryCode: address.countryCode?.toUpperCase(),
    items: items.map(item => {
      const taskId = item.production?.taskId || (item === snapshot && submission.productionTaskId);
      const line = buildItem(item, metadata, taskImages?.get(String(taskId)));
      if (extension) line.note = 'Phone extension: ' + extension[1];
      return line;
    }),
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
    const message = publicFailureDetail(skipped?.msg)?.message.replace(/\s+/g, ' ');
    if (message && !created?.length && !/duplicate|exist|already|trùng|tồn tại/i.test(skipped.msg)) {
      throw new AppError('TwinklPrint rejected order ' + externalId + ': ' + message, 400, true,
        errorCodes.VALIDATION_ERROR, { response: { message } });
    }
    throw new AppError('Verify TwinklPrint order ' + externalId + ' before resending', 409, true, errorCodes.CONFLICT_ERROR);
  }
  const response = { order_id: externalId, cost: created[0].cost, placed: false };
  const autoPlace = credential.metadata?.autoPlace === true;
  try {
    const order = await vendor.getTwinklprintOrder(externalId, { credential });
    response.status = order.Status;
    if (order.Status === 'New' && !order.payment_id && !order.charge) {
      const amount = pendingPaymentAmount(order);
      if (autoPlace) {
        const receipt = await vendor.placeTwinklprintOrder(credential, externalId).catch(error => {
          if (!error.insufficientBalance || amount == null) throw error;
          response.awaitingPaymentAmount = amount;
          return null;
        });
        if (response.awaitingPaymentAmount) return { provider, externalId, response };
        if (receipt?.order_id !== externalId || receipt.status !== 'Confirmed') throw new Error();
        response.status = receipt.status;
        response.placed = true;
      } else if (amount != null) {
        response.awaitingPaymentAmount = amount;
      }
    } else if (autoPlace && order.Status !== 'Test') throw new Error();
  } catch {
    // A confirmed create can be recovered by readback when payment is manual.
    if (autoPlace) {
      throw new AppError('Verify TwinklPrint order and payment for ' + externalId, 409, true, errorCodes.CONFLICT_ERROR);
    }
  }
  return { provider, externalId, response };
}

function pendingPaymentAmount(order) {
  const price = String(order.total ?? '');
  const amount = /^\d+(?:\.\d{1,2})?$/.test(price) ? Math.round(Number(price) * 100) : null;
  return Number.isSafeInteger(amount) && amount > 0 ? amount : null;
}

async function fetchOrderDetail(externalId, options) {
  const order = await require('../../../vendor/public').getTwinklprintOrder(externalId, options);
  if (options.allowPendingCost && externalId === options.reference) {
    if (/^new$/i.test(order.Status)) return {
      order_id: externalId, status: 'New', items: order.items, pendingCost: true,
      awaitingPaymentAmount: !order.payment_id && !order.charge ? pendingPaymentAmount(order) : null,
    };
    if (twinklprintTerminalCostStatus.test(order.Status)) return {
      order_id: externalId, status: order.Status, pendingCost: true,
    };
  }
  if (externalId !== options.reference || !order.Status || /^new$/i.test(order.Status) || twinklprintTerminalCostStatus.test(order.Status)
    || (!order.payment_id && !/^(Confirmed|Producing|Shipped|Delivered)$/i.test(order.Status))) {
    throw new Error('TwinklPrint charge is not confirmed');
  }
  return { order_id: externalId, status: order.Status, total: order.total, subtotal: order.product_fee,
    shipping_fee: order.ship_fee, items: order.items };
}

module.exports = { provider, buildPayload, validatePayload, submitPayload, fetchOrderDetail };
