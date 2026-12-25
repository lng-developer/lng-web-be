const mongoose = require('mongoose');
const { MongoMemoryReplSet } = require('mongodb-memory-server');
const fs = require('fs/promises');
const os = require('os');
const path = require('path');

jest.mock('../../../src/modules/auth/public', () => ({
  canAccessScope: jest.fn(),
  getCurrentAccount: jest.fn(),
}));
jest.mock('../../../src/modules/organization/public', () => ({
  listDepartmentsByIds: jest.fn().mockResolvedValue([]),
  listTeamsByIds: jest.fn().mockResolvedValue([]),
  listTeamMembers: jest.fn(),
}));
jest.mock('../../../src/modules/hr/services/scheduleResolver.service', () => ({
  resolveWorkContext: jest.fn(),
}));

const authPublic = require('../../../src/modules/auth/public');
const auditPublic = require('../../../src/modules/audit/public');
const organizationPublic = require('../../../src/modules/organization/public');
const resolver = require('../../../src/modules/hr/services/scheduleResolver.service');
const AttendanceDaily = require('../../../src/modules/hr/models/attendanceDaily.model');
const AuditEvent = require('../../../src/modules/audit/models/auditEvent.model');
const EmployeeProfile = require('../../../src/modules/hr/models/employeeProfile.model');
const LeaveBalance = require('../../../src/modules/hr/models/leaveBalance.model');
const LeaveRequest = require('../../../src/modules/hr/models/leaveRequest.model');
const Notification = require('../../../src/modules/notification/models/notification.model');
const PayrollRun = require('../../../src/modules/hr/models/payrollRun.model');
const leaveRepository = require('../../../src/modules/hr/repositories/leave.repository');
const payrollRepository = require('../../../src/modules/hr/repositories/payroll.repository');
const service = require('../../../src/modules/hr/services/leave.service');

const ids = {
  profile: new mongoose.Types.ObjectId('670000000000000000000001'),
  requester: new mongoose.Types.ObjectId('670000000000000000000002'),
  approver: new mongoose.Types.ObjectId('670000000000000000000003'),
  nextApprover: new mongoose.Types.ObjectId('670000000000000000000004'),
  department: new mongoose.Types.ObjectId('670000000000000000000005'),
  team: new mongoose.Types.ObjectId('670000000000000000000006'),
  assignment: new mongoose.Types.ObjectId('670000000000000000000007'),
  location: new mongoose.Types.ObjectId('670000000000000000000008'),
  shift: new mongoose.Types.ObjectId('670000000000000000000009'),
};

const requesterAuth = { accountId: String(ids.requester), permissions: ['HR_LEAVE:WRITE'], scopes: [] };
const approverAuth = { accountId: String(ids.approver), permissions: ['HR_LEAVE:APPROVE'], scopes: [] };

function scheduleSnapshot() {
  return {
    assignmentId: ids.assignment,
    departmentId: ids.department,
    teamId: ids.team,
    timezone: 'Asia/Ho_Chi_Minh',
    calendarStatus: 'WORKING_DAY',
    workLocation: { id: ids.location, code: 'HCM', name: 'HCM Office' },
    shift: {
      id: ids.shift,
      code: 'DAY',
      name: 'Day',
      startTime: '08:00',
      endTime: '17:00',
      breakMinutes: 60,
      graceMinutes: 5,
      durationMinutes: 540,
      isOvernight: false,
    },
    calendarOverride: null,
  };
}

function workContext(workDateKey) {
  const snapshot = scheduleSnapshot();
  return {
    status: 'WORKING_DAY',
    isWorkingDay: true,
    workDateKey,
    assignment: { id: ids.assignment },
    workLocation: { ...snapshot.workLocation, timezone: snapshot.timezone },
    shift: snapshot.shift,
    calendarOverride: null,
  };
}

async function seedProfile() {
  await EmployeeProfile.create({
    _id: ids.profile,
    accountId: ids.requester,
    employeeCode: 'T5-EMP',
    fullName: 'Task Five Employee',
    startDate: new Date('2026-01-01T00:00:00.000Z'),
    departmentId: ids.department,
    teamId: ids.team,
    status: 'ACTIVE',
  });
}

function synchronizeNextRequestReads(expectedReads = 2) {
  const originalFindRequestById = leaveRepository.findRequestById;
  let readCount = 0;
  let releaseReads;
  const readsReady = new Promise((resolve) => { releaseReads = resolve; });
  const spy = jest.spyOn(leaveRepository, 'findRequestById').mockImplementation(async (...args) => {
    const request = await originalFindRequestById(...args);
    if (readCount < expectedReads) {
      readCount += 1;
      if (readCount === expectedReads) releaseReads();
      await readsReady;
    }
    return request;
  });
  return () => spy.mockRestore();
}

async function seedRequest({
  dateKey = '2026-12-15',
  dateKeys = [dateKey],
  leaveType = 'ANNUAL',
  portion = 'FULL_DAY',
  approvalChain,
} = {}) {
  const units = portion === 'FULL_DAY' ? 2 : 1;
  return LeaveRequest.create({
    profileId: ids.profile,
    accountId: ids.requester,
    year: 2026,
    leaveType,
    attendanceStatus: ['UNPAID', 'PERSONAL_UNPAID'].includes(leaveType) ? 'UNPAID_LEAVE' : 'PAID_LEAVE',
    portion,
    startDateKey: dateKeys[0],
    endDateKey: dateKeys.at(-1),
    workingDateKeys: dateKeys,
    conflictKeys: dateKeys.flatMap((key) => (portion === 'FULL_DAY'
      ? [`${key}:MORNING`, `${key}:AFTERNOON`]
      : [`${key}:${portion}`])),
    workingDateSnapshots: dateKeys.map((key) => ({ dateKey: key, units, scheduleSnapshot: scheduleSnapshot() })),
    requestedUnits: units * dateKeys.length,
    requesterSnapshot: {
      accountId: ids.requester,
      profileId: ids.profile,
      employeeCode: 'T5-EMP',
      fullName: 'Task Five Employee',
      departmentId: ids.department,
      teamId: ids.team,
    },
    reason: 'Task 5 lifecycle proof',
    approvalChain,
  });
}

let mongo;

jest.setTimeout(120000);

