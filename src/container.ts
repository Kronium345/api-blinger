import { trusted, type Connection } from 'mongoose';
import type { AppConfig } from './config/index.js';
import type { DatabaseHealth } from './database/mongo.js';
import { createModels, type Models } from './database/models.js';
import { createOpenAiProvider } from './integrations/openai/ai.openai.js';
import { disabledAiProvider, type AiProvider } from './integrations/openai/ai.provider.js';
import { createExpoPushProvider } from './integrations/expo/push.expo.js';
import { createMockPushProvider } from './integrations/expo/push.mock.js';
import { disabledPushProvider, type PushProvider } from './integrations/expo/push.provider.js';
import { createRevenueCatHttpProvider } from './integrations/revenuecat/revenuecat.http.js';
import { createMockRevenueCatProvider } from './integrations/revenuecat/revenuecat.mock.js';
import {
  disabledRevenueCatProvider,
  type RevenueCatProvider,
} from './integrations/revenuecat/revenuecat.provider.js';
import { createMockStorageProvider } from './integrations/storage/storage.mock.js';
import { disabledStorageProvider, type StorageProvider } from './integrations/storage/storage.provider.js';
import { createOutboxWorker, type OutboxWorker } from './jobs/outbox.js';
import { systemClock, type Clock } from './lib/clock.js';
import type { Logger } from './lib/logger.js';
import { createAiSpendStore } from './modules/ai/ai-budget.js';
import {
  createAgeAssuranceService,
  type AgeAssuranceService,
} from './modules/age-assurance/age-assurance.service.js';
import { createDiditProvider } from './integrations/didit/age-check.didit.js';
import { createMockAgeCheckProvider } from './integrations/didit/age-check.mock.js';
import { disabledAgeCheckProvider, type AgeCheckProvider } from './integrations/didit/age-check.provider.js';
import { createAiService, type AiService } from './modules/ai/ai.service.js';
import { createRegionCheck, type RegionCheck } from './modules/ai/ai-region-check.js';
import { loadDbIpCountryResolver } from './integrations/geoip/geoip.dbip.js';
import { unavailableCountryResolver, type CountryResolver } from './integrations/geoip/geoip.provider.js';
import {
  createJwksAccessTokenVerifier,
  createMockAccessTokenVerifier,
  disabledAccessTokenVerifier,
  type AccessTokenVerifier,
} from './modules/auth/access-token.js';
import {
  WELCOME_EMAIL_JOB,
  createQstashPublisher,
  createWelcomeService,
  type WelcomePublisher,
  type WelcomeService,
} from './modules/welcome/welcome.service.js';
import { createLogMailer, createGmailMailer, type Mailer } from './lib/mailer/mailer.js';
import { createAuthService, type AuthService } from './modules/auth/auth.service.js';
import { createMockIdentityProvider } from './modules/auth/identity-provider.mock.js';
import {
  composeIdentityProviders,
  createOidcIdentityProvider,
} from './modules/auth/identity-provider.oidc.js';
import { composeVerifiers, createSessionTokens, type SessionTokens } from './modules/auth/session-tokens.js';
import { disabledIdentityProvider, type IdentityProvider } from './modules/auth/identity-provider.js';
import {
  createSubscriptionsService,
  type SubscriptionsService,
} from './modules/subscriptions/subscriptions.service.js';
import { createConsentService, type ConsentService } from './modules/consent/consent.service.js';
import { createMatchExpiry, type MatchExpiry } from './modules/matches/match-expiry.js';
import { createMatchesService, type MatchesService } from './modules/matches/matches.service.js';
import { createGridFsPhotoStorage } from './modules/photos/photo-storage.js';
import { createDataExport, type DataExportService } from './modules/users/data-export.js';
import { createYuNetFaceCounter, type FaceCounter } from './modules/photos/face-counter.js';
import { createPhotosService, type PhotosService } from './modules/photos/photos.service.js';
import { createMatchingService, type MatchingService } from './modules/matching/matching.service.js';
import {
  createNotificationsService,
  type NotificationsService,
} from './modules/notifications/notifications.service.js';
import { createProfilesService, type ProfilesService } from './modules/profiles/profiles.service.js';
import { createSafetyService, type SafetyService } from './modules/safety/safety.service.js';
import { createUsageService, type UsageService } from './modules/usage/usage.service.js';
import { createBanList, type BanList } from './modules/moderation/ban-list.js';
import { createModerationService, type ModerationService } from './modules/moderation/moderation.service.js';
import { createUsersService, DELETE_USER_JOB, type UsersService } from './modules/users/users.service.js';
import {
  createRevenueCatWebhookService,
  RECONCILE_JOB,
  type RevenueCatWebhookService,
} from './modules/webhooks/revenuecat-webhook.service.js';

