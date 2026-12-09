const express = require('express');
const asyncHandler = require('../../../../middlewares/asyncHandler');
const authPublic = require('../../../auth/public');
const controller = require('../controllers/sqlAttendance.controller');
const { validateSync } = require('../validators/sqlAttendance.validator');
const { authenticateDevice, validateDevicePunches } = require('../validators/deviceAttendance.validator');

const router = express.Router();
const requireManage = authPublic.authorizeAnyPermission('HR_INTEGRATIONS:MANAGE', 'HR_ATTENDANCE:MANAGE');

router.post('/device-punches', authenticateDevice, validateDevicePunches, asyncHandler(controller.devicePunches));
router.post('/sync', authPublic.authenticate, requireManage, validateSync, asyncHandler(controller.sync));
router.get('/status', authPublic.authenticate, requireManage, asyncHandler(controller.status));

module.exports = router;
