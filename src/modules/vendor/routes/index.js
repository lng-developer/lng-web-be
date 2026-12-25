const express = require('express');
const asyncHandler = require('../../../middlewares/asyncHandler');
const authPublic = require('../../auth/public');
const controller = require('../controllers/vendor.controller');

const router = express.Router();
const requireVendorRead = authPublic.authorizePermissions('VENDORS:READ');
const requireVendorWrite = authPublic.authorizePermissions('VENDORS:WRITE');

// Legacy users may have WRITE alone. Scoped grants cannot open a global picker.
function requireVendorOptions(req, res, next) {
  const authorize = req.auth?.permissions?.includes('VENDORS:WRITE') ? requireVendorWrite : requireVendorRead;
  return authorize(req, res, next);
}
requireVendorOptions.authorization = { mode: 'ANY', permissions: ['VENDORS:READ', 'VENDORS:WRITE'] };

router.get('/health', (req, res) => {
  res.status(200).json({ module: 'vendor', status: 'ok' });
});

router.get(
  '/',
  authPublic.authenticate,
  requireVendorRead,
  asyncHandler(controller.listVendors),
);
router.post(
  '/',
  authPublic.authenticate,
  requireVendorWrite,
  asyncHandler(controller.createVendor),
);

router.get('/options', authPublic.authenticate, requireVendorOptions, asyncHandler(controller.listVendorOptions));
router.get('/products/options', authPublic.authenticate, requireVendorOptions, asyncHandler(controller.listVendorProductOptions));
router.get('/migration/product-type-options', authPublic.authenticate, requireVendorWrite, asyncHandler(controller.listVendorProductTypeOptions));
router.get(
  '/products',
  authPublic.authenticate,
  requireVendorRead,
  asyncHandler(controller.listVendorProducts),
);
router.post(
  '/products',
  authPublic.authenticate,
  requireVendorWrite,
  asyncHandler(controller.createVendorProduct),
);
router.get(
  '/products/export.csv',
  authPublic.authenticate,
  requireVendorRead,
  asyncHandler(controller.exportVendorCatalog),
);
router.post('/products/import-csv', authPublic.authenticate, requireVendorWrite, asyncHandler(controller.importVendorProducts));
router.get(
  '/migration/review',
  authPublic.authenticate,
  requireVendorRead,
  asyncHandler(controller.listVendorMigrationReviews),
);
router.patch(
  '/migration/review/product-type-group',
  authPublic.authenticate,
  requireVendorWrite,
  asyncHandler(controller.assignVendorMigrationProductTypeGroup),
);
router.get(
  '/products/:productId/cost-centers',
  authPublic.authenticate,
  requireVendorRead,
  asyncHandler(controller.listVendorCostCenters),
);
router.post(
  '/products/:productId/cost-centers',
  authPublic.authenticate,
  requireVendorWrite,
  asyncHandler(controller.createVendorCostCenter),
);
router.post('/products/:productId/cost-centers/import', authPublic.authenticate, requireVendorWrite, asyncHandler(controller.importVendorCostCenters));
router.patch(
  '/products/:productId/cost-centers/:costCenterId',
  authPublic.authenticate,
  requireVendorWrite,
  asyncHandler(controller.updateVendorCostCenter),
);
router.post(
  '/products/:productId/cost-centers/:costCenterId/clone',
  authPublic.authenticate,
  requireVendorWrite,
  asyncHandler(controller.cloneVendorCostCenter),
);
router.get(
  '/products/:id',
  authPublic.authenticate,
  requireVendorRead,
  asyncHandler(controller.getVendorProduct),
);
router.patch(
  '/products/:id',
  authPublic.authenticate,
  requireVendorWrite,
  asyncHandler(controller.updateVendorProduct),
);
router.post(
  '/products/:id/clone',
  authPublic.authenticate,
  requireVendorWrite,
  asyncHandler(controller.cloneVendorProduct),
);
router.post('/products/:id/sync', authPublic.authenticate, requireVendorWrite, asyncHandler(controller.syncVendorProduct));

