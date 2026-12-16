const router = require('./routes');
const publicPort = require('./public');

module.exports = {
  router,
  dashboardRouter: require('./routes/dashboard.routes'),
  publicPort,
};
