const httpStatus = require('../../../shared/constants/httpStatus');
const { once } = require('events');
const service = require('../services/vendor.service');
const authPublic = require('../../auth/public');
const {
  createVendorProductSchema,
  createVendorCostCenterSchema,
  createVendorSchema,
  listVendorProductsQuerySchema,
  listVendorMigrationReviewsQuerySchema,
  assignVendorMigrationProductTypeGroupSchema,
  importVendorProductCsvSchema,
  listVendorCostCentersQuerySchema,
  listVendorsQuerySchema,
  updateVendorProductSchema,
  cloneVendorProductSchema,
  cloneVendorCostCenterSchema,
  listVendorProductOptionsQuerySchema,
  updateVendorCostCenterSchema,
  updateVendorIntegrationConfigSchema,
  refreshVendorIntegrationCredentialSchema,
  importBeefulCatalogSchema,
  vendorCatalogQuerySchema,
  merchizeCatalogQuerySchema,
  importMerchizeCatalogProductsSchema,
  mangoteeCatalogQuerySchema,
  syncVendorProductSchema,
  importTwinklprintCatalogProductsSchema,
  importMangoteeCatalogProductsSchema,
  printwayCatalogQuerySchema,
  importPrintwayCatalogProductsSchema,
  lenfulTrackingQuerySchema,
  vendorOrderQuerySchema,
  updateVendorSchema,
} = require('../validators/vendor.validator');
const { assertValid } = require('./requestValidation');

function auditAuth(req) {
  return {
    ...req.auth,
    source: 'HTTP',
    auditContext: {
      requestId: req.id ? String(req.id).slice(0, 200) : null,
      ipAddress: req.ip ? String(req.ip).slice(0, 100) : null,
      userAgent: req.get?.('user-agent') ? String(req.get('user-agent')).slice(0, 500) : null,
    },
  };
}

async function listVendors(req, res) {
  const query = assertValid(listVendorsQuerySchema, req.query);
  res.status(httpStatus.OK).json({ success: true, data: await service.listVendors(query) });
}

async function listVendorOptions(req, res) {
  res.status(httpStatus.OK).json({ success: true, data: await service.listVendorOptions() });
}

async function listVendorProductOptions(req, res) {
  const query = assertValid(listVendorProductOptionsQuerySchema, req.query);
  res.status(httpStatus.OK).json({ success: true, data: await service.listVendorProductOptions(query) });
}

async function listVendorProductTypeOptions(req, res) {
  res.status(httpStatus.OK).json({ success: true, data: await service.listVendorProductTypeOptions() });
}

async function getVendor(req, res) {
  res.status(httpStatus.OK).json({ success: true, data: await service.getVendor(req.params.id) });
}

async function createVendor(req, res) {
  const payload = assertValid(createVendorSchema, req.body);
  res.status(httpStatus.CREATED).json({ success: true, data: await service.createVendor(payload, auditAuth(req)) });
}

async function updateVendor(req, res) {
  const payload = assertValid(updateVendorSchema, req.body);
  res.status(httpStatus.OK).json({ success: true, data: await service.updateVendor(req.params.id, payload, auditAuth(req)) });
}

async function getVendorIntegrationConfig(req, res) {
  res.status(httpStatus.OK).json({
    success: true,
    data: await service.getVendorIntegrationConfig(req.params.vendorId, auditAuth(req)),
  });
}

async function getVendorProductionLines(req, res) {
  res.status(httpStatus.OK).json({
    success: true,
    data: await service.getVendorProductionLines(req.params.vendorId, req.params.providerKey),
  });
}

async function updateVendorIntegrationConfig(req, res) {
  const payload = assertValid(updateVendorIntegrationConfigSchema, req.body);
  res.status(httpStatus.OK).json({
    success: true,
    data: await service.updateVendorIntegrationConfig(req.params.vendorId, payload, auditAuth(req)),
  });
}

async function testVendorIntegrationConnection(req, res) {
  res.status(httpStatus.OK).json({
    success: true,
    data: await service.testVendorIntegrationConnection(req.params.vendorId, auditAuth(req)),
  });
}

