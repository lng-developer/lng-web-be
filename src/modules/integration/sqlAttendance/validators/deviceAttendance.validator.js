const crypto = require('crypto');
const AppError = require('../../../../shared/errors/appError');
const errorCodes = require('../../../../shared/constants/errorCodes');
const httpStatus = require('../../../../shared/constants/httpStatus');

function authenticateDevice(req, _res, next) {
  const expected = process.env.DEVICE_ATTENDANCE_TOKEN || '';
  const supplied = req.get('x-device-token') || '';
  const expectedBytes = Buffer.from(expected);
  const suppliedBytes = Buffer.from(supplied);
  if (expectedBytes.length < 32 || expectedBytes.length !== suppliedBytes.length || !crypto.timingSafeEqual(expectedBytes, suppliedBytes)) {
    return next(new AppError('Unauthorized', httpStatus.UNAUTHORIZED, true, errorCodes.AUTHENTICATION_ERROR));
  }
  return next();
}

function validateDevicePunches(req, _res, next) {
  const punches = req.body?.punches;
  const seen = new Set();
  const now = Date.now();
  if (!Array.isArray(punches) || punches.length < 1 || punches.length > 100 || punches.some((punch) => {
    if (!punch || typeof punch.employeeCode !== 'string' || !/^J\d{1,16}$/.test(punch.employeeCode) ||
        typeof punch.occurredAt !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.000Z$/.test(punch.occurredAt)) return true;
    const date = new Date(punch.occurredAt);
    if (Number.isNaN(date.getTime()) || date.toISOString() !== punch.occurredAt ||
        date.getTime() < Date.parse('2026-12-08T17:00:00.000Z') || date.getTime() > now + 300000) return true;
    const key = `${punch.employeeCode}:${punch.occurredAt}`;
    if (seen.has(key)) return true;
    seen.add(key);
    return false;
  })) return next(new AppError('Invalid attendance punches', httpStatus.BAD_REQUEST, true, errorCodes.VALIDATION_ERROR));
  return next();
}

module.exports = { authenticateDevice, validateDevicePunches };
