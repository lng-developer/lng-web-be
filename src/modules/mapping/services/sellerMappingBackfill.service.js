const { randomUUID } = require('node:crypto');
const logger = require('../../../shared/utils/logger');
const backfills = require('../repositories/sellerMappingBackfill.repository');
const rules = require('../repositories/mappingSkuNormalizeRule.repository');
const { recordStatuses } = require('../constants/mappingRule.constants');
const { applySkuNormalizeRules } = require('./skuNormalization.helpers');
const { isAmazonAdsSellerRule, isOrderRuleEffective, isSellerRule, ordersEffectiveInstant } = require('./sellerMapping.helpers');

const PAGE_SIZE = 50;
const POLL_MS = 5000;
const LEASE_MS = 120000;
const RETRY_MS = 30000;
const MAX_FAILURES = 5;

function id(document) {
  return String(document._id);
}

function seller(sku) {
  return String(sku || '').trim().split('-').find(Boolean)?.toUpperCase() || '';
}

function resolveSeller(sources, applicable, rule, selectors) {
  for (const source of new Set(sources)) {
    const normalized = applySkuNormalizeRules(source, applicable, selectors);
    if (normalized.appliedRuleIds.includes(id(rule))) return seller(normalized.canonicalSku);
    if (applicable.some((candidate) => (candidate.asin || (selectors.amazonAds && candidate.amazonAdsCampaignId))
      && normalized.appliedRuleIds.includes(id(candidate)))) return null;
  }
  return null;
}

function candidateQuery(rule, phase, job) {
  return {
    scope: {
      shopId: rule.shopId,
      salesChannelCode: rule.salesChannelCode,
      marketplaceCode: rule.marketplaceCode,
    },
    sourceCodes: rule.appliesWhenValues,
    asin: rule.asin,
    ...(phase === 'ADS' ? { campaignId: rule.amazonAdsCampaignId } : {}),
    from: phase === 'ORDERS'
      ? ordersEffectiveInstant(rule.ordersEffectiveFrom)
      : new Date(rule.amazonAdsEffectiveFrom),
    afterId: job?.cursor,
    jobId: job ? id(job) : undefined,
    limit: PAGE_SIZE,
  };
}

function contextualRules(activationRule) {
  const cache = new Map();
  return (row) => {
    const context = {
      shopId: row.shopId,
      salesChannelCode: row.salesChannelCode,
      marketplaceCode: row.marketplaceCode,
    };
    const key = JSON.stringify(Object.values(context));
    if (!cache.has(key)) {
      const mapping = require('./mappingRule.service');
      cache.set(key, mapping.listActiveSkuNormalizeRulesForContext(context, { includeRule: activationRule }));
    }
    return cache.get(key);
  };
}

async function planOrders(rows, rule, getRules, job) {
  const finance = require('../../finance/public');
  const snapshots = new Map((await finance.listSnapshotsByOrderItemIds(rows.map(id)))
    .map((snapshot) => [snapshot.orderItemId, snapshot]));
  const changes = [];
  for (const row of rows) {
    const originalSku = row.externalData?.originalSku || row.externalData?.skuNormalization?.originalSku || row.sku;
    const applicable = (await getRules(row)).filter((candidate) => (
      isSellerRule(candidate) && isOrderRuleEffective(candidate, row.orderedAt)
    ));
    const resumed = job && String(row.externalData?.sellerMapping?.jobId) === id(job);
    const nextSeller = resumed ? seller(row.sku)
      : resolveSeller([originalSku, row.sku], applicable, rule, { asin: row.asin });
    if (!nextSeller) continue;
    const nextSku = seller(row.sku) === nextSeller ? row.sku : row.sku.replace(/^(\s*-*)[^-]+/, `$1${nextSeller}`);
    const snapshot = snapshots.get(id(row));
    const updateOrder = resumed || nextSku !== row.sku;
    const recalculate = nextSku !== row.sku || snapshot?.seller?.employeeCode !== nextSeller;
    changes.push({ row, originalSku, nextSku, updateOrder, recalculate, resumed });
  }
  return changes;
}

async function planAds(rows, rule, getRules, job) {
  const changes = [];
  for (const row of rows) {
    const resumed = job && String(row.sellerMappingBackfill?.jobId) === id(job);
    if (resumed) {
      changes.push({ row, nextSeller: row.sellerEmployeeCode, resumed });
      continue;
    }
    const day = new Date(row.reportDate).toISOString().slice(0, 10);
    const applicable = (await getRules(row)).filter((candidate) => (
      candidate.amazonAdsEffectiveFrom && candidate.amazonAdsEffectiveFrom <= day && isAmazonAdsSellerRule(candidate)
    ));
    const nextSeller = resolveSeller([row.originalSellerEmployeeCode, row.sellerEmployeeCode], applicable, rule, {
      amazonAds: true,
      campaignId: row.campaignId,
      campaignName: row.campaignName,
    });
    if (nextSeller && nextSeller !== row.sellerEmployeeCode) {
      changes.push({ row, nextSeller, resumed: false });
    }
  }
  return changes;
}

async function readPage(query, phase) {
  if (phase === 'ORDERS') return require('../../order/public').pageSellerBackfillItems(query);
  return require('../../finance/public').pageSellerBackfillAds(query);
}