async function refreshVendorIntegrationCredential(req, res) {
  const payload = assertValid(refreshVendorIntegrationCredentialSchema, req.body);
  const result = await service.refreshVendorIntegrationCredentialForVendor(
    req.params.vendorId,
    payload.providerKey,
    auditAuth(req),
  );
  res.status(httpStatus.OK).json({
    success: true,
    data: {
      providerKey: result.providerKey,
      vendorId: result.vendorId,
      baseUrl: result.baseUrl,
      authType: result.authType,
      status: result.status,
      expiresAt: result.expiresAt,
    },
  });
}

async function listVendorProducts(req, res) {
  const query = assertValid(listVendorProductsQuerySchema, req.query);
  res.status(httpStatus.OK).json({ success: true, data: await service.listVendorProducts(query) });
}

async function listVendorMigrationReviews(req, res) {
  const query = assertValid(listVendorMigrationReviewsQuerySchema, req.query);
  res.status(httpStatus.OK).json({ success: true, data: await service.listVendorMigrationReviews(query) });
}

async function assignVendorMigrationProductTypeGroup(req, res) {
  const payload = assertValid(assignVendorMigrationProductTypeGroupSchema, req.body);
  res.status(httpStatus.OK).json({
    success: true,
    data: await service.assignVendorMigrationProductTypeGroup(
      payload.productIds, payload.productTypeGroupId, auditAuth(req),
    ),
  });
}

async function getVendorProduct(req, res) {
  res.status(httpStatus.OK).json({ success: true, data: await service.getVendorProduct(req.params.id) });
}

async function createVendorProduct(req, res) {
  const payload = assertValid(createVendorProductSchema, req.body);
  res.status(httpStatus.CREATED).json({ success: true, data: await service.createVendorProduct(payload, auditAuth(req)) });
}

async function getBeefulProducts(req, res) {
  res.status(httpStatus.OK).json({ success: true, data: await service.getBeefulProducts(req.params.vendorId) });
}

async function importBeefulCatalogProducts(req, res) {
  const { styles } = assertValid(importBeefulCatalogSchema, req.body);
  const data = await service.importBeefulCatalogProducts({ vendorId: req.params.vendorId, styles }, auditAuth(req));
  res.status(httpStatus.OK).json({ success: true, data });
}

async function getBeefulCatalog(req, res) {
  const query = assertValid(vendorCatalogQuerySchema, req.query);
  res.status(httpStatus.OK).json({ success: true, data: await service.getBeefulCatalog(req.params.vendorId, query) });
}

async function getBeefulOrder(req, res) {
  const { orderNumber } = assertValid(vendorOrderQuerySchema, req.query);
  res.status(httpStatus.OK).json({ success: true, data: await service.getBeefulOrder(req.params.vendorId, orderNumber) });
}

async function getLenfulCatalog(req, res) {
  const query = assertValid(vendorCatalogQuerySchema, req.query);
  res.status(httpStatus.OK).json({
    success: true,
    data: await service.getLenfulCatalog(req.params.vendorId, query),
  });
}

async function getMerchizeCatalog(req, res) {
  const query = assertValid(merchizeCatalogQuerySchema, req.query);
  res.status(httpStatus.OK).json({
    success: true,
    data: await service.getMerchizeCatalog(req.params.vendorId, query),
  });
}

async function importMerchizeCatalogProducts(req, res) {
  const payload = assertValid(importMerchizeCatalogProductsSchema, req.body);
  res.status(httpStatus.OK).json({
    success: true,
    data: await service.importMerchizeCatalogProducts({
      vendorId: req.params.vendorId,
      products: payload.products,
      tierName: payload.tierName,
    }, auditAuth(req)),
  });
}

async function getMangoteeCatalog(req, res) {
  const query = assertValid(mangoteeCatalogQuerySchema, req.query);
  res.status(httpStatus.OK).json({
    success: true,
    data: await service.getMangoteeCatalog(req.params.vendorId, query),
  });
}

async function getTwinklprintCatalog(req, res) {
  const query = assertValid(mangoteeCatalogQuerySchema, req.query);
  res.status(httpStatus.OK).json({ data: await service.getTwinklprintCatalog(req.params.vendorId, query) });
}