describe('leave persisted lifecycle', () => {
  beforeAll(async () => {
    mongo = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
    await mongoose.connect(mongo.getUri('lng_web_be_task5_test'));
    await Promise.all([
      AttendanceDaily.init(),
      AuditEvent.init(),
      EmployeeProfile.init(),
      LeaveBalance.init(),
      LeaveRequest.init(),
      Notification.init(),
      PayrollRun.init(),
    ]);
  });

  afterAll(async () => {
    await mongoose.disconnect();
    await mongo.stop();
  });

  beforeEach(async () => {
    jest.useFakeTimers({
      now: new Date('2026-12-14T00:00:00.000Z'),
      doNotFake: [
        'hrtime', 'nextTick', 'performance', 'queueMicrotask',
        'setImmediate', 'clearImmediate', 'setInterval', 'clearInterval', 'setTimeout', 'clearTimeout',
      ],
    });
    await Promise.all([
      AttendanceDaily.deleteMany({}),
      AuditEvent.deleteMany({}),
      EmployeeProfile.deleteMany({}),
      LeaveBalance.deleteMany({}),
      LeaveRequest.deleteMany({}),
      Notification.deleteMany({}),
      PayrollRun.deleteMany({}),
    ]);
    jest.clearAllMocks();
    authPublic.canAccessScope.mockReturnValue(false);
    authPublic.getCurrentAccount.mockResolvedValue({ account: { email: 'task-five.approver@lng.co' } });
    organizationPublic.listTeamMembers.mockResolvedValue({ leaders: [], members: [] });
    resolver.resolveWorkContext.mockImplementation(async ({ workDateKey }) => workContext(workDateKey));
    await seedProfile();
  });

  afterEach(() => jest.useRealTimers());

  test('reviews each elapsed session and approves only the eligible half-day with a reason', async () => {
    const days = ['2026-12-15', '2026-12-16'];
    const request = await seedRequest({ dateKeys: days });
    const requestId = String(request._id);
    await LeaveBalance.create({ profileId: ids.profile, year: 2026, leaveType: 'ANNUAL', entitledUnits: 24 });
    await AttendanceDaily.create(days.map((workDateKey, index) => ({
      profileId: ids.profile,
      workDateKey,
      source: 'SQL_ATTENDANCE',
      status: index ? 'HALF_DAY' : 'PRESENT',
      workDayValue: index ? 0.5 : 1,
      checkInAt: new Date(`${workDateKey}T01:00:00.000Z`),
      checkOutAt: new Date(`${workDateKey}T${index ? '05:00' : '10:00'}:00.000Z`),
      scheduleSnapshot: {
        ...scheduleSnapshot(),
        plannedStartAt: new Date(`${workDateKey}T01:00:00.000Z`),
        plannedEndAt: new Date(`${workDateKey}T10:00:00.000Z`),
      },
    })));
    jest.setSystemTime(new Date('2026-12-17T00:00:00.000Z'));

    const { items } = await service.listRequests({ status: 'OVERDUE' }, approverAuth);
    const [overdue] = items;
    expect(overdue).toMatchObject({
      id: requestId,
      status: 'OVERDUE',
      review: {
        approvedUnits: 1,
        requiresReason: true,
        parts: [
          { dateKey: days[0], portion: 'MORNING', status: 'VOID' },
          { dateKey: days[0], portion: 'AFTERNOON', status: 'VOID' },
          { dateKey: days[1], portion: 'MORNING', status: 'VOID' },
          { dateKey: days[1], portion: 'AFTERNOON', status: 'OVERDUE' },
        ],
      },
    });
    await expect(service.listRequests({ status: 'PENDING', own: true }, requesterAuth))
      .resolves.toMatchObject({ items: [] });
    await expect(service.approveRequest(requestId, approverAuth, { approvalKey: overdue.review.approvalKey }))
      .rejects.toMatchObject({ message: 'A reason is required for late leave approval' });
    await expect(service.approveRequest(requestId, approverAuth, { approvalKey: 'stale', reason: 'Review delayed' }))
      .rejects.toMatchObject({ statusCode: 409 });

    const payload = { approvalKey: overdue.review.approvalKey, reason: 'The approver was unavailable' };
    await expect(service.approveRequest(requestId, approverAuth, payload)).resolves.toMatchObject({
      status: 'APPROVED', lateApproval: true, requestedUnits: 1, decision: { reason: payload.reason },
      review: { approvedUnits: 1, parts: expect.arrayContaining([
        { dateKey: days[1], portion: 'AFTERNOON', status: 'APPROVED' },
      ]) },
    });
    await service.approveRequest(requestId, approverAuth, payload);
    await expect(AttendanceDaily.findOne({ workDateKey: days[0] }).lean())
      .resolves.toMatchObject({ leaveSegments: [] });
    await expect(AttendanceDaily.findOne({ workDateKey: days[1] }).lean())
      .resolves.toMatchObject({ leaveSegments: [{ portion: 'AFTERNOON', units: 1 }] });
    await expect(LeaveBalance.findOne({ profileId: ids.profile }).lean())
      .resolves.toMatchObject({ usedUnits: 1 });
    await expect(Notification.countDocuments({ recipientAccountId: ids.requester, type: 'LEAVE_APPROVED_LATE' }))
      .resolves.toBe(1);
    const payroll = await payrollRepository.loadTimeInputs({ month: 12, year: 2026, profileIds: [ids.profile] });
    expect(payroll.leave[0].workingDateSnapshots).toMatchObject([
      { dateKey: days[1], portion: 'AFTERNOON', units: 1 },
    ]);
  });

  test('waits for an overnight shift to end and sends an incomplete punch to reconciliation', async () => {
    const day = '2026-12-15';
    const request = await seedRequest({ dateKey: day, leaveType: 'SICK' });
    const shift = { ...scheduleSnapshot().shift, startTime: '22:00', endTime: '06:00', isOvernight: true };
    request.workingDateSnapshots[0].scheduleSnapshot.shift = shift;
    await request.save();
    await AttendanceDaily.create({
      profileId: ids.profile, workDateKey: day, source: 'SQL_ATTENDANCE', status: 'ERROR', workDayValue: 0,
      checkInAt: new Date('2026-12-15T15:00:00.000Z'),
      scheduleSnapshot: {
        ...scheduleSnapshot(), shift,
        plannedStartAt: new Date('2026-12-15T15:00:00.000Z'), plannedEndAt: new Date('2026-12-15T23:00:00.000Z'),
      },
    });
    jest.setSystemTime(new Date('2026-12-15T18:00:00.000Z'));
    await expect(service.listRequests({ own: true, status: 'PENDING' }, requesterAuth))
      .resolves.toMatchObject({ items: [{ status: 'PENDING' }] });
    jest.setSystemTime(new Date('2026-12-15T23:01:00.000Z'));
    const { items: [overdue] } = await service.listRequests({ status: 'OVERDUE' }, approverAuth);
    expect(overdue.review.parts.map(({ status }) => status)).toEqual(['RECONCILE', 'RECONCILE']);
    expect(overdue.capabilities).toMatchObject({ approve: false, reject: true });
    await expect(service.approveRequest(String(request._id), approverAuth, { reason: 'Late', approvalKey: overdue.review.approvalKey }))
      .rejects.toMatchObject({ message: 'Attendance must be reconciled before late leave can be approved' });
  });

  test('treats fully worked leave as void and blocks late approval in finalized payroll', async () => {
    const worked = await seedRequest({ dateKey: '2026-12-15', leaveType: 'SICK' });
    const overdue = await seedRequest({ dateKey: '2026-12-16', leaveType: 'SICK' });
    await AttendanceDaily.create({
      profileId: ids.profile, workDateKey: '2026-12-15', source: 'SQL_ATTENDANCE',
      status: 'PRESENT', workDayValue: 1,
      checkInAt: new Date('2026-12-15T01:00:00.000Z'), checkOutAt: new Date('2026-12-15T10:00:00.000Z'),
      scheduleSnapshot: {
        ...scheduleSnapshot(),
        plannedStartAt: new Date('2026-12-15T01:00:00.000Z'), plannedEndAt: new Date('2026-12-15T10:00:00.000Z'),
      },
    });
    jest.setSystemTime(new Date('2026-12-17T00:00:00.000Z'));
    await expect(service.listRequests({ status: 'VOID' }, approverAuth)).resolves.toMatchObject({
      items: [{ id: String(worked._id), status: 'VOID', capabilities: { approve: false, reject: false } }],
    });
    await PayrollRun.create({
      month: 12, year: 2026, status: 'FINALIZED', formulaVersion: 'test', createdByAccountId: ids.approver,
    });
    const { items: [reviewed] } = await service.listRequests({ status: 'OVERDUE' }, approverAuth);
    await expect(service.approveRequest(String(overdue._id), approverAuth, {
      reason: 'Missed deadline', approvalKey: reviewed.review.approvalKey,
    })).rejects.toMatchObject({ message: 'Payroll is closed for late leave in 2026-12' });
    await expect(AttendanceDaily.countDocuments({ workDateKey: '2026-12-16' })).resolves.toBe(0);
  });

  test('returns blocked sick leave, notifies the employee and reopens approval after a correction', async () => {
    const request = await seedRequest({
      leaveType: 'SICK',
      approvalChain: [{ level: 1, approverAccountId: ids.approver, status: 'PENDING' }],
    });
    const requestId = String(request._id);
    const checkInAt = new Date('2026-12-15T01:00:00.000Z');
    await AttendanceDaily.create({
      profileId: ids.profile,
      workDateKey: request.startDateKey,
      source: 'SQL_ATTENDANCE',
      status: 'PRESENT',
      workDayValue: 1,
      checkInAt,
      checkOutAt: new Date('2026-12-15T10:00:00.000Z'),
      scheduleSnapshot: {
        ...scheduleSnapshot(),
        plannedStartAt: checkInAt,
        plannedEndAt: new Date('2026-12-15T10:00:00.000Z'),
      },
    });
    await expect(service.approveRequest(requestId, approverAuth))
      .rejects.toMatchObject({ statusCode: 409 });

    const feedback = { reason: '15/12 already has attendance. Please verify the leave date.' };
    await expect(service.requestChanges(requestId, feedback, requesterAuth))
      .rejects.toMatchObject({ statusCode: 403 });
    await expect(service.requestChanges(requestId, feedback, approverAuth)).resolves.toMatchObject({
      status: 'CHANGES_REQUESTED', decision: { reason: feedback.reason },
    });
    await service.requestChanges(requestId, feedback, approverAuth);
    await expect(service.approveRequest(requestId, approverAuth))
      .rejects.toMatchObject({ statusCode: 409 });
    await expect(service.listRequests({ status: 'CHANGES_REQUESTED', own: true }, requesterAuth))
      .resolves.toMatchObject({
        items: [{ id: requestId, capabilities: { edit: true, approve: false } }],
      });
    await expect(Notification.find({ type: 'LEAVE_CHANGES_REQUESTED' }).lean())
      .resolves.toMatchObject([{ recipientAccountId: ids.requester, message: feedback.reason }]);
    await expect(AuditEvent.countDocuments({ entityId: requestId, action: 'HR_LEAVE_CHANGES_REQUESTED' }))
      .resolves.toBe(1);

    await expect(service.updateRequest(requestId, {
      leaveType: 'SICK',
      portion: 'FULL_DAY',
      startDateKey: '2026-12-16',
      endDateKey: '2026-12-16',
      reason: 'Corrected leave date',
    }, requesterAuth)).resolves.toMatchObject({
      id: requestId,
      status: 'PENDING',
      decision: null,
      approvalChain: [{ level: 1, status: 'PENDING' }],
    });
    await expect(Notification.findOne({ type: 'LEAVE_RESUBMITTED' }).lean())
      .resolves.toMatchObject({ recipientAccountId: ids.approver, relatedResource: { id: requestId } });
    await expect(service.approveRequest(requestId, approverAuth))
      .resolves.toMatchObject({ status: 'APPROVED' });
    await expect(AttendanceDaily.findOne({ workDateKey: '2026-12-15' }).lean())
      .resolves.toMatchObject({ checkInAt, source: 'SQL_ATTENDANCE', leaveSegments: [] });
    await expect(AttendanceDaily.findOne({ workDateKey: '2026-12-16' }).lean())
      .resolves.toMatchObject({ status: 'PAID_LEAVE' });
  });

  test('repeated approval persists one debit, attendance projection, audit event and inbox item', async () => {
    const request = await seedRequest();
    await LeaveBalance.create({
      profileId: ids.profile,
      year: 2026,
      leaveType: 'ANNUAL',
      entitledUnits: 24,
    });

    await service.approveRequest(String(request._id), approverAuth);
    await service.approveRequest(String(request._id), approverAuth);

    const [savedRequest, balance, attendance, notifications, audits] = await Promise.all([
      LeaveRequest.findById(request._id).lean(),
      LeaveBalance.findOne({ profileId: ids.profile, year: 2026, leaveType: 'ANNUAL' }).lean(),
      AttendanceDaily.find({ 'leaveSegments.requestId': request._id }).lean(),
      Notification.find({ recipientAccountId: ids.requester }).lean(),
      AuditEvent.find({ entityType: 'HR_LEAVE_REQUEST', entityId: String(request._id), action: 'APPROVED' }).lean(),
    ]);
    expect(savedRequest).toMatchObject({ status: 'APPROVED' });
    expect(balance.usedUnits).toBe(2);
    expect(attendance).toHaveLength(1);
    expect(attendance[0]).toMatchObject({ status: 'PAID_LEAVE', workDayValue: 1 });
    expect(notifications).toHaveLength(1);
    expect(audits).toHaveLength(1);
  });

  test('an audit failure rolls back the leave approval, balance debit, and attendance projection', async () => {
    const request = await seedRequest();
    await LeaveBalance.create({
      profileId: ids.profile,
      year: 2026,
      leaveType: 'ANNUAL',
      entitledUnits: 24,
    });
    jest.spyOn(auditPublic, 'record').mockRejectedValueOnce(new Error('audit unavailable'));

    await expect(service.approveRequest(String(request._id), approverAuth))
      .rejects.toThrow('audit unavailable');

    const [savedRequest, balance, attendance, audits] = await Promise.all([
      LeaveRequest.findById(request._id).lean(),
      LeaveBalance.findOne({ profileId: ids.profile, year: 2026, leaveType: 'ANNUAL' }).lean(),
      AttendanceDaily.find({ 'leaveSegments.requestId': request._id }).lean(),
      AuditEvent.find({ entityId: String(request._id) }).lean(),
    ]);
    expect(savedRequest.status).toBe('PENDING');
    expect(balance.usedUnits).toBe(0);
    expect(attendance).toHaveLength(0);
    expect(audits).toHaveLength(0);
  });

  test('returns attach and refund capabilities from persisted leave lifecycle state', async () => {
    await EmployeeProfile.create([
      { accountId: ids.approver, employeeCode: 'T5-HR', fullName: 'HR Manager' },
      { accountId: ids.nextApprover, employeeCode: 'T5-LEAD', fullName: 'Previous Team Leader', isDeleted: true },
    ]);
    const pending = await seedRequest({
      dateKey: '2026-12-15',
      approvalChain: [{ level: 1, approverAccountId: ids.approver, status: 'PENDING' }],
    });
    const approvedAnnual = await seedRequest({
      dateKeys: ['2026-12-16', '2026-12-17'],
      approvalChain: [{ level: 1, approverAccountId: ids.nextApprover, status: 'PENDING' }],
    });
    const singleDayApproved = await seedRequest({ dateKey: '2026-12-18' });
    await LeaveBalance.create({
      profileId: ids.profile, year: 2026, leaveType: 'ANNUAL', entitledUnits: 24,
    });
    await service.approveRequest(String(approvedAnnual._id), approverAuth);
    await service.approveRequest(String(singleDayApproved._id), approverAuth);

    const pendingOwnRequest = (await service.listRequests({ own: true }, requesterAuth)).items
      .find((item) => item.id === String(pending._id));
    const approvedRequests = await service.listRequests({}, approverAuth);
    const approvedAnnualRequest = approvedRequests.items.find((item) => item.id === String(approvedAnnual._id));
    const singleDayApprovedRequest = approvedRequests.items.find((item) => item.id === String(singleDayApproved._id));

    expect(pendingOwnRequest.capabilities).toMatchObject({ attach: true, refund: false });
    expect(approvedAnnualRequest.capabilities).toMatchObject({ attach: false, refund: true });
    expect(singleDayApprovedRequest.capabilities.refund).toBe(false);
    expect(pendingOwnRequest.approvalChain[0]).toMatchObject({
      approver: { fullName: 'HR Manager', employeeCode: 'T5-HR' },
      actedBy: null,
    });
    expect(approvedAnnualRequest.approvalChain[0]).toMatchObject({
      approver: { fullName: 'Previous Team Leader', employeeCode: 'T5-LEAD' },
      actedBy: { fullName: 'HR Manager', employeeCode: 'T5-HR' },
    });
  });

  test('approval consumes a pre-migration balance that has no carried-over field', async () => {
    const request = await seedRequest();
    await LeaveBalance.collection.insertOne({
      profileId: ids.profile,
      year: 2026,
      leaveType: 'ANNUAL',
      entitledUnits: 24,
      adjustmentUnits: 0,
      usedUnits: 0,
      history: [],
      createdAt: new Date(),
      updatedAt: new Date(),
    });

    await service.approveRequest(String(request._id), approverAuth);

    await expect(LeaveBalance.findOne({ profileId: ids.profile, year: 2026, leaveType: 'ANNUAL' }).lean())
      .resolves.toMatchObject({ usedUnits: 2 });
  });

  test.each([
    ['UNPAID', 'FULL_DAY', 'UNPAID_LEAVE', 0],
    ['ANNUAL', 'MORNING', 'PAID_LEAVE', 0.4375],
  ])('projects %s %s leave with the correct paid value', async (leaveType, portion, status, workDayValue) => {
    const request = await seedRequest({ leaveType, portion });
    if (leaveType === 'ANNUAL') {
      await LeaveBalance.create({
        profileId: ids.profile, year: 2026, leaveType, entitledUnits: 24,
      });
    }

    await service.approveRequest(String(request._id), approverAuth);

    await expect(AttendanceDaily.findOne({ 'leaveSegments.requestId': request._id }).lean())
      .resolves.toMatchObject({ status, workDayValue });
    if (leaveType === 'UNPAID') {
      await expect(LeaveBalance.countDocuments({ profileId: ids.profile, leaveType })).resolves.toBe(0);
    }
  });

  test('manual attendance keeps precedence when paid half-day leave is approved', async () => {
    const request = await seedRequest({ portion: 'MORNING' });
    await LeaveBalance.create({
      profileId: ids.profile, year: 2026, leaveType: 'ANNUAL', entitledUnits: 24,
    });
    await AttendanceDaily.create({
      profileId: ids.profile,
      workDateKey: '2026-12-15',
      status: 'PRESENT',
      workDayValue: 0.75,
      calculationReason: 'MANUAL',
      source: 'MANAGED',
      isManualEdited: true,
      scheduleSnapshot: {
        ...scheduleSnapshot(),
        plannedStartAt: new Date('2026-12-15T01:00:00.000Z'),
        plannedEndAt: new Date('2026-12-15T10:00:00.000Z'),
      },
      manualAdjustments: [{
        actorId: ids.approver,
        reason: 'Verified timesheet',
        adjustedAt: new Date(),
        before: { status: 'ABSENT', workedMinutes: 0 },
        after: { status: 'PRESENT', workedMinutes: 360 },
      }],
    });

    await service.approveRequest(String(request._id), approverAuth);

    await expect(AttendanceDaily.findOne({ profileId: ids.profile, workDateKey: '2026-12-15' }).lean())
      .resolves.toMatchObject({ status: 'PRESENT', workDayValue: 0.75, isManualEdited: true });
  });

  test('cancelling approved leave refunds only its debit and reverses only its projection', async () => {
    const request = await seedRequest();
    await LeaveBalance.create({
      profileId: ids.profile, year: 2026, leaveType: 'ANNUAL', entitledUnits: 24,
    });
    await service.approveRequest(String(request._id), approverAuth);

    await service.cancelRequest(String(request._id), { reason: 'Coverage restored' }, approverAuth);
    await service.cancelRequest(String(request._id), { reason: 'Coverage restored' }, approverAuth);

    const [savedRequest, balance, attendance] = await Promise.all([
      LeaveRequest.findById(request._id).lean(),
      LeaveBalance.findOne({ profileId: ids.profile, year: 2026, leaveType: 'ANNUAL' }).lean(),
      AttendanceDaily.find({ 'leaveSegments.requestId': request._id }).lean(),
    ]);
    expect(savedRequest.status).toBe('CANCELLED');
    expect(balance.usedUnits).toBe(0);
    expect(attendance).toHaveLength(0);
  });

  test('cancelling after a partial refund returns only the remaining active units', async () => {
    const request = await seedRequest({ dateKeys: ['2026-12-15', '2026-12-16'] });
    await LeaveBalance.create({
      profileId: ids.profile, year: 2026, leaveType: 'ANNUAL', entitledUnits: 24,
    });
    await service.approveRequest(String(request._id), approverAuth);
    await service.refundRequest(String(request._id), {
      dateKeys: ['2026-12-15'], reason: 'Employee worked this day',
    }, approverAuth);

    await service.cancelRequest(String(request._id), { reason: 'Coverage restored' }, approverAuth);

    const [savedRequest, balance, attendance] = await Promise.all([
      LeaveRequest.findById(request._id).lean(),
      LeaveBalance.findOne({ profileId: ids.profile, year: 2026, leaveType: 'ANNUAL' }).lean(),
      AttendanceDaily.find({ 'leaveSegments.requestId': request._id }).lean(),
    ]);
    expect(savedRequest).toMatchObject({ status: 'CANCELLED', requestedUnits: 2 });
    expect(balance.usedUnits).toBe(0);
    expect(attendance).toHaveLength(0);
  });

  test('concurrent partial refund and cancellation cannot refund the same units twice', async () => {
    const request = await seedRequest({ dateKeys: ['2026-12-15', '2026-12-16'] });
    await LeaveBalance.create({
      profileId: ids.profile, year: 2026, leaveType: 'ANNUAL', entitledUnits: 24,
    });
    await service.approveRequest(String(request._id), approverAuth);
    const restoreReads = synchronizeNextRequestReads();

    await Promise.allSettled([
      service.refundRequest(String(request._id), {
        dateKeys: ['2026-12-15'], reason: 'Employee worked this day',
      }, approverAuth),
      service.cancelRequest(String(request._id), { reason: 'Coverage restored' }, approverAuth),
    ]);
    restoreReads();

    const [savedRequest, balance, attendance] = await Promise.all([
      LeaveRequest.findById(request._id).lean(),
      LeaveBalance.findOne({ profileId: ids.profile, year: 2026, leaveType: 'ANNUAL' }).lean(),
      AttendanceDaily.find({ 'leaveSegments.requestId': request._id }).lean(),
    ]);
    expect(savedRequest.status).toBe('CANCELLED');
    expect(balance.usedUnits).toBe(0);
    expect(attendance).toHaveLength(0);
    expect(balance.history.filter(({ action }) => action === 'REFUND')
      .reduce((total, entry) => total + entry.units, 0)).toBe(4);
  });

  test('distinct partial refunds append distinct audits while canonical replays stay deduplicated', async () => {
    const request = await seedRequest({
      dateKeys: ['2026-12-15', '2026-12-16', '2026-12-17', '2026-12-18', '2026-12-19'],
    });
    await LeaveBalance.create({
      profileId: ids.profile, year: 2026, leaveType: 'ANNUAL', entitledUnits: 24,
    });
    await service.approveRequest(String(request._id), approverAuth);

    await service.refundRequest(String(request._id), {
      dateKeys: ['2026-12-16', '2026-12-17'], reason: 'Employee worked these days',
    }, approverAuth);
    await service.refundRequest(String(request._id), {
      dateKeys: ['2026-12-17', '2026-12-16'], reason: 'Employee worked these days',
    }, approverAuth);
    await service.refundRequest(String(request._id), {
      dateKeys: ['2026-12-18'], reason: 'Employee worked this day',
    }, approverAuth);
    await service.refundRequest(String(request._id), {
      dateKeys: ['2026-12-18'], reason: 'Employee worked this day',
    }, approverAuth);

    const [saved, balance, attendance, audits] = await Promise.all([
      LeaveRequest.findById(request._id).lean(),
      LeaveBalance.findOne({ profileId: ids.profile, year: 2026, leaveType: 'ANNUAL' }).lean(),
      AttendanceDaily.find({ 'leaveSegments.requestId': request._id }).sort({ workDateKey: 1 }).lean(),
      AuditEvent.find({ entityType: 'HR_LEAVE_REQUEST', entityId: String(request._id), action: 'REFUNDED' }).lean(),
    ]);
    expect(saved).toMatchObject({
      status: 'APPROVED',
      startDateKey: '2026-12-15',
      endDateKey: '2026-12-19',
      requestedUnits: 4,
      refundedDateKeys: ['2026-12-16', '2026-12-17', '2026-12-18'],
    });
    expect(balance.usedUnits).toBe(4);
    expect(attendance.map((item) => item.workDateKey)).toEqual(['2026-12-15', '2026-12-19']);
    expect(audits.map(({ deduplicationKey }) => deduplicationKey).sort()).toEqual([
      `leave:${request._id}:REFUNDED:52b6c4d90cab8d08b1e37b12fb9ee7a717f31240c14a2af7afeef92f905bbc23`,
      `leave:${request._id}:REFUNDED:952a36392a498b426923405e19fb1fadf321dc0e7b9c36b3b26ddc13d4866a5d`,
    ]);
  });

  test('does not create refund audits for exact or subset no-ops and mutates only a union remainder', async () => {
    const request = await seedRequest({
      dateKeys: ['2026-12-15', '2026-12-16', '2026-12-17', '2026-12-18', '2026-12-19'],
    });
    await LeaveBalance.create({
      profileId: ids.profile, year: 2026, leaveType: 'ANNUAL', entitledUnits: 24,
    });
    await service.approveRequest(String(request._id), approverAuth);
    await service.refundRequest(String(request._id), {
      dateKeys: ['2026-12-16', '2026-12-17'], reason: 'Employee worked these days',
    }, approverAuth);
    await AuditEvent.deleteMany({ entityId: String(request._id), action: 'REFUNDED' });

    await service.refundRequest(String(request._id), {
      dateKeys: ['2026-12-17', '2026-12-16'], reason: 'Exact retry',
    }, approverAuth);
    await service.refundRequest(String(request._id), {
      dateKeys: ['2026-12-16'], reason: 'Subset retry',
    }, approverAuth);
    await expect(AuditEvent.countDocuments({ entityId: String(request._id), action: 'REFUNDED' }))
      .resolves.toBe(0);

    await service.refundRequest(String(request._id), {
      dateKeys: ['2026-12-17', '2026-12-18'], reason: 'Union retry',
    }, approverAuth);
    await service.refundRequest(String(request._id), {
      dateKeys: ['2026-12-18', '2026-12-17'], reason: 'Union replay',
    }, approverAuth);

    const [saved, audits] = await Promise.all([
      LeaveRequest.findById(request._id).lean(),
      AuditEvent.find({ entityId: String(request._id), action: 'REFUNDED' }).lean(),
    ]);
    expect(saved.refundedDateKeys).toEqual(['2026-12-16', '2026-12-17', '2026-12-18']);
    expect(audits.map(({ deduplicationKey }) => deduplicationKey)).toEqual([
      `leave:${request._id}:REFUNDED:952a36392a498b426923405e19fb1fadf321dc0e7b9c36b3b26ddc13d4866a5d`,
    ]);
  });

  test('hashes a 24-date refund identity below the audit key length limit', async () => {
    jest.setSystemTime(new Date('2026-12-01T00:00:00.000Z'));
    const dateKeys = Array.from({ length: 25 }, (_unused, index) => (
      `2026-12-${String(index + 1).padStart(2, '0')}`
    ));
    const request = await seedRequest({ dateKeys });
    await LeaveBalance.create({
      profileId: ids.profile, year: 2026, leaveType: 'ANNUAL', entitledUnits: 60,
    });
    await service.approveRequest(String(request._id), approverAuth);

    await expect(service.refundRequest(String(request._id), {
      dateKeys: dateKeys.slice(0, 24), reason: 'Bulk correction',
    }, approverAuth)).resolves.toMatchObject({ requestedUnits: 2 });

    const audit = await AuditEvent.findOne({ entityId: String(request._id), action: 'REFUNDED' }).lean();
    expect(audit.deduplicationKey).toBe(
      `leave:${request._id}:REFUNDED:b7b406d1ede85c411cf71d35332a35425691a45bb90573df8be5e13104426607`,
    );
    expect(audit.deduplicationKey.length).toBeLessThanOrEqual(300);
  });

  test('preview reports overlap without creating another request', async () => {
    await seedRequest();

    const preview = await service.previewRequest({
      leaveType: 'ANNUAL',
      portion: 'FULL_DAY',
      startDateKey: '2026-12-15',
      endDateKey: '2026-12-15',
      reason: 'Conflicting request',
    }, requesterAuth);

    expect(preview).toMatchObject({ isPossible: false, requestedUnits: 2, conflictCount: 1 });
    await expect(LeaveRequest.countDocuments({})).resolves.toBe(1);
  });

  test('a scoped first approver leaves the request pending and notifies the next approver', async () => {
    const request = await seedRequest({
      approvalChain: [
        { level: 1, approverAccountId: ids.approver, status: 'PENDING' },
        { level: 2, approverAccountId: ids.nextApprover, status: 'PENDING' },
      ],
    });
    await LeaveBalance.create({
      profileId: ids.profile, year: 2026, leaveType: 'ANNUAL', entitledUnits: 24,
    });
    authPublic.canAccessScope.mockReturnValue(true);
    const scopedApprover = {
      accountId: String(ids.approver),
      permissions: [],
      scopes: [{ scopeType: 'team', scopeId: String(ids.team), permissions: ['HR_LEAVE:APPROVE'] }],
    };

    await service.approveRequest(String(request._id), scopedApprover);

    const [savedRequest, nextInbox, attendance, audits] = await Promise.all([
      LeaveRequest.findById(request._id).lean(),
      Notification.find({ recipientAccountId: ids.nextApprover }).lean(),
      AttendanceDaily.countDocuments({ 'leaveSegments.requestId': request._id }),
      AuditEvent.find({
        entityId: String(request._id),
        action: 'HR_LEAVE_APPROVAL_STEP_APPROVED',
      }).lean(),
    ]);
    expect(savedRequest).toMatchObject({ status: 'PENDING', currentApprovalLevel: 2 });
    expect(savedRequest.approvalChain.map((step) => step.status)).toEqual(['APPROVED', 'PENDING']);
    expect(nextInbox).toHaveLength(1);
    expect(attendance).toBe(0);
    expect(audits).toHaveLength(1);
  });

  test('balance adjustment and monthly accrual are atomic and retry-safe', async () => {
    await LeaveBalance.create({
      profileId: ids.profile, year: 2026, leaveType: 'ANNUAL', entitledUnits: 0,
    });

    await service.adjustBalance(
      String(ids.profile), 2026, 'ANNUAL', { units: 2, reason: 'Opening correction' }, approverAuth,
    );
    await service.accrueBalances({
      profileIds: [String(ids.profile)], year: 2026, month: 7, units: 2, reason: 'July accrual',
    }, approverAuth);
    await service.accrueBalances({
      profileIds: [String(ids.profile)], year: 2026, month: 7, units: 2, reason: 'July retry',
    }, approverAuth);

    await expect(LeaveBalance.findOne({ profileId: ids.profile, year: 2026, leaveType: 'ANNUAL' }).lean())
      .resolves.toMatchObject({ adjustmentUnits: 2, entitledUnits: 2, lastAccruedMonth: 7 });
  });

  test('monthly accrual creates a missing annual balance', async () => {
    await service.accrueBalances({
      profileIds: [String(ids.profile)], year: 2026, month: 7, units: 2, reason: 'July accrual',
    }, approverAuth);

    await expect(LeaveBalance.findOne({ profileId: ids.profile, year: 2026, leaveType: 'ANNUAL' }).lean())
      .resolves.toMatchObject({ entitledUnits: 2, lastAccruedMonth: 7, usedUnits: 0 });
  });

  test('monthly accrual upgrades a pre-migration balance without an accrual marker', async () => {
    await LeaveBalance.collection.insertOne({
      profileId: ids.profile,
      year: 2026,
      leaveType: 'ANNUAL',
      entitledUnits: 0,
      adjustmentUnits: 0,
      usedUnits: 0,
      history: [],
      createdAt: new Date(),
      updatedAt: new Date(),
    });

    await service.accrueBalances({
      profileIds: [String(ids.profile)], year: 2026, month: 7, units: 2, reason: 'July accrual',
    }, approverAuth);

    await expect(LeaveBalance.findOne({ profileId: ids.profile, year: 2026, leaveType: 'ANNUAL' }).lean())
      .resolves.toMatchObject({ entitledUnits: 2, lastAccruedMonth: 7 });
  });

  test('annual reset is deterministic and carry-over is capped and retry-safe', async () => {
    await LeaveBalance.create({
      profileId: ids.profile,
      year: 2025,
      leaveType: 'ANNUAL',
      entitledUnits: 24,
      usedUnits: 8,
    });

    await service.resetBalances({
      profileIds: [String(ids.profile)], year: 2026, leaveType: 'ANNUAL', entitledUnits: 24, reason: '2026 reset',
    }, approverAuth);
    await service.carryOverBalances({
      profileIds: [String(ids.profile)], fromYear: 2025, toYear: 2026, leaveType: 'ANNUAL', maxUnits: 10,
      reason: 'Carry over 2025',
    }, approverAuth);
    await service.carryOverBalances({
      profileIds: [String(ids.profile)], fromYear: 2025, toYear: 2026, leaveType: 'ANNUAL', maxUnits: 10,
      reason: 'Carry over retry',
    }, approverAuth);

    await expect(LeaveBalance.findOne({ profileId: ids.profile, year: 2026, leaveType: 'ANNUAL' }).lean())
      .resolves.toMatchObject({ entitledUnits: 24, adjustmentUnits: 0, usedUnits: 0, carriedOverUnits: 10 });
  });

  test('attachments store media references without accepting filesystem paths', async () => {
    const request = await seedRequest();

    const result = await service.attachReferences(String(request._id), {
      attachments: [{ mediaId: 'media-leave-1', filename: 'medical-note.pdf', mimeType: 'application/pdf' }],
    }, requesterAuth);
    const duplicate = await service.attachReferences(String(request._id), {
      attachments: [{ mediaId: 'media-leave-1', filename: 'renamed.png', mimeType: 'image/png' }],
    }, requesterAuth);

    expect(result.attachments).toEqual([{
      mediaId: 'media-leave-1', filename: 'medical-note.pdf', mimeType: 'application/pdf',
    }]);
    expect(duplicate.attachments).toEqual(result.attachments);
    const [saved, audits] = await Promise.all([
      LeaveRequest.findById(request._id).lean(),
      AuditEvent.find({
        entityType: 'HR_LEAVE_REQUEST', entityId: String(request._id), action: 'HR_LEAVE_ATTACHMENTS_ADDED',
      }).lean(),
    ]);
    expect(saved.attachments).toHaveLength(1);
    expect(audits).toHaveLength(1);
    expect(audits[0].metadata).toEqual({ profileId: String(ids.profile), attachmentCount: 1 });
    expect(JSON.stringify(audits)).not.toMatch(/media-leave-1|medical-note\.pdf|application\/pdf/);
    expect(JSON.stringify(saved.attachments)).not.toContain('uploads');
  });

  test('uploads real bytes and serves them only through authorized leave access', async () => {
    const mediaService = require('../../../src/modules/media/services/mediaAsset.service');
    const storageRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'leave-attachment-test-'));
    const oldRoot = process.env.MEDIA_STORAGE_ROOT;
    const oldProvider = process.env.MEDIA_STORAGE_PROVIDER;
    process.env.MEDIA_STORAGE_ROOT = storageRoot;
    process.env.MEDIA_STORAGE_PROVIDER = 'local';
    try {
      const requestId = String((await seedRequest())._id);
      const bytes = Buffer.from('Synthetic leave attachment');
      const file = { buffer: bytes, originalname: 'note.txt', mimetype: 'text/plain' };
      await expect(service.uploadAttachment(requestId, file, approverAuth)).rejects.toMatchObject({ statusCode: 403 });
      const uploaded = await service.uploadAttachment(requestId, file, requesterAuth);
      const [attachment] = uploaded.attachments;
      expect(attachment).toMatchObject({
        filename: 'note.txt',
        downloadUrl: `/api/hr/leave-requests/${requestId}/attachments/${attachment.mediaId}`,
      });
      const scopedReader = {
        accountId: String(ids.approver),
        scopes: [{ scopeType: 'team', scopeId: String(ids.team), permissions: ['HR_LEAVE:READ'] }],
      };
      authPublic.canAccessScope.mockImplementation((auth, permission, scope) =>
        auth.permissions?.includes(permission)
        || auth.scopes?.some((grant) => grant.scopeId === scope.scopeId && grant.permissions.includes(permission)));
      const readFile = ({ localPath }) => fs.readFile(localPath);
      await expect(service.withAttachment(requestId, attachment.mediaId, scopedReader, readFile)).resolves.toEqual(bytes);
      const mediaReader = { accountId: String(ids.nextApprover), permissions: ['MEDIA:READ'] };
      await expect(service.withAttachment(requestId, attachment.mediaId, mediaReader, readFile)).rejects.toMatchObject({ statusCode: 403 });
      await expect(mediaService.getAuthorizedAsset(attachment.mediaId, mediaReader)).rejects.toMatchObject({ statusCode: 403 });
      await expect(mediaService.getPublicAssetUrl(attachment.mediaId)).resolves.toBeNull();
      await expect(mediaService.listAssets({ ownerType: 'HR_LEAVE_REQUEST' })).resolves.toMatchObject({ items: [] });
    } finally {
      if (oldRoot === undefined) delete process.env.MEDIA_STORAGE_ROOT;
      else process.env.MEDIA_STORAGE_ROOT = oldRoot;
      if (oldProvider === undefined) delete process.env.MEDIA_STORAGE_PROVIDER;
      else process.env.MEDIA_STORAGE_PROVIDER = oldProvider;
      await fs.rm(storageRoot, { recursive: true, force: true });
    }
  });

  test('attachment persistence rolls back with audit failure and retry stores one attachment and event', async () => {
    const request = await seedRequest();
    const recordSpy = jest.spyOn(auditPublic, 'record').mockRejectedValueOnce(new Error('audit unavailable'));
    const payload = {
      attachments: [{ mediaId: 'media-retry', filename: 'medical-note.pdf', mimeType: 'application/pdf' }],
    };

    await expect(service.attachReferences(String(request._id), payload, requesterAuth))
      .rejects.toThrow('audit unavailable');
    await expect(LeaveRequest.findById(request._id).lean())
      .resolves.toMatchObject({ attachments: [] });
    expect(await AuditEvent.countDocuments({
      entityType: 'HR_LEAVE_REQUEST', entityId: String(request._id), action: 'HR_LEAVE_ATTACHMENTS_ADDED',
    })).toBe(0);

    recordSpy.mockRestore();
    await service.attachReferences(String(request._id), payload, requesterAuth);

    const [saved, audits] = await Promise.all([
      LeaveRequest.findById(request._id).lean(),
      AuditEvent.find({
        entityType: 'HR_LEAVE_REQUEST', entityId: String(request._id), action: 'HR_LEAVE_ATTACHMENTS_ADDED',
      }).lean(),
    ]);
    expect(saved.attachments).toEqual([
      expect.objectContaining({ mediaId: 'media-retry' }),
    ]);
    expect(audits).toHaveLength(1);
  });

  test('concurrent attachment writes with the same mediaId persist and audit exactly one mutation', async () => {
    const request = await seedRequest();
    const restoreRequestReads = synchronizeNextRequestReads();
    let results;
    try {
      results = await Promise.all([
        service.attachReferences(String(request._id), {
          attachments: [{ mediaId: 'media-concurrent', filename: 'first.pdf', mimeType: 'application/pdf' }],
        }, requesterAuth),
        service.attachReferences(String(request._id), {
          attachments: [{ mediaId: 'media-concurrent', filename: 'second.png', mimeType: 'image/png' }],
        }, requesterAuth),
      ]);
    } finally {
      restoreRequestReads();
    }

    const [saved, audits] = await Promise.all([
      LeaveRequest.findById(request._id).lean(),
      AuditEvent.find({
        entityType: 'HR_LEAVE_REQUEST', entityId: String(request._id), action: 'HR_LEAVE_ATTACHMENTS_ADDED',
      }).lean(),
    ]);
    expect(saved.attachments).toHaveLength(1);
    expect(saved.attachments[0]).toEqual(expect.objectContaining({ mediaId: 'media-concurrent' }));
    expect(results).toEqual([
      expect.objectContaining({ attachments: [expect.objectContaining({ mediaId: 'media-concurrent' })] }),
      expect.objectContaining({ attachments: [expect.objectContaining({ mediaId: 'media-concurrent' })] }),
    ]);
    expect(audits).toHaveLength(1);
    expect(audits[0].metadata).toEqual({ profileId: String(ids.profile), attachmentCount: 1 });
  });

  test('concurrent attachment writes with distinct mediaIds both persist and audit', async () => {
    const request = await seedRequest();
    const restoreRequestReads = synchronizeNextRequestReads();
    try {
      await Promise.all([
        service.attachReferences(String(request._id), {
          attachments: [{ mediaId: 'media-concurrent-a', filename: 'a.pdf', mimeType: 'application/pdf' }],
        }, requesterAuth),
        service.attachReferences(String(request._id), {
          attachments: [{ mediaId: 'media-concurrent-b', filename: 'b.png', mimeType: 'image/png' }],
        }, requesterAuth),
      ]);
    } finally {
      restoreRequestReads();
    }

    const [saved, audits] = await Promise.all([
      LeaveRequest.findById(request._id).lean(),
      AuditEvent.find({
        entityType: 'HR_LEAVE_REQUEST', entityId: String(request._id), action: 'HR_LEAVE_ATTACHMENTS_ADDED',
      }).lean(),
    ]);
    expect(saved.attachments.map(({ mediaId }) => mediaId).sort())
      .toEqual(['media-concurrent-a', 'media-concurrent-b']);
    expect(audits).toHaveLength(2);
    expect(audits.map(({ metadata }) => metadata.attachmentCount)).toEqual([1, 1]);
  });
});
