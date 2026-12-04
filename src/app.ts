import express, { Router, type Express, type RequestHandler } from 'express';
import swaggerUi from 'swagger-ui-express';
import type { AppDependencies } from './container.js';
import { sendData } from './lib/http.js';
import { errorHandler, notFoundHandler } from './middleware/error-handler.js';
import { httpLogger } from './middleware/http-logger.js';
import { createRateLimiter } from './middleware/rate-limit.js';
import { requestId } from './middleware/request-id.js';
import { corsPolicy, securityHeaders } from './middleware/security.js';
import { healthRouter } from './modules/health/health.routes.js';
import { createHealthService } from './modules/health/health.service.js';
import { metaRouter } from './modules/meta/meta.routes.js';
import { createOpenApiDocument } from './openapi/document.js';

/**
 * Testable app factory: builds the Express app from injected dependencies. Does not listen,
 * connect to databases or read process.env. See src/server.ts for process lifecycle.
 */
export function createApp(deps: AppDependencies): Express {
  const { config, logger } = deps;
  const app = express();

  app.disable('x-powered-by');
  app.set('trust proxy', config.http.trustProxy);
  app.set('query parser', 'simple');

  app.use(requestId());
  app.use(httpLogger(logger));
  app.use(securityHeaders());
  app.use(corsPolicy(config.http.corsOrigins));

  // Unversioned probes; not rate-limited so orchestrators can poll freely.
  app.use('/health', healthRouter(createHealthService(deps)));

  const v1 = Router();
  v1.use(createRateLimiter(config.http.rateLimit));
  v1.use(express.json({ limit: config.http.bodyLimit, strict: true, type: 'application/json' }));
  v1.use(metaRouter());

  if (config.http.apiDocsEnabled) {
    const document = createOpenApiDocument(config.publicApiUrl);
    v1.get('/openapi.json', (_req, res) => {
      res.json(document);
    });
    // The docs UI needs scripts/styles from self; the rest of the API keeps default-src 'none'.
    const docsCsp: RequestHandler = (_req, res, next) => {
      res.setHeader(
        'Content-Security-Policy',
        "default-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; script-src 'self'; frame-ancestors 'none'",
      );
      next();
    };
    v1.use(
      '/docs',
      docsCsp,
      swaggerUi.serve,
      swaggerUi.setup(document, { customSiteTitle: 'Blinger API docs' }),
    );
  }

  // Future module routers mount here, e.g. v1.use('/users', usersRouter(deps)).
  app.use('/api/v1', v1);

  app.get('/', (_req, res) => {
    sendData(res, { name: 'api-blinger', api: '/api/v1', health: '/health/live' });
  });

  app.use(notFoundHandler());
  app.use(errorHandler(logger));
  return app;
}