async function importTwinklprintCatalogProducts(req, res) {
  const { products } = assertValid(importTwinklprintCatalogProductsSchema, req.body);
  res.status(httpStatus.OK).json({ data: await service.importTwinklprintCatalogProducts({ vendorId: req.params.vendorId, products }, auditAuth(req)) });
}

async function getBurgerprintsCatalog(req, res) {
  const query = assertValid(mangoteeCatalogQuerySchema, req.query);
  res.status(httpStatus.OK).json({ data: await service.getBurgerprintsCatalog(req.params.vendorId, query) });
}

async function importBurgerprintsCatalogProducts(req, res) {
  const payload = assertValid(importMangoteeCatalogProductsSchema, req.body);
  res.status(httpStatus.OK).json({ data: await service.importBurgerprintsCatalogProducts({ vendorId: req.params.vendorId, products: payload.products }, auditAuth(req)) });
}

async function importMangoteeCatalogProducts(req, res) {
  const payload = assertValid(importMangoteeCatalogProductsSchema, req.body);
  res.status(httpStatus.OK).json({
    success: true,
    data: await service.importMangoteeCatalogProducts({
      vendorId: req.params.vendorId,
      products: payload.products,
    }, auditAuth(req)),
  });
}

async function getPrintwayCatalog(req, res) {
  const query = assertValid(printwayCatalogQuerySchema, req.query);
  res.status(httpStatus.OK).json({
    success: true,
    data: await service.getPrintwayCatalog(req.params.vendorId, query),
  });
}

async function importPrintwayCatalogProducts(req, res) {
  const payload = assertValid(importPrintwayCatalogProductsSchema, req.body);
  res.status(httpStatus.OK).json({
    success: true,
    data: await service.importPrintwayCatalogProducts({
      vendorId: req.params.vendorId,
      products: payload.products,
      tierName: payload.tierName,
      preferredLocation: payload.preferredLocation,
      fetchShipping: payload.fetchShipping,
    }, auditAuth(req)),
  });
}

async function getLenfulTracking(req, res) {
  const query = assertValid(lenfulTrackingQuerySchema, req.query);
  res.status(httpStatus.OK).json({
    success: true,
    data: await service.getLenfulTracking(req.params.vendorId, query.externalOrderId),
  });
}

async function getLenfulOrder(req, res) {
  const query = assertValid(vendorOrderQuerySchema, req.query);
  res.status(httpStatus.OK).json({
    success: true,
    data: await service.getLenfulOrder(req.params.vendorId, query.orderNumber),
  });
}

async function deleteVendorIntegrationConfig(req, res) {
  res.status(httpStatus.OK).json({
    success: true,
    data: await service.deleteVendorIntegrationConfig(req.params.vendorId, auditAuth(req)),
  });
}

async function exportVendorCatalog(req, res) {
  const { page, limit, ...filters } = assertValid(listVendorProductsQuerySchema, req.query);
  res
    .set('Content-Type', 'text/csv; charset=utf-8')
    .set('Content-Disposition', 'attachment; filename="vendor-catalog.csv"')
    .status(httpStatus.OK);
  for await (const chunk of service.exportVendorCatalog(filters)) {
    if (!res.write(chunk)) await once(res, 'drain');
  }
  res.end();
}

async function importVendorProducts(req, res) {
  const payload = assertValid(importVendorProductCsvSchema, req.body);
  // The route has already checked VENDORS:WRITE in legacy mode. In action mode
  // that alias is projected, so only the original global grants may authorize writes.
  const allowed = code => !req.auth.actionRbac || authPublic.canAction(req.auth, code, { scopeType: 'global' });
  const data = await service.importVendorProductCsv(payload, auditAuth(req), {
    canCreate: allowed('VENDOR_PRODUCTS:IMPORT'),
    canUpdate: allowed('VENDOR_PRODUCTS:IMPORT_CATALOG'),
    canCreateCostCenters: allowed('VENDOR_COST_CENTERS:IMPORT'),
    canUpdateCostCenters: allowed('VENDOR_COST_CENTERS:UPDATE'),
  });
  res.status(httpStatus.OK).json({ success: true, data });
}

