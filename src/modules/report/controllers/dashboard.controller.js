const { assertValid } = require('./requestValidation');
const { dashboardQuerySchema } = require('../validators/report.validator');
const dashboard = require('../services/dashboard.service');

async function getOverview(req, res) {
  const query = assertValid(dashboardQuerySchema, req.query);
  const data = await dashboard.getOverview(query, req.auth);
  res.set('Cache-Control', 'private, no-store').json({ success: true, data });
}

module.exports = { getOverview };
