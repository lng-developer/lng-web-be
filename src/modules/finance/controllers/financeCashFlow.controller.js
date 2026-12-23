const httpStatus = require('../../../shared/constants/httpStatus');
const cashFlowService = require('../services/financeCashFlow.service');
const forecastService = require('../services/financeForecast.service');
const conflicts = require('../services/financeRefundConflict.service');
const { listCashFlowQuerySchema, forecastQuerySchema, historySchema, previewSchema, resolveSchema } = require('../validators/financeCashFlow.validator');
const { assertValid } = require('./requestValidation');

async function list(req, res) {
  const query = assertValid(listCashFlowQuerySchema, req.query);
  const data = await cashFlowService.getCashFlow(query, {
    ...req.auth,
    source: 'HTTP',
    auditContext: { requestId: req.id || null, ipAddress: req.ip || null, userAgent: req.get('user-agent') || null },
  });
  res.status(httpStatus.OK).json({ success: true, data });
}

async function forecast(req, res) {
  const query = assertValid(forecastQuerySchema, req.query);
  const data = await forecastService.getForecast(query, req.auth);
  res.status(httpStatus.OK).json({ success: true, data });
}

async function refundConflict(req, res) {
  const data = await conflicts.preview(assertValid(previewSchema, req.query), req.auth);
  res.status(httpStatus.OK).json({ success: true, data });
}

async function conflictHistory(req, res) {
  const data = await conflicts.history(assertValid(historySchema, req.query), req.auth);
  res.status(httpStatus.OK).json({ success: true, data });
}

async function resolveConflict(req, res) {
  const data = await conflicts.resolve(assertValid(resolveSchema, req.body), req.auth);
  res.status(httpStatus.OK).json({ success: true, data });
}

module.exports = { list, forecast, refundConflict, conflictHistory, resolveConflict };
