const service = require('./services/vendor.service');

const twinklprint = require('./services/twinklprint.adapter');

const publicPort = {
  getTwinklprintOrder: twinklprint.getOrder,
  createTwinklprintOrder: twinklprint.createOrder,
  placeTwinklprintOrder: twinklprint.placeOrder,
  getVendorById: service.getVendorById,
  findVendorByCode: service.findVendorByCode,
  getVendorProductById: service.getVendorProductById,
  findVendorProductByCode: service.findVendorProductByCode,
  listActiveVendorProductsByProductTypeGroup: service.listActiveVendorProductsByProductTypeGroup,
  listVendorProducts: service.listVendorProducts,
  searchActiveVendors: service.searchActiveVendors,
  listActiveVendorProductsByVendor: service.listActiveVendorProductsByVendor,
  getVendorProductOptions: service.getVendorProductOptions,
  isBurgerprintsVendor: service.isBurgerprintsVendor,
  assertBeefulStock: service.assertBeefulStock,
  createBeefulOrder: service.createBeefulOrder,
  getBeefulSubmittedOrder: service.getBeefulSubmittedOrder,
  getLenfulOrder: service.getLenfulOrder,
  filterAvailableVendorCostCenters: service.filterAvailableVendorCostCenters,
  assertTwinklprintStock: service.assertTwinklprintStock,
  resolveBurgerprintsCatalogSkus: service.resolveBurgerprintsCatalogSkus,
  getBurgerprintsStandardShipping: service.getBurgerprintsStandardShipping,
  getBurgerprintsShipping: service.getBurgerprintsShipping,
  listActiveVendorCostCenters: service.listActiveVendorCostCenters,
  listActiveVendorCostCentersByProductIds: service.listActiveVendorCostCentersByProductIds,
  listActiveVendorCostCenterMatchProbesByProductIds: service.listActiveVendorCostCenterMatchProbesByProductIds,
  listVendorCostCenterFacilitiesByIds: service.listVendorCostCenterFacilitiesByIds,
  listActiveVendorCostCentersByIds: service.listActiveVendorCostCentersByIds,
  searchVendorCostCenters: service.searchVendorCostCenters,
  findVendorCostCenterByCode: service.findVendorCostCenterByCode,
  getVendorProductionLines: service.getVendorProductionLines,
  getVendorIntegrationCredential: service.getVendorIntegrationCredential,
  getVendorIntegrationConfig: service.getVendorIntegrationConfig,
  listManualVendorIds: service.listManualVendorIds,
  getVendorIntegrationAssignment: service.getVendorIntegrationAssignment,
  refreshVendorIntegrationCredential: service.refreshVendorIntegrationCredential,
  selectCostRate: service.selectCostRate,
};

module.exports = publicPort;