export interface Providers {
  accessToken: AccessTokenVerifier;
  /** Signs Blinger's own access tokens; null when sessions are not configured (production without secrets). */
  sessionTokens: SessionTokens | null;
  identity: IdentityProvider;
  storage: StorageProvider;
  revenueCat: RevenueCatProvider;
  ai: AiProvider;
  push: PushProvider;
  /** Plan 18: IP → country for the Spark Coach region check (not loaded when the check is off). */
  geo: CountryResolver;
  /** Plan 22: the photo-ID age check (Didit; a mock outside production when Didit isn't configured). */
  ageCheck: AgeCheckProvider;
}

/** Process-level state shared with health checks. */
export interface RuntimeState {
  shuttingDown: boolean;
}

export interface Services {
  models: Models;
  users: UsersService;
  auth: AuthService;
  subscriptions: SubscriptionsService;
  usage: UsageService;
  profiles: ProfilesService;
  consent: ConsentService;
  matching: MatchingService;
  matches: MatchesService;
  expiry: MatchExpiry;
  photos: PhotosService;
  moderation: ModerationService;
  notifications: NotificationsService;
  dataExport: DataExportService;
  bans: BanList;
  safety: SafetyService;
  ai: AiService;
  /** Plan 18: whether Spark Coach may answer this request. */
  regionCheck: RegionCheck;
  /** Plan 19: the welcome email (QStash or direct). */
  welcome: WelcomeService;
  /** Plan 22: who must pass a photo-ID age check. */
  ageAssurance: AgeAssuranceService;
  webhook: RevenueCatWebhookService;
  worker: OutboxWorker;
}

/** Everything the HTTP app needs. Tests build this directly with fakes. */
export interface AppDependencies {
  config: AppConfig;
  logger: Logger;
  clock: Clock;
  database: DatabaseHealth;
  providers: Providers;
  services: Services;
  runtime: RuntimeState;
}

/**
 * Provider wiring. A live adapter is used only when its credentials are configured; otherwise:
 *  - development/test: in-memory mocks (fictional data, no network, no spend);
 *  - production: disabled adapters that fail closed.
 * AI (plan 16) is OpenAI only when AI_ENABLED and a key is set, in any environment; tests inject the mock.
 */
export function createProviders(config: AppConfig, clock: Clock = systemClock): Providers {
  const prod = config.isProduction;

  const sessionTokens =
    config.sessions.configured && config.secrets.ACCESS_TOKEN_SECRET
      ? createSessionTokens({
          secret: config.secrets.ACCESS_TOKEN_SECRET,
          issuer: config.sessions.issuer,
          audience: config.sessions.audience,
          ttlSeconds: config.sessions.accessTokenTtlSeconds,
        })
      : null;

  let accessToken: AccessTokenVerifier;
  if (config.auth.configured && config.auth.issuer && config.auth.audience && config.auth.jwksUrl) {
    accessToken = createJwksAccessTokenVerifier({
      issuer: config.auth.issuer,
      audience: config.auth.audience,
      jwks: new URL(config.auth.jwksUrl),
    });
  } else {
    accessToken = prod ? disabledAccessTokenVerifier : createMockAccessTokenVerifier(() => clock.now());
  }

  if (sessionTokens) {
    const own = sessionTokens.verifier(() => clock.now());
    // With no external provider in production, the fallback refuses everything with 503. An expired or
    // invalid session token must get the session verifier's own 401, or the app never refreshes its session.
    accessToken = accessToken === disabledAccessTokenVerifier ? own : composeVerifiers(own, accessToken);
  }

  // Apple/Google: real verification for whichever audiences are configured; FICTIONAL `mock:` tokens
  // are still accepted outside production so local development needs no provider accounts.
  const { appleAudiences, googleClientIds } = config.identity;
  const oidc =
    appleAudiences.length > 0 || googleClientIds.length > 0
      ? createOidcIdentityProvider(
          {
            ...(appleAudiences.length > 0 ? { apple: { audiences: appleAudiences } } : {}),
            ...(googleClientIds.length > 0 ? { google: { audiences: googleClientIds } } : {}),
          },
          () => clock.now(),
        )
      : null;
  const mockIdentity = prod ? null : createMockIdentityProvider();
  const identity = oidc
    ? composeIdentityProviders(oidc, mockIdentity)
    : (mockIdentity ?? disabledIdentityProvider);

  let revenueCat: RevenueCatProvider;
  if (
    config.revenueCat.configured &&
    config.secrets.REVENUECAT_SECRET_API_KEY &&
    config.revenueCat.projectId
  ) {
    revenueCat = createRevenueCatHttpProvider({
      secretApiKey: config.secrets.REVENUECAT_SECRET_API_KEY,
      projectId: config.revenueCat.projectId,
      environment: config.revenueCat.environment,
      clock,
    });
  } else {
    revenueCat = prod
      ? disabledRevenueCatProvider
      : createMockRevenueCatProvider(config.revenueCat.environment, clock);
  }

  return {
    accessToken,
    sessionTokens,
    revenueCat,
    identity,
    storage: prod ? disabledStorageProvider : createMockStorageProvider(clock),
    ai:
      config.ai.enabled && config.secrets.OPENAI_API_KEY
        ? createOpenAiProvider({ apiKey: config.secrets.OPENAI_API_KEY, model: config.ai.model })
        : disabledAiProvider,
    push:
      config.push.provider === 'expo'
        ? createExpoPushProvider({ accessToken: config.secrets.EXPO_ACCESS_TOKEN })
        : config.push.provider === 'mock'
          ? createMockPushProvider()
          : disabledPushProvider,
    geo: loadGeo(config),
    ageCheck: config.ageAssurance.didit
      ? createDiditProvider(config.ageAssurance.didit)
      : prod
        ? disabledAgeCheckProvider
        : createMockAgeCheckProvider(),
  };
}

