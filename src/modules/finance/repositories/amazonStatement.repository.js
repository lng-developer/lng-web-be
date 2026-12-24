const OpenStatement = require('../models/amazonOpenStatement.model');
const Settlement = require('../models/marketplaceSettlement.model');

async function save(shopId, statement) {
  try {
    const result = await OpenStatement.updateOne({
      _id: shopId, startDate: { $lte: statement.startDate }, observedAt: { $lt: statement.observedAt },
    }, { $set: statement }, { upsert: true, runValidators: true });
    return Boolean(result.modifiedCount || result.upsertedCount);
  } catch (error) {
    // The unique shop key rejects late deliveries and duplicate observations.
    if (error.code === 11000 && error.keyPattern?._id) return false;
    throw error;
  }
}

async function listCurrent({ shopId, shopIds, salesChannelCode, marketplaceCode }) {
  if ((salesChannelCode && salesChannelCode !== 'AMAZON') || (marketplaceCode && marketplaceCode !== 'US')) return [];
  const filter = shopId ? { _id: shopId } : shopIds ? { _id: { $in: shopIds } } : {};
  const snapshots = await OpenStatement.find(filter).sort({ observedAt: -1 }).lean();
  if (!snapshots.length) return [];
  const closed = await Settlement.aggregate([
    { $match: { shopId: { $in: snapshots.map(row => row._id) }, salesChannelCode: 'AMAZON',
      marketplaceCode: 'US', currency: 'USD', periodEndAt: { $type: 'date' } } },
    { $group: { _id: '$shopId', start: { $max: '$periodStartAt' }, end: { $max: '$periodEndAt' } } },
  ]);
  const latest = new Map(closed.map(row => [String(row._id), row]));
  return snapshots.filter(row => {
    const period = latest.get(String(row._id));
    if (!period) return true;
    // A new period normally starts on the previous period's closing day.
    return period.end.toISOString().slice(0, 10) <= row.startDate
      && (!period.start || period.start.toISOString().slice(0, 10) < row.startDate);
  });
}

module.exports = { save, listCurrent };
