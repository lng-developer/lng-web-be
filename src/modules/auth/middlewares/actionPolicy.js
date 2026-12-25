const routes = require('../constants/actionRoutes');
const { actionRbacEnabled, canAction, projectAction, forbidden } = require('../services/actionAccess.service');

const purposes = Object.freeze({
  IMPORT_NEW_ORDERS: 'ORDERS', IMPORT_ADS_SPEND: 'ADS', IMPORT_TRANSACTIONS: 'TRANSACTIONS',
  IMPORT_SETTLEMENTS: 'SETTLEMENTS', UPLOAD_TRACKING: 'TRACKING', SYNC_LISTING_IMAGES: 'LISTING_IMAGES',
});
const extensionCapabilities = Object.freeze(Object.values(purposes));

function extensionAllows(auth, type) {
  if (!actionRbacEnabled()) return true;
  if (auth?.tokenType !== 'EXTENSION' || !auth.capabilities?.length) return false;
  return type === 'TEST_CONNECTION' || (Object.hasOwn(purposes, type) && auth.capabilities.includes(purposes[type]));
}

function machineContext(auth, path, expression, legacy) {
  const granted = auth.capabilities || [];
  if (!granted.length || auth.scopes?.length !== 1 || !auth.scopes[0].scopeId) forbidden();
  if (path === '/api/auth/me') return { ...auth, actionRbac: true };
  if (!expression.split('|').includes('@EXTENSION')) forbidden();
  const purpose = [
    ['/finance/imports/transactions', 'TRANSACTIONS'], ['/finance/imports/settlements', 'SETTLEMENTS'],
    ['/finance/imports/ads', 'ADS'], ['/agent/import-ads-spend', 'ADS'],
    ['/external-order-imports', 'ORDERS'], ['/agent/import-new-orders', 'ORDERS'],
    ['/listing-image-sync/', 'LISTING_IMAGES'], ['/tracking-', 'TRACKING'],
  ].find(([fragment]) => path.includes(fragment))?.[1];
  if (purpose && !granted.includes(purpose)) forbidden();
  return { ...auth, actionRbac: true, actionPolicy: expression,
    scopes: [{ ...auth.scopes[0], permissions: legacy }] };
}

function selectBranch(expression, req) {
  const body = req.body || {};
  if (req.baseUrl === '/api/fulfillment' && expression === 'SHIPMENTS:RECHECK+SHIPMENTS:BULK_RECHECK') {
    return expression + '+SHIPMENTS:LIST';
  }
  if (expression.startsWith('SHIPMENTS:RECHECK|VENDOR_REFUNDS:')) {
    if (body.refundReview === undefined) return 'SHIPMENTS:RECHECK';
    const read = 'VENDOR_REFUNDS:READ+FINANCE_SNAPSHOTS:READ_COST';
    return body.refundReview?.adjustment === undefined ? read : read + '+VENDOR_REFUNDS:ADJUST';
  }
  if (expression === 'ORDERS:RECOVER_VENDOR_MATCH' && body.shipped) {
    return expression + '+FINANCE_SNAPSHOTS:READ+FINANCE_SNAPSHOTS:READ_COST';
  }
  if (expression.startsWith('EXTENSION_COMMANDS:IMPORT_')) {
    const action = 'EXTENSION_COMMANDS:' + body.type;
    if (!expression.split('|').includes(action)) forbidden();
    return action;
  }
  if (expression.startsWith('FINANCE_IMPORTS:READ_TRANSACTIONS|')) {
    const action = 'FINANCE_IMPORTS:READ_' + String(req.params.sourceType).toUpperCase();
    if (!expression.split('|').includes(action)) forbidden();
    return action;
  }
  if (expression === 'DESIGN:UPLOAD_ASSET|DESIGN:UPLOAD_IDEA_REFERENCE') {
    return req.query?.purpose === 'IDEA_REFERENCE' ? 'DESIGN:UPLOAD_IDEA_REFERENCE' : 'DESIGN:UPLOAD_ASSET';
  }
  if (expression === 'PRODUCTION:PASS_QC|PRODUCTION:REJECT_QC') {
    const decisions = Array.isArray(body.fileDecisions) ? body.fileDecisions : [body];
    if (!decisions.length) forbidden();
    return [...new Set(decisions.map(file => {
      const decision = String(file?.decision).trim().toUpperCase();
      if (decision === 'PASSED') return 'PRODUCTION:PASS_QC';
      if (decision === 'REJECTED') return 'PRODUCTION:REJECT_QC';
      return forbidden();
    }))].join('+');
  }
  if (expression === 'VENDOR_SUBMISSIONS:SIMULATE|VENDOR_SUBMISSIONS:SUBMIT') {
    return body.dryRun === undefined || String(body.dryRun).toLowerCase() === 'true'
      ? 'VENDOR_SUBMISSIONS:SIMULATE' : 'VENDOR_SUBMISSIONS:SUBMIT';
  }
  if (expression === 'VENDOR_SUBMISSIONS:RETRY' && String(body.resend).toLowerCase() === 'true') {
    return expression + '+VENDOR_SUBMISSIONS:SUBMIT';
  }
  if ((expression === 'CUSTOMERS:ADD_NOTE' && body.careStatus !== undefined)
    || (expression === 'CUSTOMERS:UPDATE_CARE_STATUS' && body.note !== undefined)) {
    return 'CUSTOMERS:ADD_NOTE+CUSTOMERS:UPDATE_CARE_STATUS';
  }
  if (expression.startsWith('REPORTS:EXPORT+')) {
    return expression + '+REPORTS:READ_PROFIT+' + (canAction(req.auth, 'REPORTS:READ_DAILY_PROFIT', { scopeType: 'global' })
      ? 'REPORTS:READ_DAILY_PROFIT' : 'REPORTS:READ_DAILY');
  }
  if (expression === 'ROLES:UPDATE_METADATA' || expression === 'ROLES:CREATE') {
    if (body.permissionIds !== undefined && (expression !== 'ROLES:CREATE' || body.permissionIds?.length)) {
      return expression + '+ROLES:GRANT_PERMISSION' + (expression === 'ROLES:CREATE' ? '' : '+ROLES:REVOKE_PERMISSION');
    }
  }
  if (expression.includes('ACCESS_ASSIGNMENTS:REPLACE_GLOBAL')) {
    return expression + '+ACCESS_ASSIGNMENTS:GRANT+ACCESS_ASSIGNMENTS:REVOKE';
  }
  if (expression === 'ACCESS_ASSIGNMENTS:UPDATE') {
    if (Object.keys(body).some(k => !['validFrom', 'validUntil'].includes(k))) {
      return expression + '+ACCESS_ASSIGNMENTS:GRANT+ACCESS_ASSIGNMENTS:REVOKE';
    }
  }
  return expression;
}