/** Plan 18: production with Coach on must have the country database; elsewhere a missing file refuses Coach. */
function loadGeo(config: AppConfig): CountryResolver {
  if (config.ai.regions.check === 'off') return unavailableCountryResolver;
  const geo = loadDbIpCountryResolver(config.ai.regions.dbPath);
  if (!geo.ready && config.isProduction && config.ai.enabled) {
    throw new Error(
      `AI_REGION_CHECK=enforce needs the country database at ${config.ai.regions.dbPath} (run npm run geo:update)`,
    );
  }
  return geo;
}

/** Gmail through nodemailer, the development log, or null (email sign-in off). */
export function mailerFor(config: AppConfig, logger: Logger): Mailer | null {
  if (config.mail.transport === 'gmail' && config.mail.user && config.secrets.EMAIL_APP_PASSWORD) {
    return createGmailMailer({
      from: config.mail.from,
      user: config.mail.user,
      appPassword: config.secrets.EMAIL_APP_PASSWORD,
      logger,
    });
  }
  if (config.mail.transport === 'log' && !config.isProduction) return createLogMailer(logger);
  return null;
}

export function createServices(deps: {
  config: AppConfig;
  connection: Connection;
  providers: Providers;
  clock: Clock;
  logger: Logger;
  /** Tests pass an in-memory mailer. */
  mailer?: Mailer | null;
  /** Tests pass a scripted face counter; otherwise YuNet when FACE_CHECK=on. */
  faceCounter?: FaceCounter | null;
  /** Tests pass a fake QStash publisher; otherwise QStash when QSTASH_TOKEN is set (plan 19). */
  welcomePublisher?: WelcomePublisher | null;
}): Services {
  const { config, providers, clock, logger } = deps;
  const models = createModels(deps.connection);
  const mailer = deps.mailer !== undefined ? deps.mailer : mailerFor(config, logger);
  const bans = createBanList({ models, secret: config.moderation.hashSecret });
  const users = createUsersService({ models, clock, bans });
  const auth = createAuthService({
    models,
    users,
    identity: providers.identity,
    tokens: providers.sessionTokens,
    refreshPepper: config.secrets.REFRESH_TOKEN_PEPPER,
    refreshTtlDays: config.sessions.refreshTokenTtlDays,
    clock,
    logger,
    mailer,
    review: { email: config.mail.reviewEmail, password: config.secrets.REVIEW_PASSWORD },
    bcryptCost: config.sessions.bcryptCost,
    bans,
  });
  const subscriptions = createSubscriptionsService({
    models,
    revenueCat: providers.revenueCat,
    environment: config.revenueCat.environment,
    sandboxTesterEmails: config.revenueCat.sandboxTesterEmails,
    clock,
    logger,
  });
  const usage = createUsageService({ models, subscriptions, clock });
  const welcome = createWelcomeService({
    models,
    clock,
    logger,
    mailer,
    config,
    publisher:
      deps.welcomePublisher !== undefined ? deps.welcomePublisher : createQstashPublisher(config.qstash),
  });
  if (welcome.viaQstash) logger.info('Welcome email: delivered through QStash');
  else
    logger.info(
      'Welcome email: sent directly (QStash needs QSTASH_TOKEN, signing keys and a public https PUBLIC_API_URL)',
    );
  const profiles = createProfilesService({
    models,
    clock,
    fixturesAllowed: config.fixturesAllowed,
    ageHolds: config.ageAssurance.mode !== 'off',
  });
  const ageAssurance = createAgeAssuranceService({
    models,
    provider: providers.ageCheck,
    clock,
    logger,
    config: config.ageAssurance,
  });
  const consent = createConsentService({ models, clock });
  const photoStorage = createGridFsPhotoStorage(deps.connection);
  const dataExport = createDataExport({ models, clock, readPhoto: (id) => photoStorage.stream(id) });
  const photos = createPhotosService({
    models,
    storage: photoStorage,
    profiles,
    clock,
    logger,
    config: config.photos,
    faceCounter:
      deps.faceCounter !== undefined
        ? deps.faceCounter
        : config.photos.faceCheck.enabled
          ? createYuNetFaceCounter({
              minScore: config.photos.faceCheck.minScore,
              minArea: config.photos.faceCheck.minArea,
              logger,
            })
          : null,
  });
  const expiry = createMatchExpiry({
    models,
    clock,
    rules: config.matches,
    logger,
    visibleIds: async (ids) =>
      new Set(
        (
          await models.Profile.find({ ...profiles.showableFilter(), _id: trusted({ $in: ids }) }, '_id').lean<
            { _id: string }[]
          >()
        ).map((p) => p._id),
      ),
  });
  const notifications = createNotificationsService({ models, clock, logger, push: providers.push, expiry });
  const matching = createMatchingService({
    notify: notifications,
    models,
    profiles,
    subscriptions,
    usage,
    logger,
    clock,
    photos,
    expiry,
  });
  const matches = createMatchesService({ models, profiles, clock, photos, expiry, notify: notifications });
  const safety = createSafetyService({
    models,
    clock,
    logger,
    photos,
    onUnderageReport: (targetId) => ageAssurance.onUnderageReport(targetId),
  });
  const ai = createAiService({
    provider: providers.ai,
    enabled: config.ai.enabled,
    usage,
    subscriptions,
    clock,
    logger,
    budget: {
      monthlyUsd: config.ai.monthlyBudget,
      prices: config.ai.prices,
      spend: createAiSpendStore(models.AiSpend),
    },
  });
  const webhook = createRevenueCatWebhookService({
    models,
    users,
    subscriptions,
    clock,
    logger,
    environment: config.revenueCat.environment,
    expectedAuthorization: config.secrets.REVENUECAT_WEBHOOK_AUTH,
    allowedAppIds: config.revenueCat.allowedAppIds,
  });
  const moderation = createModerationService({
    models,
    clock,
    logger,
    config: config.moderation,
    users,
    photos,
    bans,
    notify: notifications,
  });
  const worker = createOutboxWorker({
    models,
    clock,
    logger,
    handlers: {
      [RECONCILE_JOB]: (payload) => webhook.reconcile(payload),
      ...notifications.handlers,
      [WELCOME_EMAIL_JOB]: (payload) => welcome.handleJob(payload),
      [DELETE_USER_JOB]: async (payload) => {
        // Photos first: idempotent, so a retried job is safe even after the account is marked deleted.
        await photos.deleteAllFor(String(payload.userId));
        await ageAssurance.forget(String(payload.userId));
        await users.processDeletion(String(payload.userId));
      },
    },
    onTick: async () => {
      await usage.recoverExpiredLeases();
    },
  });
  if (config.ai.regions.check === 'enforce' && !providers.geo.ready) {
    logger.warn(
      { path: config.ai.regions.dbPath },
      'Country database missing: Spark Coach is refused everywhere',
    );
  }
  const regionCheck = createRegionCheck({ regions: config.ai.regions, geo: providers.geo, logger });
  return {
    welcome,
    ageAssurance,
    models,
    users,
    dataExport,
    regionCheck,
    auth,
    subscriptions,
    usage,
    profiles,
    consent,
    matching,
    matches,
    expiry,
    photos,
    moderation,
    notifications,
    bans,
    safety,
    ai,
    webhook,
    worker,
  };
}
