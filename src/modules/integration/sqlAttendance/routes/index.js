const express = require('express');
const asyncHandler = require('../../../../middlewares/asyncHandler');
const authPublic = require('../../../auth/public');
const AppError = require('../../../../shared/errors/appError');
const httpStatus = require('../../../../shared/constants/httpStatus');
const errorCodes = require('../../../../shared/constants/errorCodes');
const controller = require('../controllers/sqlAttendance.controller');
const { validateSync } = require('../validators/sqlAttendance.validator');
const { authenticateDevice, validateDevicePunches } = require('../validators/deviceAttendance.validator');
const { validateSchedule, validateManual, validateCancel, validateLease, validateResult } = require('../validators/attendanceDeviceControl.validator');

const router = express.Router();
const requireManage = authPublic.authorizeAnyPermission('HR_INTEGRATIONS:MANAGE', 'HR_ATTENDANCE:MANAGE');
const devicePermissions = ['HR_INTEGRATIONS:MANAGE', 'HR_ATTENDANCE:MANAGE'];
function requireDeviceManage(req, _res, next) {
  if (devicePermissions.some((permission) => authPublic.canAccessScope(req.auth, permission, { scopeType: 'global', scopeId: null }))) return next();
  return next(new AppError('Forbidden', httpStatus.FORBIDDEN, true, errorCodes.AUTHORIZATION_ERROR));
}
requireDeviceManage.authorization = { mode: 'ANY_GLOBAL', permissions: devicePermissions };

router.get('/device-control', authPublic.authenticate, requireDeviceManage, asyncHandler(controller.deviceStatus));
router.put('/device-control/schedule', authPublic.authenticate, requireDeviceManage, validateSchedule, asyncHandler(controller.deviceSchedule));
router.post('/device-control/runs', authPublic.authenticate, requireDeviceManage, validateManual, asyncHandler(controller.deviceRun));
router.post('/device-control/cancel', authPublic.authenticate, requireDeviceManage, validateCancel, asyncHandler(controller.deviceCancel));
router.post('/device-control/poll', authenticateDevice, asyncHandler(controller.devicePoll));
router.post('/device-control/renew', authenticateDevice, validateLease, asyncHandler(controller.deviceRenew));
router.post('/device-control/finish', authenticateDevice, validateResult, asyncHandler(controller.deviceFinish));
router.post('/device-punches', authenticateDevice, validateDevicePunches, asyncHandler(controller.devicePunches));
router.post('/sync', authPublic.authenticate, requireManage, validateSync, asyncHandler(controller.sync));
router.get('/status', authPublic.authenticate, requireManage, asyncHandler(controller.status));

module.exports = router;
