import { welcomeJobsRouter } from './modules/welcome/welcome.routes.js';
import express, { Router, type Express, type RequestHandler } from 'express';
import swaggerUi from 'swagger-ui-express';
import type { AppDependencies } from './container.js';
import { sendData } from './lib/http.js';
import { errorHandler, notFoundHandler } from './middleware/error-handler.js';
import { httpLogger } from './middleware/http-logger.js';
import { createRateLimiter } from './middleware/rate-limit.js';
import { requestId } from './middleware/request-id.js';
import { corsPolicy, securityHeaders } from './middleware/security.js';
import { aiRouter } from './modules/ai/ai.routes.js';
import {
  ageAssuranceRouter,
  ageAssuranceWebhookRouter,
  requireAgeCleared,
} from './modules/age-assurance/age-assurance.routes.js';
import { authRouter } from './modules/auth/auth.routes.js';
import { authenticate } from './modules/auth/authenticate.js';
import { isPollRequest, matchesRouter } from './modules/matches/matches.routes.js';
import { photosRouter } from './modules/photos/photos.routes.js';
import { matchingRouter } from './modules/matching/matching.routes.js';
import { consentRouter } from './modules/consent/consent.routes.js';
import { profilesRouter } from './modules/profiles/profiles.routes.js';
import { moderationRouter } from './modules/moderation/moderation.routes.js';
import { notificationsRouter } from './modules/notifications/notifications.routes.js';
import { safetyRouter } from './modules/safety/safety.routes.js';
import { healthRouter } from './modules/health/health.routes.js';
import { subscriptionsRouter } from './modules/subscriptions/subscriptions.routes.js';
import { usageRouter } from './modules/usage/usage.routes.js';
import { usersRouter } from './modules/users/users.routes.js';
import { webhooksRouter } from './modules/webhooks/webhooks.routes.js';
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
  if (config.deployEnv === 'staging') {
    // Staging mode (pre-launch): FICTIONAL fixtures are served. Visible to clients and reviewers.
    app.use((_req, res, next) => {
      res.setHeader('X-Blinger-Environment', 'staging');
      next();
    });
  }
  app.set('trust proxy', config.http.trustProxy);
  app.set('query parser', 'simple');

  app.use(requestId());
  app.use(httpLogger(logger));
  app.use(securityHeaders());
  app.use(corsPolicy(config.http.corsOrigins));

  // Unversioned probes; not rate-limited so orchestrators can poll freely.
  app.use('/health', healthRouter(createHealthService(deps)));

  const v1 = Router();
  // Chat polling is limited per member in the matches router instead, so members sharing one
  // network address (mobile carriers, offices) don't use up each other's allowance.
  v1.use(createRateLimiter({ ...config.http.rateLimit, skip: isPollRequest }));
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

  const { services, providers } = deps;
  const auth = authenticate({ verifier: providers.accessToken, users: services.users });
  const authAllowSuspended = authenticate(
    { verifier: providers.accessToken, users: services.users },
    { allowSuspended: true },
  );

  v1.use(webhooksRouter({ webhook: services.webhook }));
  v1.use(authRouter({ auth: services.auth }));
  v1.use(
    usersRouter({
      users: services.users,
      dataExport: services.dataExport,
      clock: deps.clock,
      auth: authAllowSuspended,
    }),
  );
  const regionCheck = services.regionCheck;
  v1.use(subscriptionsRouter({ subscriptions: services.subscriptions, regionCheck, auth }));
  v1.use(usageRouter({ usage: services.usage, regionCheck, auth }));
  v1.use(aiRouter({ ai: services.ai, regionCheck, auth }));
  const ageCleared = requireAgeCleared(services.ageAssurance);
  v1.use(
    profilesRouter({
      profiles: services.profiles,
      auth,
      onSaved: (userId) => services.ageAssurance.assess(userId),
    }),
  );
  v1.use(ageAssuranceRouter({ ageAssurance: services.ageAssurance, auth: authAllowSuspended }));
  v1.use(consentRouter({ consent: services.consent, auth }));
  v1.use(matchingRouter({ matching: services.matching, auth, ageCleared }));
  v1.use(matchesRouter({ matches: services.matches, auth, ageCleared }));
  v1.use(photosRouter({ photos: services.photos, auth }));
  v1.use(safetyRouter({ safety: services.safety, auth }));
  v1.use(moderationRouter({ moderation: services.moderation, auth: authAllowSuspended }));
  v1.use(notificationsRouter({ notifications: services.notifications, auth: authAllowSuspended }));
  // Plan 19: QStash's signed call, before /api/v1's JSON parser and rate limiter (the signature covers the raw body).
  app.use('/api/v1/jobs', welcomeJobsRouter({ welcome: services.welcome }));
  // Plan 22: the age-check provider's signed webhook, before the JSON parser (the signature covers the raw body).
  app.use(
    '/api/v1/age-assurance/webhook',
    ageAssuranceWebhookRouter({
      ageAssurance: services.ageAssurance,
      provider: providers.ageCheck,
      clock: deps.clock,
    }),
  );
  app.use('/api/v1', v1);

  app.get('/', (_req, res) => {
    sendData(res, { name: 'api-blinger', api: '/api/v1', health: '/health/live' });
  });

  app.use(notFoundHandler());
  app.use(errorHandler(logger));
  return app;
}