async function updateVendorProduct(req, res) {
  const payload = assertValid(updateVendorProductSchema, req.body);
  res.status(httpStatus.OK).json({ success: true, data: await service.updateVendorProduct(req.params.id, payload, auditAuth(req)) });
}

async function cloneVendorProduct(req, res) {
  const payload = assertValid(cloneVendorProductSchema, req.body);
  res.status(httpStatus.CREATED).json({
    success: true,
    data: await service.cloneVendorProduct(req.params.id, payload, auditAuth(req)),
  });
}

async function listVendorCostCenters(req, res) {
  const query = assertValid(listVendorCostCentersQuerySchema, req.query);
  res.status(httpStatus.OK).json({
    success: true,
    data: await service.listVendorCostCenters(req.params.productId, query),
  });
}

async function syncVendorProduct(req, res) {
  const options = assertValid(syncVendorProductSchema, req.body || {});
  const data = await service.syncVendorProductFromIntegration(req.params.id, auditAuth(req), options);
  res.status(httpStatus.OK).json({ success: true, data });
}

async function createVendorCostCenter(req, res) {
  const payload = assertValid(createVendorCostCenterSchema, req.body);
  res.status(httpStatus.CREATED).json({
    success: true,
    data: await service.createVendorCostCenter(req.params.productId, payload, auditAuth(req)),
  });
}

async function importVendorCostCenters(req, res) {
  const rows = Array.isArray(req.body?.rows) ? req.body.rows.slice(0, 500) : [];
  const failed = [];
  let created = 0;
  for (const [index, row] of rows.entries()) {
    const result = createVendorCostCenterSchema.validate(row, { abortEarly: false, stripUnknown: true, convert: true });
    if (result.error) { failed.push(`Row ${index + 2}: ${result.error.details[0].message}`); continue; }
    try { await service.createVendorCostCenter(req.params.productId, result.value, auditAuth(req)); created += 1; } catch (error) { failed.push(`Row ${index + 2}: ${error.message}`); }
  }
  res.status(httpStatus.OK).json({ success: true, data: { total: rows.length, created, failed } });
}

async function updateVendorCostCenter(req, res) {
  const payload = assertValid(updateVendorCostCenterSchema, req.body);
  res.status(httpStatus.OK).json({
    success: true,
    data: await service.updateVendorCostCenter(req.params.productId, req.params.costCenterId, payload, auditAuth(req)),
  });
}

async function cloneVendorCostCenter(req, res) {
  const payload = assertValid(cloneVendorCostCenterSchema, req.body ?? {});
  res.status(httpStatus.CREATED).json({
    success: true,
    data: await service.cloneVendorCostCenter(
      req.params.productId,
      req.params.costCenterId,
      auditAuth(req),
      payload,
    ),
  });
}

module.exports = {
  listVendors,
  listVendorOptions,
  listVendorProductOptions,
  listVendorProductTypeOptions,
  getVendor,
  createVendor,
  updateVendor,
  getVendorIntegrationConfig,
  getVendorProductionLines,
  updateVendorIntegrationConfig,
  testVendorIntegrationConnection,
  deleteVendorIntegrationConfig,
  refreshVendorIntegrationCredential,
  getBeefulProducts,
  importBeefulCatalogProducts,
  getBeefulCatalog,
  getBeefulOrder,
  getLenfulCatalog,
  getMerchizeCatalog,
  importMerchizeCatalogProducts,
  getMangoteeCatalog,
  getTwinklprintCatalog,
  importTwinklprintCatalogProducts,
  getBurgerprintsCatalog,
  importBurgerprintsCatalogProducts,
  importMangoteeCatalogProducts,
  getPrintwayCatalog,
  importPrintwayCatalogProducts,
  getLenfulTracking,
  getLenfulOrder,
  listVendorProducts,
  exportVendorCatalog,
  listVendorMigrationReviews,
  assignVendorMigrationProductTypeGroup,
  getVendorProduct,
  createVendorProduct,
  importVendorProducts,
  updateVendorProduct,
  cloneVendorProduct,
  listVendorCostCenters,
  syncVendorProduct,
  createVendorCostCenter,
  importVendorCostCenters,
  updateVendorCostCenter,
  cloneVendorCostCenter,
};
