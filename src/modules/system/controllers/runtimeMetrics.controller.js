const auth = require('../../auth/public');
const AppError = require('../../../shared/errors/appError');
const httpStatus = require('../../../shared/constants/httpStatus');
const errorCodes = require('../../../shared/constants/errorCodes');
const { readSnapshots } = require('../../../config/systemMetricsSnapshots');
const { toRuntimeMetricsDto } = require('../dtos/runtimeMetrics.dto');

async function getRuntimeMetrics(req, res) {
  if (!auth.isGlobalAdmin(req.auth)) {
    throw new AppError('Forbidden', httpStatus.FORBIDDEN, true, errorCodes.AUTHORIZATION_ERROR);
  }
  res.set('Cache-Control', 'private, no-store');
  res.status(httpStatus.OK).json({ success: true, data: toRuntimeMetricsDto(await readSnapshots()) });
}

module.exports = { getRuntimeMetrics };
