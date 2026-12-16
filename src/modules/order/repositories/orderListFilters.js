const { overridingOrderStatuses } = require('../services/orderWorkflow.service');

// Order overrides are directly queryable. Only active orders need their item
// workflow evaluated, keeping the shipped history out of the candidate set.
function stageCandidates() {
  return { status: { $nin: overridingOrderStatuses } };
}

function displayStageFilter(stage, ids) {
  const active = { ...stageCandidates(), _id: { $in: ids } };
  if (!overridingOrderStatuses.includes(stage)) return active;
  const terminal = { status: stage };
  if (stage === 'SHIPPED') terminal.deliveredAt = null;
  const alternatives = [active, terminal];
  if (stage === 'DELIVERED') alternatives.push({ status: 'SHIPPED', deliveredAt: { $ne: null } });
  return { $or: alternatives };
}

// Tab selection intersects a caller's explicit filter on the same field.
function applyTabCondition(filter, field, condition) {
  if (field in filter) filter.$and = [...(filter.$and || []), { [field]: condition }];
  else filter[field] = condition;
}

module.exports = { stageCandidates, displayStageFilter, applyTabCondition };
