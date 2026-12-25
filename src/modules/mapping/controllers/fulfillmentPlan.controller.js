const httpStatus = require('../../../shared/constants/httpStatus');
const config = require('../../../config');
const service = require('../services/fulfillmentPlan.service');
const {
  manualProductSearchSchema,
  manualVendorProductOptionsSchema,
  manualVendorProductsSchema,
  manualVendorSearchSchema,
  searchVendorCandidatesSchema,
  selectFulfillmentPlanSchema,
} = require('../validators/fulfillmentPlan.validator');
const { assertValid } = require('./requestValidation');

async function previewFulfillmentPlan(req, res) {
  res.status(httpStatus.OK).json({
    success: true,
    data: await service.previewFulfillmentPlan(req.params.orderItemId, {
      ...(req.body || {}),
      includeCandidates: req.body?.includeCandidates === true,
    }, req.auth),
  });
}

async function recheckFulfillmentPlan(req, res) {
  res.status(httpStatus.ACCEPTED).json({
    success: true,
    data: await require('../../order/public').requestRecheckJob(req.params.orderItemId, 'MAPPING', req.auth),
  });
}

async function selectFulfillmentPlan(req, res) {
  const payload = assertValid(selectFulfillmentPlanSchema, req.body);
  if (config.mapping.manualApplyJobsEnabled && config.redis.enabled && req.get('Prefer') === 'respond-async') {
    if (req.query.waitForSave === 'true') {
      const data = await service.selectFulfillmentPlan(req.params.orderItemId, payload, req.auth, {
        waitForSideEffects: true, backgroundSync: true,
      });
      return res.status(httpStatus.OK).json({ success: true, data });
    }
    const job = await require('../../order/public').requestRecheckJob(
      req.params.orderItemId, 'MANUAL_VENDOR_SELECTION', req.auth, payload,
    );
    return res.status(httpStatus.ACCEPTED).set('Preference-Applied', 'respond-async').json({ success: true, data: job });
  }
  res.status(httpStatus.OK).json({
    success: true,
    data: await service.selectFulfillmentPlan(req.params.orderItemId, payload, req.auth),
  });
}

async function searchVendorCandidates(req, res) {
  const payload = assertValid(searchVendorCandidatesSchema, req.body || {});
  res.status(httpStatus.OK).json({
    success: true,
    data: await service.searchVendorCandidatesForOrderItem(req.params.orderItemId, payload, req.auth),
  });
}

async function searchManualVendors(req, res) {
  const query = assertValid(manualVendorSearchSchema, req.query || {});
  res.status(httpStatus.OK).json({ success: true, data: await service.searchManualVendors(query) });
}

async function searchManualVendorProducts(req, res) {
  const query = assertValid(manualProductSearchSchema, req.query || {});
  res.status(httpStatus.OK).json({ success: true, data: await service.searchManualVendorProducts(query) });
}

async function listManualVendorProducts(req, res) {
  const query = assertValid(manualVendorProductsSchema, req.query || {});
  res.status(httpStatus.OK).json({
    success: true,
    data: await service.listManualVendorProducts(req.params.vendorId, query),
  });
}

async function getManualVendorProductOptions(req, res) {
  const query = assertValid(manualVendorProductOptionsSchema, req.query || {});
  res.status(httpStatus.OK).json({
    success: true,
    data: await service.getManualVendorProductOptions(req.params.vendorProductId, query),
  });
}

async function getFulfillmentPlanForOrderItem(req, res) {
  res.status(httpStatus.OK).json({
    success: true,
    data: await service.getFulfillmentPlanForOrderItem(req.params.orderItemId, req.auth),
  });
}

module.exports = {
  searchManualVendorProducts,
  getFulfillmentPlanForOrderItem,
  searchManualVendors,
  listManualVendorProducts,
  getManualVendorProductOptions,
  previewFulfillmentPlan,
  recheckFulfillmentPlan,
  searchVendorCandidates,
  selectFulfillmentPlan,
};
