import express from 'express';
import helmet from 'helmet';
import swaggerUi from 'swagger-ui-express';
import { actorRoutes } from './actors.js';
import { orderRoutes } from './orders.js';
import { paymentRoutes } from './payments.js';
import { offerRoutes, startWorker } from './dispatch.js';
import { trackingRoutes } from './tracking.js';
import { supportRoutes } from './support.js';
import { ApiError, handleError } from './http.js';
import { connect } from './db.js';
import { openapi } from './openapi.js';

export async function build(c, { workers = 4 } = {}) {
  const db = await connect(c);
  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', c.TRUST_PROXY_HOPS);
  app.use(helmet({ contentSecurityPolicy: { directives: { 'upgrade-insecure-requests': null } } }));
  app.get('/health', async (req, res) => {
    await db.db.command({ ping: 1 });
    res.json({ status: 'ok' });
  });
  const spec = openapi(c);
  app.get('/openapi.json', (req, res) => res.json(spec));
  app.use('/docs', swaggerUi.serve, swaggerUi.setup(spec, { customSiteTitle: 'Tomato Live API' }));

  paymentRoutes(app, db, c, express.raw({ type: '*/*', limit: '64kb', inflate: false }));
  app.use(express.json({ limit: '64kb' }));
  actorRoutes(app, db, c);
  orderRoutes(app, db, c);
  offerRoutes(app, db, c);
  supportRoutes(app, db, c);
  const closeStreams = trackingRoutes(app, db, c);
  app.use((req, res, next) => next(new ApiError(404, 'NOT_FOUND', 'Endpoint not found')));
  app.use(handleError);

  const stopWorker = startWorker(db, c, workers);
  return { app, db, async close() {
    await Promise.all([stopWorker(), closeStreams()]);
    await db.close();
  } };
}
