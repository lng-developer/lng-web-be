const AppError = require('../../../shared/errors/appError');
const errorCodes = require('../../../shared/constants/errorCodes');
const orderRepository = require('../repositories/order.repository');
const etsyOrderStatusService = require('./etsyOrderStatus.service');
const amazonOrderStatusService = require('./amazonOrderStatus.service');

async function assertMarketplaceAllowsFulfillment(orderId, orderItemId) {
  const order = await orderRepository.findById(orderId);
  if (!order) {
    throw new AppError('Order not found', 404, true, errorCodes.RESOURCE_NOT_FOUND);
  }

  if (order.salesChannelCode === 'ETSY') {
    await etsyOrderStatusService.assertCanFulfill(orderId, orderItemId, order);
  }

  if (order.salesChannelCode === 'AMAZON') {
    await amazonOrderStatusService.assertCanFulfill(orderId, orderItemId, order);
  }
  return order;
}

module.exports = {
  assertMarketplaceAllowsFulfillment,
};
