const sqlAttendance = require('../public');

async function sync(req, res) {
  if (req.body?.immediate) {
    const result = await sqlAttendance.syncPage({ limit: req.body?.limit });
    return res.status(200).json({ success: true, data: result });
  }
  const result = await sqlAttendance.enqueueSync({ limit: req.body?.limit });
  return res.status(202).json({ success: true, data: result });
}

async function status(_req, res) {
  res.json({ success: true, data: await sqlAttendance.getStatus() });
}

async function devicePunches(req, res) {
  const result = await sqlAttendance.importDevicePunches(req.body.punches);
  res.json({ success: true, data: result });
}

async function deviceStatus(_req, res) { res.json({ success: true, data: await sqlAttendance.deviceControl.getStatus() }); }
async function deviceSchedule(req, res) { res.json({ success: true, data: await sqlAttendance.deviceControl.setSchedule(req.body) }); }
async function deviceRun(req, res) { res.status(202).json({ success: true, data: await sqlAttendance.deviceControl.requestRun(req.body) }); }
async function deviceCancel(req, res) { res.json({ success: true, data: await sqlAttendance.deviceControl.cancelRun(req.body.id) }); }
async function devicePoll(_req, res) { res.json({ success: true, data: await sqlAttendance.deviceControl.poll() }); }
async function deviceRenew(req, res) { res.json({ success: true, data: await sqlAttendance.deviceControl.renew(req.body) }); }
async function deviceFinish(req, res) { res.json({ success: true, data: await sqlAttendance.deviceControl.finish(req.body) }); }

module.exports = { status, sync, devicePunches, deviceStatus, deviceSchedule, deviceRun, deviceCancel, devicePoll, deviceRenew, deviceFinish };
