const AppError = require('../../../shared/errors/appError');
const errorCodes = require('../../../shared/constants/errorCodes');
const httpStatus = require('../../../shared/constants/httpStatus');
const auditPublic = require('../../audit/public');
const { financePermissions } = require('../constants/finance.constants');
const financeAccess = require('./financeAccess.service');
const repository = require('../repositories/financeImport.repository');
const statements = require('../repositories/amazonStatement.repository');
const { summarizeSettlementOrders } = require('./settlementOrderReconciliation.service');
const {
  toSettlementDetailDto,
  toSettlementListDto,
} = require('../dtos/financeSettlement.dto');

function forbidden() {
  return new AppError('Forbidden', httpStatus.FORBIDDEN, true, errorCodes.AUTHORIZATION_ERROR);
}

function notFound() {
  return new AppError('Settlement not found', httpStatus.NOT_FOUND, true, errorCodes.RESOURCE_NOT_FOUND);
}

function assertSettlementAccess(settlement, query = {}) {
  if (Array.isArray(query.shopIds) && !query.shopIds.includes(String(settlement.shopId))) {
    throw notFound();
  }
}

async function saveOpenStatement(statement, auth = {}) {
  const shops = auth.scopes?.filter(scope => scope.scopeType === 'shop' && scope.scopeId) || [];
  if (auth.tokenType !== 'EXTENSION' || shops.length !== 1) throw forbidden();
  const shopId = String(shops[0].scopeId);
  const allowed = financeAccess.accessibleShopIds(auth, financePermissions.WRITE);
  if (allowed && !allowed.includes(shopId)) throw forbidden();
  return { updated: await statements.save(shopId, statement) };
}

function statementBreakdown(item, components) {
  if (!components?.length || item.salesChannelCode !== 'AMAZON') return null;
  const payout = item.totalAmount ?? item.netSettlementAmount;
  const values = { beginningBalance: null, sales: 0, refunds: 0, expenses: 0, others: 0, payout };
  for (const { transactionType, amountType, amountDescription, amount } of components) {
    if (transactionType === 'Refund') values.refunds += amount;
    else if (transactionType === 'Order' && ['ItemPrice', 'ItemWithheldTax'].includes(amountType)) values.sales += amount;
    // Amazon includes chargeback commission credits in sales and the disputed amount in expenses.
    else if (transactionType === 'Chargeback Refund' && amountType === 'ItemFees') values.sales += amount;
    else if (['ServiceFee', 'AmazonFees', 'Chargeback Refund'].includes(transactionType)
      || (transactionType === 'Order' && ['ItemFees', 'Promotion'].includes(amountType))
      || (transactionType === 'other-transaction' && amountDescription === 'Subscription Fee')) values.expenses += amount;
    else values.others += amount;
  }
  // V2 has no opening balance field. Never disguise missing ledger lines as a carryover.
  if (values.sales + values.refunds + values.expenses + values.others === payout) values.beginningBalance = 0;
  return values;
}

async function listSettlements(query = {}, authContext = {}) {
  const scopedQuery = financeAccess.settlementScopedQuery(query, authContext, financePermissions.READ) || query;
  if (Array.isArray(scopedQuery.shopIds) && !scopedQuery.shopIds.length) throw forbidden();
  if (scopedQuery.shopId && scopedQuery.shopIds && !scopedQuery.shopIds.includes(String(scopedQuery.shopId))) throw forbidden();
  const scope = scopedQuery.shopId ? { ...scopedQuery, shopIds: [scopedQuery.shopId] } : scopedQuery;
  const [page, openStatements] = await Promise.all([
    repository.listSettlements(scope),
    scope.includeOpen ? statements.listCurrent(scope) : [],
  ]);
  const items = page.items.map(({ components, ...item }) => ({ ...item, statement: statementBreakdown(item, components) }));
  return toSettlementListDto({ ...page, items, openStatements });
}

