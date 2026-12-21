const config = require('../config');
const {
  startPostImportMappingRecoveryScheduler,
  stopPostImportMappingRecoveryScheduler,
} = require('../modules/integration/externalOrderImport/services/postImportMappingRecoveryScheduler.service');
const {
  startVendorTrackingRecheckScheduler,
  stopVendorTrackingRecheckScheduler,
} = require('../modules/shipment/services/vendorTrackingRecheckScheduler.service');
const {
  startVendorSubmissionRecoveryScheduler,
  stopVendorSubmissionRecoveryScheduler,
} = require('../modules/vendorSubmission/services/vendorSubmissionRecoveryScheduler.service');
const {
  startExtensionOrderScheduleScheduler,
  stopExtensionOrderScheduleScheduler,
} = require('../modules/integration/extensionCommand/services/extensionOrderScheduleScheduler.service');
const {
  startMongoIndexUsageSnapshotScheduler,
  stopMongoIndexUsageSnapshotScheduler,
} = require('../modules/audit/services/mongoIndexUsageSnapshotScheduler.service');
const {
  startAmazonAdsEmailImportScheduler,
  stopAmazonAdsEmailImportScheduler,
} = require('../modules/integration/amazonAdsEmail/services/amazonAdsEmailImportScheduler.service');

async function startSchedulers(registerStop) {
  if (!config.backgroundJobsEnabled) return;
  const { startTrackingReportScheduler } = require('../modules/integration/amazonTrackingSubmission/services/trackingReportScheduler.service');
  registerStop(startTrackingReportScheduler());
  const orderPublic = require('../modules/order/public');
  const mappingPublic = require('../modules/mapping/public');
  const hrPublic = require('../modules/hr/public');
  const { teamsChat, sqlAttendance } = require('../modules/integration/public');
  const schedulers = [
    [mappingPublic.startSellerMappingBackfillScheduler, mappingPublic.stopSellerMappingBackfillScheduler],
    [startMongoIndexUsageSnapshotScheduler, stopMongoIndexUsageSnapshotScheduler],
    [orderPublic.startOrderTrackingDeadlineScheduler, orderPublic.stopOrderTrackingDeadlineScheduler],
    [hrPublic.startMonthlyLeaveAccrualScheduler, hrPublic.stopMonthlyLeaveAccrualScheduler],
  ];
  if (config.outboundEnabled) {
    const qcDispatch = require('../modules/production/services/qcDispatchScheduler.service');
    schedulers.push(
      [qcDispatch.startQcDispatchScheduler, qcDispatch.stopQcDispatchScheduler],
      [startVendorTrackingRecheckScheduler, stopVendorTrackingRecheckScheduler],
      [startVendorSubmissionRecoveryScheduler, stopVendorSubmissionRecoveryScheduler],
      [startExtensionOrderScheduleScheduler, stopExtensionOrderScheduleScheduler],
      [startAmazonAdsEmailImportScheduler, stopAmazonAdsEmailImportScheduler],
      [teamsChat.startTeamsSubscriptionScheduler, teamsChat.stopTeamsSubscriptionScheduler],
      [teamsChat.startTeamsOutboundOutboxScheduler, teamsChat.stopTeamsOutboundOutboxScheduler],
      [sqlAttendance.startSqlAttendanceScheduler, sqlAttendance.stopSqlAttendanceScheduler],
    );
  }
  if (config.redis.enabled) {
    schedulers.push([startPostImportMappingRecoveryScheduler, stopPostImportMappingRecoveryScheduler]);
  }
  for (const [start, stop] of schedulers) {
    registerStop(stop);
    await start();
  }
  if (config.redis.enabled || config.mapping.durableSideEffectsEnabled) {
    const {
      startFulfillmentSideEffectRecoveryScheduler,
      stopFulfillmentSideEffectRecoveryScheduler,
    } = require('../modules/mapping/services/fulfillmentSideEffectRequest.service');
    registerStop(stopFulfillmentSideEffectRecoveryScheduler);
    await startFulfillmentSideEffectRecoveryScheduler();
  }
  if (config.finance.durableRecalculationEnabled) {
    const { startFinanceRecalculationRecovery } = require('../modules/finance/services/financeSnapshotQueue.service');
    const recovery = startFinanceRecalculationRecovery();
    registerStop(() => recovery.close());
  }
}

module.exports = { startSchedulers };
