const hrPublic = require('../../hr/public');
const orderRepository = require('../repositories/order.repository');
const orderItemRepository = require('../repositories/orderItem.repository');
const { listEmployeeCodesFromItems } = require('./orderImport.helpers');

async function resolveSkuAssignments(items) {
  const employeeCodes = listEmployeeCodesFromItems(items);
  const profiles = employeeCodes.length
    ? await hrPublic.listEmployeeProfilesByEmployeeCodes(employeeCodes)
    : [];
  const assignedStaffIds = [...new Set((profiles || []).map((profile) => profile.accountId).filter(Boolean).map(String))];
  return { profiles: profiles || [], assignedStaffIds };
}

async function refreshSkuAssignments(orderId, session) {
  const items = await orderItemRepository.listAllByOrder(orderId, { select: 'sku', session });
  const result = await resolveSkuAssignments(items);
  await orderRepository.updateAssignedStaffIds(orderId, result.assignedStaffIds, { session });
  return result;
}

module.exports = { resolveSkuAssignments, refreshSkuAssignments };
