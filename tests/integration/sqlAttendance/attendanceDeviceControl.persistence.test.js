const mongoose = require('mongoose');
const { MongoMemoryServer } = require('mongodb-memory-server');
const Model = require('../../../src/modules/integration/sqlAttendance/models/attendanceDeviceControl.model');
const repository = require('../../../src/modules/integration/sqlAttendance/repositories/attendanceDeviceControl.repository');
const control = require('../../../src/modules/integration/sqlAttendance/services/attendanceDeviceControl.service');
const today = new Date(Date.now() + 7 * 3600000).toISOString().slice(0, 10);
const nextDay = new Date(Date.parse(`${today}T00:00:00.000Z`) + 86400000).toISOString().slice(0, 10);

let mongo;
beforeAll(async () => { mongo = await MongoMemoryServer.create(); await mongoose.connect(mongo.getUri()); await Model.init(); });
afterEach(async () => { await Model.deleteMany({}); });
afterAll(async () => { await mongoose.disconnect(); await mongo.stop(); });

test('manual historical request persists offline and permits only one claimant', async () => {
  await control.requestRun({ fromDate: '2026-10-01', toDate: '2026-10-31' });
  const [a, b] = await Promise.all([control.poll(), control.poll()]);
  const jobs = [a.job, b.job].filter(Boolean);
  expect(jobs).toHaveLength(1);
  expect(jobs[0]).toMatchObject({ fromDate: '2026-10-01', toDate: '2026-10-31' });
  await control.finish({ id: jobs[0].id, leaseToken: jobs[0].leaseToken, success: true, count: 2 });
  expect(await control.getStatus()).toMatchObject({ job: null, lastResult: { status: 'SUCCESS', count: 2 } });
});

test('scheduled run catches up, retries failures, and fences expired owner', async () => {
  await control.setSchedule({ enabled: true, time: '22:00' });
  const now = new Date(`${today}T15:01:00.000Z`);
  const first = (await control.poll(now)).job;
  expect(first).toMatchObject({ fromDate: today, toDate: today });
  const recovered = (await control.poll(new Date(now.getTime() + 16 * 60000))).job;
  expect(recovered.id).toBe(first.id);
  expect(recovered.leaseToken).not.toBe(first.leaseToken);
  await expect(control.finish({ id: first.id, leaseToken: first.leaseToken, success: true, count: 1 }, new Date(now.getTime() + 16 * 60000))).rejects.toMatchObject({ statusCode: 409 });
  await control.finish({ id: recovered.id, leaseToken: recovered.leaseToken, success: true, count: 1 }, new Date(now.getTime() + 16 * 60000));
  expect((await repository.get()).lastScheduledDay).toBe(today);
  const delayedDay = new Date(Date.parse(`${nextDay}T00:00:00.000Z`) + 2 * 86400000).toISOString().slice(0, 10);
  const next = (await control.poll(new Date(`${delayedDay}T15:02:00.000Z`))).job;
  expect(next).toMatchObject({ fromDate: today, toDate: delayedDay });
});

test('failed manual run stays queued for retry and can be cancelled while pending', async () => {
  await control.requestRun({ fromDate: '2026-01-01', toDate: '2026-01-02' });
  const now = new Date();
  const job = (await control.poll(now)).job;
  await control.finish({ id: job.id, leaseToken: job.leaseToken, success: false, count: 0, errorCode: 'UPLOAD_FAILED', failures: [{ employeeCode: 'J2508', reason: 'SCHEDULE_UNRESOLVED' }] }, now);
  expect(await control.getStatus()).toMatchObject({ job: { status: 'PENDING' }, lastResult: { status: 'FAILED', failures: [{ employeeCode: 'J2508', reason: 'SCHEDULE_UNRESOLVED' }] } });
  expect((await control.poll(new Date(now.getTime() + 60000))).job).toBeNull();
  expect(await control.cancelRun(job.id)).toMatchObject({ job: null });
});

test('rejects another manual job when one is waiting', async () => {
  await control.requestRun({ fromDate: '2026-01-01', toDate: '2026-01-02' });
  await expect(control.requestRun({ fromDate: '2026-02-01', toDate: '2026-02-02' })).rejects.toMatchObject({ statusCode: 409 });
});

test('accepts another date while a failed run waits and still retries the failed run', async () => {
  const now = new Date();
  await control.requestRun({ fromDate: '2026-01-01', toDate: '2026-01-02' });
  const oldJob = (await control.poll(now)).job;
  await control.finish({ ...oldJob, success: false, count: 0 }, now);

  await expect(control.requestRun({ fromDate: '2026-02-01', toDate: '2026-02-02' })).resolves.toMatchObject({
    job: { status: 'PENDING', fromDate: '2026-02-01', toDate: '2026-02-02' },
  });
  const running = (await control.poll(new Date(now.getTime() + 60000))).job;
  expect(running.id).not.toBe(oldJob.id);
  await control.finish({ ...running, success: true, count: 1 }, new Date(now.getTime() + 60000));
  expect((await control.poll(new Date(now.getTime() + 120000))).job).toBeNull();

  const claims = await Promise.all([control.poll(new Date(now.getTime() + 16 * 60000)),
    control.poll(new Date(now.getTime() + 16 * 60000))]);
  expect(claims.map(({ job }) => job).filter(Boolean)).toEqual([expect.objectContaining({ id: oldJob.id })]);
});

test('moves a failed run saved in the old active slot aside for a new manual request', async () => {
  const retryAt = new Date(Date.now() + 60000);
  const oldJob = { id: 'old-retry', type: 'SCHEDULED', status: 'PENDING', retryAt,
    fromDate: '2026-01-01', toDate: '2026-01-02', scheduledDay: '2026-01-02' };
  await repository.get();
  await repository.createJob(oldJob);

  const status = await control.requestRun({ fromDate: '2026-02-01', toDate: '2026-02-01' });
  expect(status.job).toMatchObject({ type: 'MANUAL', fromDate: '2026-02-01', retryAt: null });
  expect((await repository.get()).retryJobs).toEqual([expect.objectContaining(oldJob)]);
});

test('disabling the schedule cancels only queued scheduled work', async () => {
  await control.setSchedule({ enabled: true, time: '22:00' });
  await repository.createJob({ id: 'scheduled', type: 'SCHEDULED', fromDate: '2026-12-08', toDate: '2026-12-09', scheduledDay: '2026-12-09', status: 'PENDING' });
  expect(await control.setSchedule({ enabled: false, time: '22:00' })).toMatchObject({ enabled: false, job: null });
  await control.requestRun({ fromDate: '2026-01-01', toDate: '2026-01-02' });
  expect(await control.setSchedule({ enabled: false, time: '21:00' })).toMatchObject({ enabled: false, job: { type: 'MANUAL' } });
});

test('a first schedule does not backfill days from before it was enabled', async () => {
  await control.setSchedule({ enabled: true, time: '22:00' });
  expect((await control.poll(new Date(`${today}T03:01:00.000Z`))).job).toBeNull();
  expect((await control.poll(new Date(`${today}T15:01:00.000Z`))).job).toMatchObject({
    fromDate: today, toDate: today,
  });
});
