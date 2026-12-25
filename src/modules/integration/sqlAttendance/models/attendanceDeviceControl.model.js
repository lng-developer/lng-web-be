const mongoose = require('mongoose');

const jobSchema = new mongoose.Schema({
  id: { type: String, required: true },
  type: { type: String, enum: ['MANUAL', 'SCHEDULED'], required: true },
  fromDate: { type: String, required: true },
  toDate: { type: String, required: true },
  scheduledDay: { type: String, default: null },
  status: { type: String, enum: ['PENDING', 'RUNNING'], default: 'PENDING' },
  leaseToken: { type: String, default: null },
  leaseExpiresAt: { type: Date, default: null },
  retryAt: { type: Date, default: null },
}, { _id: false });

const schema = new mongoose.Schema({
  _id: { type: String, default: 'default' },
  enabled: { type: Boolean, default: false },
  time: { type: String, default: '22:00' },
  scheduleStartedOn: { type: String, default: null },
  lastScheduledDay: { type: String, default: null },
  lastSeenAt: { type: Date, default: null },
  job: { type: jobSchema, default: null },
  retryJobs: { type: [jobSchema], default: [] },
  lastResult: { type: mongoose.Schema.Types.Mixed, default: null },
}, { timestamps: true });

module.exports = mongoose.model('AttendanceDeviceControl', schema);
