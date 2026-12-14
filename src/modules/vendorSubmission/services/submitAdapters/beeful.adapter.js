const Joi = require('joi');
const AppError = require('../../../../shared/errors/appError');
const errorCodes = require('../../../../shared/constants/errorCodes');

const provider = 'BEEFUL';
const invalid = message => new AppError(message, 400, true, errorCodes.VALIDATION_ERROR);
const slots = new Map([
  ['front', 'front'], ['back', 'back'],
  ['left_sleeve', 'sleeve_left'], ['right_sleeve', 'sleeve_right'],
  ['left_chest', 'chest_left'], ['right_chest', 'chest_right'],
]);
const areas = [...slots.values()];
const required = Joi.string().trim().required();
const media = Joi.string().uri({ scheme: ['https', 'http'] });
const schema = Joi.object({
  ref_id: required.pattern(/^(?!\.{1,2}$)[A-Za-z0-9_#+.-]{1,200}$/),
  order_status: required.valid('new'),
  shipping_method: required.valid('standard', 'priority'),
  shipping_label: media,
  address: Joi.object({
    name: required, street1: required, street2: Joi.string(), city: required, country: required.length(2),
    state: Joi.when('country', { is: 'US', then: required.pattern(/^[A-Z]{2}$/), otherwise: Joi.string() }),
    zip: required, phone: Joi.string(), email: Joi.string().email({ tlds: { allow: false } }),
  }).required(),
  line_items: Joi.array().min(1).required().items(Joi.object({
    sku: required, quantity: Joi.number().integer().min(1).required(), product_name: Joi.string(),
    mockup: media, mockup_back: media,
    print_files: Joi.array().min(1).unique('key').required().items(Joi.object({
      key: required.valid(...areas), url: media.required(),
    })),
  })),
});

function buildItem(item, taskImage) {
  const orderItem = item.orderItemSnapshot || item.orderItem || {};
  const listing = item.listing || item.listingSnapshot || {};
  const line = {
    sku: item.vendorCostCenter?.sku?.trim().toUpperCase(),
    quantity: Number(item.fulfillQty ?? orderItem.quantity),
    product_name: item.vendorProduct?.name || undefined,
    print_files: [],
  };
  for (const file of item.fileChecks || []) {
    const url = file.outputVendorUrl || file.outputUrl;
    if (!url && file.required === false) continue;
    const slot = String(file.slotKey || '').trim().toLowerCase();
    const key = slots.get(slot) || slot;
    line.print_files.push({ key, url });
    if (key === 'front' || key === 'back') {
      const mockup = file.mockupUrl || (key === 'front' && (listing.previewVendorUrl || taskImage
        || orderItem.productImageUrl || listing.thumbnailUrl));
      if (mockup) line[key === 'front' ? 'mockup' : 'mockup_back'] = mockup;
    }
  }
  return line;
}

function buildPayload(submission, { taskImages } = {}) {
  const snapshot = submission.payloadSnapshot;
  const order = snapshot.orderSnapshot || snapshot.order || {};
  const address = order.shippingAddress || {};
  const items = snapshot.bundledItems?.length ? snapshot.bundledItems : [snapshot];
  const service = String(snapshot.shippingMethod || snapshot.shippingServiceCode || order.shippingService?.level
    || order.shippingService?.name || 'standard').trim().toLowerCase();
  const country = address.countryCode?.trim().toUpperCase();
  const region = address.stateOrProvinceCode || address.stateOrProvince || address.state;
  return {
    ref_id: snapshot.vendorClientOrderId || order.externalOrderId || snapshot.orderItem?.externalOrderId || snapshot.externalOrderId,
    order_status: 'new',
    shipping_method: service === 'expedited' ? 'priority' : service,
    shipping_label: snapshot.shippingLabelUrl || snapshot.labelUrl || undefined,
    address: {
      name: address.name || address.fullName || address.recipientName,
      street1: address.addressLine1 || address.address1, street2: address.addressLine2 || address.address2 || undefined,
      city: address.city, country, state: country === 'US' ? region?.toUpperCase() : region || undefined,
      zip: address.postalCode || address.zip, phone: address.phone || address.phoneNumber || undefined,
      email: address.email || undefined,
    },
    line_items: items.map(item => buildItem(item, taskImages?.get(String(item.production?.taskId
      || (item === snapshot && submission.productionTaskId))))),
  };
}

function validatePayload(payload) {
  const { error } = schema.validate(payload, { convert: false });
  if (error) throw invalid('Invalid BeeFul field: ' + error.details[0].path.join('.'));
}

async function submitPayload(payload, { credential }) {
  const response = await require('../../../vendor/public').createBeefulOrder(credential, payload);
  return { provider, externalId: response.strOrderId, response };
}

async function fetchOrderDetail(externalId, options) {
  const order = await require('../../../vendor/public').getBeefulSubmittedOrder(externalId, options);
  if (!['in_production', 'shipped'].includes(order.status)) {
    if (options.allowPendingCost) return { pendingCost: true };
    throw new Error('BeeFul production cost is not confirmed');
  }
  return order;
}

module.exports = { provider, buildPayload, validatePayload, submitPayload, fetchOrderDetail };
