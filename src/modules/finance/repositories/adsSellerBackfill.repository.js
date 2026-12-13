const AdsSpendDaily = require('../models/adsSpendDaily.model');
const { escapeRegex } = require('../../../shared/utils/search');

const employeeCode = /^J\d{4}$/;

function scopeFilter(scope, from) {
  if (!(from instanceof Date) || !Number.isFinite(from.getTime())) {
    throw new TypeError('An Ads backfill start date is required');
  }
  const filter = { salesChannelCode: 'AMAZON', reportDate: { $gte: from } };
  if (scope.shopId) filter.shopId = scope.shopId;
  if (scope.marketplaceCode) filter.marketplaceCode = scope.marketplaceCode;
  return filter;
}

async function page({ scope = {}, sourceCodes, campaignId, asin, from, afterId, limit = 100, jobId }) {
  if (scope.salesChannelCode && scope.salesChannelCode !== 'AMAZON') return [];
  const codes = sourceCodes.filter((code) => employeeCode.test(code));
  if (!codes.length) return [];

  const filter = scopeFilter(scope, from);
  if (campaignId) filter.campaignId = campaignId;
  else if (asin) filter.campaignName = new RegExp('(?:^|[^A-Z0-9])' + escapeRegex(asin) + '(?![A-Z0-9])', 'i');
  const codeInName = new RegExp(`(?:^|[^A-Z0-9])(?:${codes.join('|')})(?![A-Z0-9])`, 'i');
  filter.$or = [
    { sellerEmployeeCode: { $in: codes } },
    { campaignName: codeInName },
    { portfolioName: codeInName, campaignName: { $not: /(?:^|[^A-Z0-9])J\d{4}(?![A-Z0-9])/i } },
    { 'sellerMappingBackfill.sourceSeller': { $in: codes } },
  ];
  if (jobId) filter.$or.push({ 'sellerMappingBackfill.jobId': String(jobId) });
  if (afterId) filter._id = { $gt: afterId };
  return AdsSpendDaily.find(filter)
    .select('_id shopId salesChannelCode marketplaceCode reportDate campaignId campaignName portfolioName sellerEmployeeCode sellerMappingBackfill currency spendAmount')
    .sort({ _id: 1 })
    .limit(limit)
    .lean();
}

async function apply({ id, expectedSeller, nextSeller, campaignId, campaignName, from, scope = {}, ruleId, jobId }) {
  if (scope.salesChannelCode && scope.salesChannelCode !== 'AMAZON') return false;
  const filter = {
    ...scopeFilter(scope, from),
    _id: id,
    ...(campaignId ? { campaignId } : {}),
    ...(campaignName ? { campaignName } : {}),
  };
  const observedSeller = expectedSeller ?? null;
  if (observedSeller !== nextSeller) {
    const updated = await AdsSpendDaily.updateOne({ ...filter, sellerEmployeeCode: observedSeller }, {
      $set: {
        sellerEmployeeCode: nextSeller,
        sellerMappingBackfill: { jobId: String(jobId), ruleId: String(ruleId), sourceSeller: observedSeller },
      },
    }, { timestamps: false, runValidators: true });
    if (updated.matchedCount) return true;
  }
  return Boolean(await AdsSpendDaily.exists({
    ...filter,
    sellerEmployeeCode: nextSeller,
    'sellerMappingBackfill.jobId': String(jobId),
    'sellerMappingBackfill.ruleId': String(ruleId),
  }));
}

module.exports = { apply, page };
