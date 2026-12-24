const service = require('./services/designTask.service');

module.exports = {
  canReadIdeaAsset: service.canReadIdeaAsset,
  assertIdeaOutputUpload: service.assertIdeaOutputUpload,
  canReadSellerAsset: service.canReadSellerAsset,
  canReadApprovedPsdAsset: service.canReadApprovedPsdAsset,
  cancelAutoRequestedPsdTasksForListing: service.cancelAutoRequestedPsdTasksForListing,
  createPsdTemplateTask: service.createPsdTemplateTask,
  createPsdTemplateTaskFromListing: service.createPsdTemplateTaskFromListing,
  createPsdTemplateTaskFromListingVariant: service.createPsdTemplateTaskFromListingVariant,
  findActivePsdListingIds: service.findActivePsdListingIds,
  getTask: service.getTask,
  listWorkScoreCandidates: service.listWorkScoreCandidates,
  resolveActivePsdTaskForListing: service.resolveActivePsdTaskForListing,
};