function servicePermissions(branch, legacy) {
  const [code] = branch;
  if (branch.includes('SHIPMENTS:LIST') && legacy.includes('SHIPMENTS:WRITE')) return ['SHIPMENTS:READ', ...legacy];
  if (code === 'VENDOR_REFUNDS:READ') return ['SHIPMENTS:WRITE', 'FINANCE:WRITE'];
  if (code === 'FULFILLMENT:LIST') return [branch.includes('SHIPMENTS:LIST') ? 'SHIPMENTS:READ' : 'VENDOR_SUBMISSIONS:READ'];
  if (code.startsWith('WORK_SCORES:') && !legacy.length) return [code.endsWith('_SELF') ? 'DESIGN:WORK' : 'WORK_SCORES:READ'];
  if (code === 'DESIGN:UPLOAD_IDEA_REFERENCE') return ['DESIGN:IDEA_REQUEST'];
  if (code === 'HR_LEAVE:CANCEL_SELF') return ['HR_LEAVE:WRITE'];
  if (code === 'HR_LEAVE:CANCEL') return ['HR_LEAVE:APPROVE'];
  if (code === 'DASHBOARD:READ_ORDERS') return ['ORDERS:READ'];
  if (code === 'DASHBOARD:READ_LISTINGS') return ['CATALOG:READ'];
  if (code.startsWith('DASHBOARD:') || code === 'REVENUE_TARGETS:READ') return ['REPORTS:READ'];
  if (['EXTENSION_COMMANDS:IMPORT_ADS_SPEND', 'EXTENSION_COMMANDS:IMPORT_TRANSACTIONS',
    'EXTENSION_COMMANDS:IMPORT_SETTLEMENTS'].includes(code)) return ['FINANCE:WRITE'];
  return legacy;
}

function applyActionPolicy(req) {
  if (!actionRbacEnabled()) return;
  // The vendor-webhooks alias dispatches into shipment.router with the prefix restored.
  const base = req.baseUrl === '/api/vendor-webhooks' ? '/api' : req.baseUrl;
  const path = (base + req.route?.path).replace(/\/$/, '');
  const method = req.method === 'HEAD' ? 'GET' : req.method;
  const route = routes[method + ' ' + path];
  if (!route) forbidden();
  const [expression, aliases] = route;
  const legacy = aliases ? aliases.split('+') : [];
  if (req.auth.tokenType === 'EXTENSION') {
    req.auth = machineContext(req.auth, path, expression, legacy);
    return;
  }
  if (expression === '@SELF') {
    req.auth = { ...req.auth, actionRbac: true };
    return;
  }
  const policy = selectBranch(expression, req);
  req.auth = projectAction(req.auth, policy, branch => servicePermissions(branch, legacy));
  if (path === '/api/auth/extension-tokens') {
    const shopId = method === 'GET' ? req.query?.shopId : req.body?.shopId;
    if (!shopId || !canAction(req.auth, policy, { scopeType: 'shop', scopeId: shopId })) forbidden();
    if (method === 'POST' && Array.isArray(req.body.capabilities)) {
      assertCapabilityGrants(req.auth, shopId, req.body.capabilities);
    }
  }
}

function assertCapabilityGrants(auth, shopId, capabilities) {
  for (const purpose of capabilities) {
    const type = Object.keys(purposes).find(key => purposes[key] === purpose);
    const command = type === 'SYNC_LISTING_IMAGES' ? 'LISTING_IMAGE_SYNC:CREATE' : 'EXTENSION_COMMANDS:' + type;
    if (!type || !canAction(auth, command, { scopeType: 'shop', scopeId: String(shopId) })) forbidden();
  }
}

module.exports = { applyActionPolicy, extensionAllows, extensionCapabilities, assertCapabilityGrants };
