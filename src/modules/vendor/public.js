const service = require('./services/vendor.service');

const publicPort = {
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
  filterAvailableVendorCostCenters: service.filterAvailableVendorCostCenters,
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
  getVendorIntegrationAssignment: service.getVendorIntegrationAssignment,
  refreshVendorIntegrationCredential: service.refreshVendorIntegrationCredential,
  selectCostRate: service.selectCostRate,
};

module.exports = publicPort;
