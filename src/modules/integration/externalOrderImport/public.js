const service = require('./services/externalOrderImport.service');

module.exports = {
  resolveManualMapping: require('./services/manualMappingResolution.service').resolveManualMapping,
  importFromManualExcel: service.importFromManualExcel,
  importFromEtsySoldOrderItems: service.importFromEtsySoldOrderItems,
  getImportJob: service.getImportJob,
  listOpenIssuesForExternalItem: service.listOpenIssuesForExternalItem,
  retryImportJob: service.retryImportJob,
};
