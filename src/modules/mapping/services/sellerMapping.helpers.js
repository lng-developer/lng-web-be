const { extractEmployeeCode } = require('../../../shared/utils/sku');
const {
  skuNormalizeOutputActions,
  skuNormalizePatternTypes,
  skuNormalizeSegmentRoles,
} = require('../constants/mappingRule.constants');

function isSellerRule(rule) {
  return rule.patternType === skuNormalizePatternTypes.SEGMENT
    && rule.segmentIndex === 0
    && rule.segmentRole === skuNormalizeSegmentRoles.EMPLOYEE
    && rule.outputAction === skuNormalizeOutputActions.REPLACE_SEGMENT;
}

function hasSellerCodes(rule) {
  return Boolean(rule.replacementValue)
    && rule.replacementValue === extractEmployeeCode(rule.replacementValue)
    && rule.appliesWhenValues?.length > 0
    && rule.appliesWhenValues.every((value) => value === extractEmployeeCode(value));
}

function isAmazonAdsSellerRule(rule) {
  return isSellerRule(rule)
    && !rule.configCode
    && (!rule.salesChannelCode || rule.salesChannelCode === 'AMAZON')
    && hasSellerCodes(rule);
}

function ordersEffectiveInstant(day) {
  return new Date(`${day}T00:00:00+07:00`);
}

function isOrderRuleEffective(rule, orderedAt) {
  if (!rule.ordersEffectiveFrom) return true;
  return Boolean(orderedAt) && new Date(orderedAt) >= ordersEffectiveInstant(rule.ordersEffectiveFrom);
}

module.exports = {
  hasSellerCodes,
  isAmazonAdsSellerRule,
  isOrderRuleEffective,
  isSellerRule,
  ordersEffectiveInstant,
};