router.get(
  '/:vendorId/integration',
  authPublic.authenticate,
  requireVendorRead,
  asyncHandler(controller.getVendorIntegrationConfig),
);
router.get(
  '/:vendorId/integration/:providerKey/production-lines',
  authPublic.authenticate,
  requireVendorRead,
  asyncHandler(controller.getVendorProductionLines),
);
router.patch(
  '/:vendorId/integration',
  authPublic.authenticate,
  requireVendorWrite,
  asyncHandler(controller.updateVendorIntegrationConfig),
);
router.post(
  '/:vendorId/integration/test-connection',
  authPublic.authenticate,
  requireVendorWrite,
  asyncHandler(controller.testVendorIntegrationConnection),
);
router.delete(
  '/:vendorId/integration',
  authPublic.authenticate,
  requireVendorWrite,
  asyncHandler(controller.deleteVendorIntegrationConfig),
);
router.post(
  '/:vendorId/integration/refresh',
  authPublic.authenticate,
  requireVendorWrite,
  asyncHandler(controller.refreshVendorIntegrationCredential),
);
router.get('/:vendorId/integration/beeful/products', authPublic.authenticate, requireVendorRead, asyncHandler(controller.getBeefulProducts));
router.post('/:vendorId/integration/beeful/catalog/import', authPublic.authenticate, requireVendorWrite, asyncHandler(controller.importBeefulCatalogProducts));
router.get('/:vendorId/integration/beeful/catalog', authPublic.authenticate, requireVendorRead, asyncHandler(controller.getBeefulCatalog));
router.get('/:vendorId/integration/beeful/order', authPublic.authenticate, requireVendorRead, asyncHandler(controller.getBeefulOrder));
router.get(
  '/:vendorId/integration/lenful/catalog',
  authPublic.authenticate,
  requireVendorRead,
  asyncHandler(controller.getLenfulCatalog),
);
router.get(
  '/:vendorId/integration/merchize/catalog',
  authPublic.authenticate,
  requireVendorRead,
  asyncHandler(controller.getMerchizeCatalog),
);
router.post(
  '/:vendorId/integration/merchize/catalog/import',
  authPublic.authenticate,
  requireVendorWrite,
  asyncHandler(controller.importMerchizeCatalogProducts),
);
router.get(
  '/:vendorId/integration/mangotee/catalog',
  authPublic.authenticate,
  requireVendorRead,
  asyncHandler(controller.getMangoteeCatalog),
);
router.get('/:vendorId/integration/twinklprint/catalog', authPublic.authenticate, requireVendorRead, asyncHandler(controller.getTwinklprintCatalog));
router.post('/:vendorId/integration/twinklprint/catalog/import', authPublic.authenticate, requireVendorWrite, asyncHandler(controller.importTwinklprintCatalogProducts));
router.get('/:vendorId/integration/burgerprints/catalog', authPublic.authenticate, requireVendorRead, asyncHandler(controller.getBurgerprintsCatalog));
router.post('/:vendorId/integration/burgerprints/catalog/import', authPublic.authenticate, requireVendorWrite, asyncHandler(controller.importBurgerprintsCatalogProducts));
router.post(
  '/:vendorId/integration/mangotee/catalog/import',
  authPublic.authenticate,
  requireVendorWrite,
  asyncHandler(controller.importMangoteeCatalogProducts),
);
router.get(
  '/:vendorId/integration/printway/catalog',
  authPublic.authenticate,
  requireVendorRead,
  asyncHandler(controller.getPrintwayCatalog),
);
router.post(
  '/:vendorId/integration/printway/catalog/import',
  authPublic.authenticate,
  requireVendorWrite,
  asyncHandler(controller.importPrintwayCatalogProducts),
);
router.get(
  '/:vendorId/integration/lenful/tracking',
  authPublic.authenticate,
  requireVendorRead,
  asyncHandler(controller.getLenfulTracking),
);
router.get(
  '/:vendorId/integration/lenful/order',
  authPublic.authenticate,
  requireVendorRead,
  asyncHandler(controller.getLenfulOrder),
);

router.get(
  '/:id',
  authPublic.authenticate,
  requireVendorRead,
  asyncHandler(controller.getVendor),
);
router.patch(
  '/:id',
  authPublic.authenticate,
  requireVendorWrite,
  asyncHandler(controller.updateVendor),
);

module.exports = router;