async function summarize(rule, { includeAdsSpend } = {}) {
  const result = { orders: 0, finance: 0, ads: 0, adsSpendByCurrency: [] };
  const spend = new Map();
  const getRules = contextualRules(rule);
  const phases = rule.amazonAdsEffectiveFrom ? ['ORDERS', 'ADS'] : ['ORDERS'];
  for (const phase of phases) {
    const query = candidateQuery(rule, phase);
    for (;;) {
      const rows = await readPage(query, phase);
      if (!rows.length) break;
      if (phase === 'ORDERS') {
        const changes = await planOrders(rows, rule, getRules);
        result.orders += changes.filter((change) => change.updateOrder).length;
        result.finance += changes.filter((change) => change.recalculate).length;
      } else {
        const changes = await planAds(rows, rule, getRules);
        result.ads += changes.length;
        if (includeAdsSpend) {
          for (const { row } of changes) {
            spend.set(row.currency, (spend.get(row.currency) || 0) + (row.spendAmount || 0));
          }
        }
      }
      query.afterId = rows.at(-1)._id;
      if (rows.length < PAGE_SIZE) break;
    }
  }
  result.adsSpendByCurrency = [...spend].map(([currency, amount]) => ({ currency, spend: amount / 100 }));
  return result;
}

async function processOrders(rows, rule, query, job, getRules, renew) {
  const order = require('../../order/public');
  const finance = require('../../finance/public');
  const counts = { ordersProcessed: 0, financeProcessed: 0 };
  for (const change of await planOrders(rows, rule, getRules, job)) {
    if (!change.updateOrder && !change.recalculate) continue;
    await renew();
    if (change.updateOrder) {
      const applied = await order.applySellerBackfillSku({
        orderItemId: id(change.row),
        expectedSku: change.row.sku,
        nextSku: change.nextSku,
        originalSku: change.originalSku,
        sourceSeller: seller(change.row.sku),
        ruleId: id(rule),
        jobId: id(job),
        from: query.from,
        scope: query.scope,
        asin: query.asin,
      });
      if (!applied) throw new Error('Order item changed during seller backfill');
      counts.ordersProcessed += 1;
    }
    if (change.recalculate) {
      await finance.recalculateOrderItem(id(change.row), { system: true });
    }
    if (change.recalculate || change.resumed) counts.financeProcessed += 1;
  }
  return counts;
}

async function processAds(rows, rule, query, job, getRules, renew) {
  const finance = require('../../finance/public');
  let adsProcessed = 0;
  for (const { row, nextSeller, resumed } of await planAds(rows, rule, getRules, job)) {
    await renew();
    if (!resumed && !await finance.applySellerBackfillAds({
      id: id(row),
      expectedSeller: row.sellerEmployeeCode,
      nextSeller,
      from: query.from,
      scope: query.scope,
      campaignId: query.campaignId,
      campaignName: query.asin && !query.campaignId ? row.campaignName : undefined,
      ruleId: id(rule),
      jobId: id(job),
    })) {
      throw new Error('Ads row changed during seller backfill');
    }
    adsProcessed += 1;
  }
  return { adsProcessed };
}

async function processClaim(job) {
  async function renew() {
    const result = await backfills.updateClaim(job, { $set: { availableAt: new Date(Date.now() + LEASE_MS) } });
    if (!result.matchedCount) throw new Error('Seller backfill lease lost');
  }
  try {
    const rule = await rules.findById(job.ruleId);
    if (rule?.status !== recordStatuses.ACTIVE || +rule.updatedAt !== +job.ruleRevision) {
      await backfills.updateClaim(job, { $set: { status: 'CANCELLED' } });
      return;
    }
    const query = candidateQuery(rule, job.phase, job);
    const rows = await readPage(query, job.phase);
    const getRules = contextualRules(rule);
    const counts = job.phase === 'ORDERS'
      ? await processOrders(rows, rule, query, job, getRules, renew)
      : await processAds(rows, rule, query, job, getRules, renew);
    const exhausted = rows.length < PAGE_SIZE;
    const adsNext = exhausted && job.phase === 'ORDERS' && rule.amazonAdsEffectiveFrom;
    const status = exhausted && !adsNext ? 'COMPLETED' : 'PENDING';
    await backfills.updateClaim(job, {
      $set: {
        availableAt: new Date(),
        cursor: adsNext ? null : rows.at(-1)?._id || job.cursor,
        failures: 0,
        phase: adsNext ? 'ADS' : job.phase,
        status,
      },
      $inc: counts,
      $unset: { leaseToken: 1 },
    });
  } catch (error) {
    const failures = job.failures + 1;
    await backfills.updateClaim(job, {
      $set: { availableAt: new Date(Date.now() + RETRY_MS), status: failures >= MAX_FAILURES ? 'FAILED' : 'PENDING' },
      $inc: { failures: 1 },
      $unset: { leaseToken: 1 },
    });
    logger.warn('seller_mapping_backfill_failed', { ruleId: String(job.ruleId), jobId: id(job), failures, error });
  }
}

let timer;
let processing;

async function runNextBackfill() {
  const now = new Date();
  const job = await backfills.claim(now, new Date(+now + LEASE_MS), randomUUID());
  if (!job) return false;
  await processClaim(job);
  return true;
}

function startSellerMappingBackfillScheduler() {
  if (timer) return;
  const tick = () => {
    if (processing) return;
    processing = (async () => {
      while (timer && await runNextBackfill()) { /* drain due work */ }
    })().catch((error) => logger.warn('seller_mapping_backfill_recovery_failed', { error }))
      .finally(() => { processing = null; });
  };
  timer = setInterval(tick, POLL_MS);
  timer.unref();
  tick();
}

async function stopSellerMappingBackfillScheduler() {
  clearInterval(timer);
  timer = null;
  await processing;
}

module.exports = { runNextBackfill, startSellerMappingBackfillScheduler, stopSellerMappingBackfillScheduler, summarize };
