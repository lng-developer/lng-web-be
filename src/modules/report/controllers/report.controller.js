const auth = require('../../auth/public');
const { toVisibleReport } = require('../dtos/visibleReport.dto');
const { pipeline } = require('node:stream/promises');
const httpStatus = require('../../../shared/constants/httpStatus');
const service = require('../services/report.service');
const {
  productSalesQuerySchema,
  baseReportQuerySchema,
  financeBySellerQuerySchema,
  financeOrderProfitabilityQuerySchema,
  financeReportQuerySchema,
  vendorPerformanceQuerySchema,
} = require('../validators/report.validator');
const { assertValid } = require('./requestValidation');

function boundedAuditText(value, maxLength) {
  const normalized = typeof value === 'string' ? value.trim() : '';
  return normalized ? normalized.slice(0, maxLength) : null;
}

function auditAuth(req) {
  return {
    ...req.auth,
    auditContext: {
      requestId: boundedAuditText(req.id, 200),
      ipAddress: boundedAuditText(req.ip, 100),
      userAgent: boundedAuditText(req.get('user-agent'), 500),
    },
  };
}

async function getFinanceDaily(req, res) {
  const query = assertValid(financeReportQuerySchema, req.query);
  res.status(httpStatus.OK).json({ success: true, data: toVisibleReport(await service.getFinanceDaily(query, auditAuth(req)), req.auth) });
}

async function getFinanceCoverage(req, res) {
  const query = assertValid(financeReportQuerySchema, req.query);
  res.status(httpStatus.OK).json({ success: true, data: toVisibleReport(await service.getFinanceCoverage(query, auditAuth(req)), req.auth) });
}

async function getFilterOptions(req, res) {
  res.status(httpStatus.OK).json({ success: true, data: toVisibleReport(await service.getFilterOptions(req.auth), req.auth) });
}

async function getProductSales(req, res) {
  const query = assertValid(productSalesQuerySchema, req.query);
  res.status(httpStatus.OK).json({ success: true, data: toVisibleReport(await service.getProductSales(query, req.auth), req.auth) });
}

async function getBuyerInsights(req, res) {
  const query = assertValid(baseReportQuerySchema, req.query);
  res.status(httpStatus.OK).json({ success: true, data: toVisibleReport(await service.getBuyerInsights(query, req.auth), req.auth) });
}

async function getAdsChannelPerformance(req, res) {
  const query = assertValid(baseReportQuerySchema, req.query);
  res
    .status(httpStatus.OK)
    .json({ success: true, data: toVisibleReport(await service.getAdsChannelPerformance(query, auditAuth(req)), req.auth) });
}

async function getAdsSellerAttribution(req, res) {
  const query = assertValid(baseReportQuerySchema, req.query);
  res.status(httpStatus.OK).json({ success: true, data: toVisibleReport(await service.getAdsSellerAttribution(query, auditAuth(req)), req.auth) });
}

async function getAdsDaily(req, res) {
  const query = assertValid(baseReportQuerySchema, req.query);
  res.status(httpStatus.OK).json({ success: true, data: toVisibleReport(await service.getAdsDaily(query, auditAuth(req)), req.auth) });
}

async function getAdsSellerDaily(req, res) {
  const query = assertValid(baseReportQuerySchema, req.query);
  res.status(httpStatus.OK).json({ success: true, data: toVisibleReport(await service.getAdsSellerDaily(query, auditAuth(req)), req.auth) });
}

async function getFinanceDailyProfit(req, res) {
  const query = assertValid(financeReportQuerySchema, req.query);
  res.status(httpStatus.OK).json({ success: true, data: toVisibleReport(await service.getFinanceDailyProfit(query, auditAuth(req)), req.auth) });
}

async function getFinanceOrderProfitability(req, res) {
  const { format, ...query } = assertValid(financeOrderProfitabilityQuerySchema, req.query);
  if (req.batchSearch) query.batchSearch = req.batchSearch;
  if (format === 'csv') {
    delete query.page;
    delete query.limit;
    const reader = auditAuth(req);
    const access = reader.actionRbac
      ? auth.projectAction(reader, 'REPORTS:READ_ORDER_PROFIT+REPORTS:EXPORT+REPORTS:READ_PROFIT', ['REPORTS:READ'])
      : reader;
    const chunks = await service.exportOrderCostCsv(query, { ...reader, ...access });
    res.status(httpStatus.OK)
      .set('Content-Type', 'text/csv; charset=utf-8')
      .set('Content-Disposition', 'attachment; filename="order-cost.csv"')
      .set('Cache-Control', 'private, no-store');
    return pipeline(chunks, res);
  }
  res
    .status(httpStatus.OK)
    .json({ success: true, data: toVisibleReport(await service.getFinanceOrderProfitability(query, auditAuth(req)), req.auth) });
}

async function getFinanceBySeller(req, res) {
  const query = assertValid(financeBySellerQuerySchema, req.query);
  res.status(httpStatus.OK).json({ success: true, data: toVisibleReport(await service.getFinanceBySeller(query, auditAuth(req)), req.auth) });
}

async function getFinanceSellerDaily(req, res) {
  const query = assertValid(financeReportQuerySchema, req.query);
  res.status(httpStatus.OK).json({ success: true, data: toVisibleReport(await service.getFinanceSellerDaily(query, auditAuth(req)), req.auth) });
}

async function getFinanceByTeam(req, res) {
  const query = assertValid(financeReportQuerySchema, req.query);
  res.status(httpStatus.OK).json({ success: true, data: toVisibleReport(await service.getFinanceByTeam(query, auditAuth(req)), req.auth) });
}

async function getVendorPerformance(req, res) {
  const query = assertValid(vendorPerformanceQuerySchema, req.query);
  res.status(httpStatus.OK).json({ success: true, data: toVisibleReport(await service.getVendorPerformance(query, req.auth), req.auth) });
}

async function getOperationsOverview(req, res) {
  const query = assertValid(baseReportQuerySchema, req.query);
  res.status(httpStatus.OK).json({ success: true, data: toVisibleReport(await service.getOperationsOverview(query, req.auth), req.auth) });
}

async function exportReportCsv(req, res) {
  const query = assertValid(financeReportQuerySchema, req.query);
  const csv = await service.exportReportCsv(query, auditAuth(req));
  res
    .status(httpStatus.OK)
    .set('Content-Type', 'text/csv; charset=utf-8')
    .set('Content-Disposition', 'attachment; filename="reports.csv"')
    .send(csv);
}

module.exports = {
  getProductSales,
  exportReportCsv,
  getAdsChannelPerformance,
  getAdsDaily,
  getAdsSellerAttribution,
  getAdsSellerDaily,
  getBuyerInsights,
  getFinanceBySeller,
  getFinanceCoverage,
  getFinanceSellerDaily,
  getFinanceByTeam,
  getFinanceDaily,
  getFinanceDailyProfit,
  getFinanceOrderProfitability,
  getFilterOptions,
  getOperationsOverview,
  getVendorPerformance,
};
