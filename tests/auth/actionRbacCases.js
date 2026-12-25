const fs = require('node:fs');
const path = require('node:path');

const rows = fs.readFileSync(path.join(__dirname, '../../docs/auth/action-rbac/routes.csv'), 'utf8')
  .trim().split(/\r?\n/).slice(1).map(row => row.split(',')).filter(row => row[3] === 'yes');

// Test inputs are derived from the reviewed contract, independently of the runtime route table.
function cases(shopId, accountId) {
  const result = [];
  for (const [, method, route, , , , expression] of rows) {
    for (const branch of expression.split('|')) {
      const grants = branch.split('+');
      const body = {};
      const params = {};
      const query = {};
      if (branch.startsWith('FINANCE_IMPORTS:READ_')) params.sourceType = branch.split('READ_')[1].toLowerCase();
      if (branch.startsWith('EXTENSION_COMMANDS:') && expression.includes('|')) body.type = branch.split(':')[1];
      if (branch.startsWith('VENDOR_REFUNDS:READ')) {
        body.refundReview = grants.includes('VENDOR_REFUNDS:ADJUST') ? { adjustment: {} } : {};
      }
      if (branch === 'DESIGN:UPLOAD_IDEA_REFERENCE') query.purpose = 'IDEA_REFERENCE';
      if (branch === 'PRODUCTION:PASS_QC') body.decision = 'PASSED';
      if (branch === 'PRODUCTION:REJECT_QC') body.decision = 'REJECTED';
      if (branch === 'VENDOR_SUBMISSIONS:SUBMIT') body.dryRun = false;
      if (branch === 'ACCESS_ASSIGNMENTS:GRANT') body.accountId = accountId;
      if (grants.includes('ACCESS_ASSIGNMENTS:REPLACE_GLOBAL')) {
        grants.push('ACCESS_ASSIGNMENTS:GRANT', 'ACCESS_ASSIGNMENTS:REVOKE');
      }
      if (branch.startsWith('REPORTS:EXPORT+')) grants.push('REPORTS:READ_PROFIT', 'REPORTS:READ_DAILY');
      if (route === '/api/fulfillment/tracking-recheck-jobs' && method === 'POST') grants.push('SHIPMENTS:LIST');
      if (route === '/api/auth/extension-tokens') {
        if (method === 'GET') query.shopId = shopId;
        else {
          body.shopId = shopId;
          body.capabilities = ['ORDERS'];
          grants.push('EXTENSION_COMMANDS:IMPORT_NEW_ORDERS');
        }
      }
      result.push({ method, route, body, params, query, grants, expression });
    }
  }
  return result;
}

module.exports = { cases };
