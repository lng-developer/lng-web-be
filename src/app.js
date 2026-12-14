const express = require('express');
const compression = require('compression');
const cors = require('cors');
const helmet = require('helmet');
const config = require('./config');
const { createCorsOrigin } = require('./config/corsOrigin');
const modules = require('./modules');
const requestContext = require('./middlewares/requestContext');
const requestLogger = require('./middlewares/requestLogger');
const notFoundHandler = require('./middlewares/notFoundHandler');
const errorHandler = require('./middlewares/errorHandler');

function createApp() {
  const app = express();
  app.set('etag', false);
  app.set('trust proxy', true);

  app.use(requestContext);
  app.use(requestLogger);
  app.use(compression());
  app.use(helmet());
  app.use(cors({
    origin: createCorsOrigin({ env: config.env, allowedOrigins: config.http.corsOrigins }),
    credentials: true,
  }));
  app.use(express.json({
    limit: '10mb',
    verify: (req, _res, buf) => {
      req.rawBody = buf;
    },
  }));
  app.use(express.urlencoded({ extended: true }));

  app.get('/health', (req, res) => {
    if (process.env.LNG_RELEASE_SLOT) res.set('X-LNG-Slot', process.env.LNG_RELEASE_SLOT);
    res.status(200).json({ status: 'ok' });
  });

  if (config.metrics.enabled) {
    const metrics = require('./shared/observability/metrics');
    app.get('/internal/metrics', async (req, res) => {
      res.set('Content-Type', metrics.metricsContentType).end(await metrics.getMetrics());
    });
  }

  app.use('/api', (req, res, next) => {
    res.set('Cache-Control', 'no-store');
    next();
  }, modules.router);

  app.use(notFoundHandler);
  app.use(errorHandler);

  return app;
}

module.exports = createApp;
