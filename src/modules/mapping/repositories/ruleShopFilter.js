const { Types } = require('mongoose');

// Unlike find(), aggregation pipelines do not cast string scope ids.
module.exports = function ruleShopFilter({ shopId, shopIds }) {
  const filter = {};
  if (shopId) filter.shopId = new Types.ObjectId(shopId);
  if (shopIds) filter.$or = [{ shopId: null }, { shopId: { $in: shopIds.map(id => new Types.ObjectId(id)) } }];
  return filter;
};