async function getSettlementOrderReconciliation(settlementId, query = {}, authContext = {}) {
  const scopedQuery = financeAccess.settlementScopedQuery({}, authContext, financePermissions.READ);
  if (Array.isArray(scopedQuery.shopIds) && !scopedQuery.shopIds.length) throw forbidden();
  const settlement = await repository.getSettlement(settlementId);
  if (!settlement) throw notFound();
  assertSettlementAccess(settlement, scopedQuery);
  return summarizeSettlementOrders(await repository.loadSettlementOrderEvidence(settlement), settlement, query);
}

async function getSettlement(settlementId, query = {}, authContext = {}) {
  const scopedQuery = financeAccess.settlementScopedQuery(query, authContext, financePermissions.READ) || query;
  if (Array.isArray(scopedQuery.shopIds) && !scopedQuery.shopIds.length) throw forbidden();
  const settlement = await repository.getSettlement(settlementId);
  if (!settlement) throw notFound();
  assertSettlementAccess(settlement, scopedQuery);
  const ledger = await repository.listSettlementLedgerLines({
    ...scopedQuery,
    shopIds: authContext.actionRbac ? [String(settlement.shopId)] : undefined,
    currency: settlement.currency,
    settlementId: settlement.settlementId,
    shopId: settlement.shopId,
    salesChannelCode: settlement.salesChannelCode,
    marketplaceCode: settlement.marketplaceCode,
  });
  return toSettlementDetailDto({ settlement, ledger });
}

async function reconcileSettlement(settlementId, input, authContext = {}, httpContext = {}) {
  if (!authContext.accountId || authContext.tokenType === 'EXTENSION') throw forbidden();
  const scopedQuery = financeAccess.settlementScopedQuery({}, authContext, financePermissions.WRITE) || {};
  if (Array.isArray(scopedQuery.shopIds) && !scopedQuery.shopIds.length) throw forbidden();
  const settlement = await repository.getSettlement(settlementId);
  if (!settlement) throw notFound();
  assertSettlementAccess(settlement, scopedQuery);
  const ledger = await repository.listSettlementLedgerLines({
    currency: settlement.currency,
    settlementId: settlement.settlementId,
    shopId: settlement.shopId,
    salesChannelCode: settlement.salesChannelCode,
    marketplaceCode: settlement.marketplaceCode,
  });
  const summary = ledger.summary || {};
  const payout = settlement.totalAmount ?? settlement.netSettlementAmount ?? 0;
  const variance = payout - (summary.netAmount || 0);
  const unlinkedCount = summary.unlinkedCount ?? Math.max((summary.lineCount || 0) - (summary.linkedCount || 0), 0);
  if (input.status === 'RECONCILED' && (!summary.lineCount || payout <= 0 || variance !== 0 || unlinkedCount)) {
    throw new AppError('Settlement has unresolved variance or unlinked rows', httpStatus.CONFLICT, true, errorCodes.CONFLICT_ERROR);
  }
  const reconciliation = {
    reconciliationStatus: input.status,
    reconciliationNote: input.note || null,
    reconciledAt: new Date(),
    reconciledByAccountId: authContext.accountId || null,
  };
  const updated = await repository.updateSettlementReconciliation(settlementId, reconciliation);
  await auditPublic.record({ actorType: 'ACCOUNT', actorAccountId: authContext.accountId || null, actorSnapshot: {}, action: `FINANCE_SETTLEMENT_${input.status}`, entityType: 'MARKETPLACE_SETTLEMENT', entityId: String(settlementId), scopeType: 'SHOP', scopeId: String(settlement.shopId), outcome: 'SUCCEEDED', source: 'HTTP', requestId: httpContext.requestId || null, ipAddress: httpContext.ipAddress || null, userAgent: httpContext.userAgent || null, changes: null, metadata: { settlementId: settlement.settlementId, variance, unlinkedCount }, deduplicationKey: `finance-settlement:${settlementId}:${input.status}` }, {});
  return toSettlementDetailDto({ settlement: updated, ledger });
}

module.exports = { saveOpenStatement, getSettlement, getSettlementOrderReconciliation, listSettlements, reconcileSettlement };

