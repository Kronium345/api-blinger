import { randomBytes } from 'node:crypto';
import { parseEnv, type Env } from './env.js';

/** Spark Coach's model when OPENAI_MODEL is unset (owner's choice, plan 16). */
export const DEFAULT_AI_MODEL = 'gpt-6-luna';

export { ConfigError, parseEnv, type Env } from './env.js';

const HOUR_MS = 60 * 60 * 1000;

export interface MatchRules {
  firstMessageMs: number;
  inactiveMs: number;
  /** Deadlines never start before this (the rollout); null = no grace. */
  expiryStartsAt: Date | null;
  /** Matches waiting on a member before likes are refused. */
  cap: number;
  /** The lower cap from `ladder.reducedCapAt` lapses. */
  reducedCap: number;
  /** Lapses are counted over this window (also the records' TTL). */
  lapseWindowMs: number;
  ladder: { warnAt: number; reducedCapAt: number; pauseDayAt: number; pauseWeekAt: number; reviewAt: number };
}

/** Plan 13's levels (owner's decision 2026-12-07); constants, not env, so they change with a review. */
export const MATCH_LADDER = {
  cap: 3,
  reducedCap: 2,
  lapseWindowMs: 30 * 24 * HOUR_MS,
  ladder: { warnAt: 3, reducedCapAt: 5, pauseDayAt: 7, pauseWeekAt: 10, reviewAt: 12 },
} as const;

/** Typed, derived application configuration. Built from a validated Env only. */
export interface AppConfig {
  env: Env['NODE_ENV'];
  /** staging before launch: fixtures shown and seedable even with NODE_ENV=production. */
  deployEnv: Env['DEPLOY_ENV'];
  /** Whether FICTIONAL fixture profiles may be served and seeded. */
  fixturesAllowed: boolean;
  isProduction: boolean;
  host: string;
  port: number;
  logLevel: Env['LOG_LEVEL'];
  publicApiUrl: string | undefined;
  mongo: { uri: string; serverSelectionTimeoutMs: number; autoIndex: boolean };
  http: {
    corsOrigins: string[];
    trustProxy: boolean | number | string;
    bodyLimit: string;
    rateLimit: { windowMs: number; max: number };
    requestTimeoutMs: number;
    shutdownTimeoutMs: number;
    apiDocsEnabled: boolean;
  };
  auth: {
    issuer: string | undefined;
    audience: string | undefined;
    jwksUrl: string | undefined;
    configured: boolean;
  };
  /**
   * Blinger's own sessions. Outside production, missing secrets are replaced by random per-process
   * values (sessions then end on restart); in production sign-in is disabled until both are set.
   */
  sessions: {
    configured: boolean;
    issuer: string;
    audience: string;
    accessTokenTtlSeconds: number;
    refreshTokenTtlDays: number;
    /** bcrypt cost for email passwords: 12, or 4 in tests for speed. */
    bcryptCost: number;
  };
  identity: { appleAudiences: string[]; googleClientIds: string[] };
  revenueCat: {
    configured: boolean;
    environment: Env['REVENUECAT_ENVIRONMENT'];
    projectId: string | undefined;
    allowedAppIds: string[];
    /** REVIEW_EMAIL plus REVENUECAT_SANDBOX_TESTERS. */
    sandboxTesterEmails: string[];
  };
  ai: {
    enabled: boolean;
    model: string;
    /** US dollars a calendar month (UTC). */
    monthlyBudget: number;
    /** US dollars per million tokens. */
    prices: { inputPerM: number; outputPerM: number };
    /** Plan 18: where Spark Coach may be answered. */
    regions: {
      check: 'enforce' | 'off';
      /** Temporary (2026-12-11): 'optional' lets the IP country decide when the app sends no store country. */
      storeCountry: 'required' | 'optional';
      blocked: string[];
      testIp: string | undefined;
      dbPath: string;
    };
  };
  /** Plan 22: who must prove they're 18+ with a photo-ID check (Didit). */
  ageAssurance: {
    mode: 'off' | 'risk' | 'everyone';
    /** Declared ages under this must check in risk mode. */
    checkUnder: number;
    /** US dollars a calendar month (UTC), and the amount counted per check started. */
    monthlyBudget: number;
    pricePerCheck: number;
    /** Didit is used only when all three are set; otherwise a mock outside production. */
    didit: { apiKey: string; webhookSecret: string; workflowId: string } | undefined;
  };
  storage: { configured: boolean; bucket: string | undefined };
  /** Plan 19: QStash delivers the welcome email; signing keys verify its calls to /jobs/welcome-email. */
  qstash: {
    url: string;
    token: string | undefined;
    signingKeys: { current: string; next: string } | undefined;
  };
  welcomeEmail: { enabled: boolean; logoUrl: string | undefined };
  mail: {
    /** none = email sign-in is off (503). */
    transport: 'gmail' | 'log' | 'none';
    /** The Gmail account codes are sent from. */
    user: string | undefined;
    from: string;
    reviewEmail: string | undefined;
  };
  photos: {
    /** HMAC key for image URLs; random per process outside production when unset. */
    urlSecret: string | undefined;
    defaultStatus: 'visible' | 'pending';
    urlTtlSeconds: number;
    /** Main photo face check: on/off, and the thresholds (tuned with `npm run faces:eval`). */
    faceCheck: { enabled: boolean; minScore: number; minArea: number };
  };
  /** Match expiry, the unanswered-match cap and the repeated-ghosting ladder (plan 13). */
  matches: MatchRules;
  /** Push notifications (plan 15). */
  push: { provider: 'expo' | 'mock' | 'off' };
  /** Moderation and appeals (plan 14). */
  moderation: {
    /** HMAC key for `banned_identities`; undefined in production when unset (bans can't be finalised). */
    hashSecret: string | undefined;
    /** Moderation records and ban hashes are deleted this long after they're made. */
    retentionMs: number;
    /** Days a member has to appeal a ban before the account is deleted. */
    banAppealDays: number;
  };
  /** The raw validated env, for adapters that need a secret. Never log this object. */
  secrets: Pick<
    Env,
    | 'REVENUECAT_SECRET_API_KEY'
    | 'REVENUECAT_WEBHOOK_AUTH'
    | 'OPENAI_API_KEY'
    | 'STORAGE_ACCESS_KEY'
    | 'STORAGE_SECRET_KEY'
    | 'ACCESS_TOKEN_SECRET'
    | 'REFRESH_TOKEN_PEPPER'
    | 'EXPO_ACCESS_TOKEN'
    | 'EMAIL_APP_PASSWORD'
    | 'REVIEW_PASSWORD'
  >;
}

export function buildConfig(env: Env): AppConfig {
  const isProduction = env.NODE_ENV === 'production';
  const ephemeral = () => (isProduction ? undefined : randomBytes(32).toString('base64url'));
  const sessionsFromEnv = Boolean(env.ACCESS_TOKEN_SECRET && env.REFRESH_TOKEN_PEPPER);
  const accessSecret = sessionsFromEnv ? env.ACCESS_TOKEN_SECRET : ephemeral();
  const refreshPepper = sessionsFromEnv ? env.REFRESH_TOKEN_PEPPER : ephemeral();
  return {
    env: env.NODE_ENV,
    deployEnv: env.DEPLOY_ENV,
    fixturesAllowed: !isProduction || env.DEPLOY_ENV === 'staging',
    isProduction,
    host: env.HOST,
    port: env.PORT,
    logLevel: env.LOG_LEVEL,
    publicApiUrl: env.PUBLIC_API_URL,
    mongo: {
      uri: env.MONGODB_URI,
      serverSelectionTimeoutMs: env.MONGODB_SERVER_SELECTION_TIMEOUT_MS,
      // Never let Mongoose build indexes implicitly in production; use explicit index scripts.
      autoIndex: env.MONGODB_AUTO_INDEX ?? !isProduction,
    },
    http: {
      corsOrigins: env.CORS_ORIGINS,
      trustProxy: env.TRUST_PROXY,
      bodyLimit: env.BODY_LIMIT,
      rateLimit: { windowMs: env.RATE_LIMIT_WINDOW_MS, max: env.RATE_LIMIT_MAX },
      requestTimeoutMs: env.REQUEST_TIMEOUT_MS,
      shutdownTimeoutMs: env.SHUTDOWN_TIMEOUT_MS,
      apiDocsEnabled: env.API_DOCS_ENABLED ?? !isProduction,
    },
    auth: {
      issuer: env.AUTH_ISSUER,
      audience: env.AUTH_AUDIENCE,
      jwksUrl: env.AUTH_JWKS_URL,
      configured: Boolean(env.AUTH_ISSUER && env.AUTH_AUDIENCE && env.AUTH_JWKS_URL),
    },
    sessions: {
      configured: Boolean(accessSecret && refreshPepper),
      issuer: env.PUBLIC_API_URL ?? 'api-blinger',
      audience: 'blinger-app',
      accessTokenTtlSeconds: 15 * 60,
      refreshTokenTtlDays: 30,
      bcryptCost: env.NODE_ENV === 'test' ? 4 : 12,
    },
    identity: { appleAudiences: env.APPLE_AUDIENCES, googleClientIds: env.GOOGLE_CLIENT_IDS },
    revenueCat: {
      configured: Boolean(env.REVENUECAT_SECRET_API_KEY && env.REVENUECAT_PROJECT_ID),
      environment: env.REVENUECAT_ENVIRONMENT,
      projectId: env.REVENUECAT_PROJECT_ID,
      allowedAppIds: env.REVENUECAT_ALLOWED_APP_IDS,
      sandboxTesterEmails: [
        ...(env.REVIEW_EMAIL ? [env.REVIEW_EMAIL] : []),
        ...env.REVENUECAT_SANDBOX_TESTERS,
      ],
    },
    ai: {
      enabled: env.AI_ENABLED,
      model: env.OPENAI_MODEL ?? DEFAULT_AI_MODEL,
      monthlyBudget: env.AI_MONTHLY_BUDGET,
      prices: { inputPerM: env.AI_PRICE_INPUT_PER_M, outputPerM: env.AI_PRICE_OUTPUT_PER_M },
      regions: {
        check: env.AI_REGION_CHECK ?? (isProduction ? 'enforce' : 'off'),
        storeCountry: env.AI_REGION_STORE_COUNTRY,
        blocked: env.AI_BLOCKED_COUNTRIES.map((c) => c.toUpperCase()),
        testIp: env.AI_REGION_TEST_IP,
        dbPath: env.GEOIP_DB_PATH ?? 'data/dbip-country-lite.mmdb',
      },
    },
    ageAssurance: {
      mode: env.AGE_ASSURANCE_MODE ?? (isProduction ? 'risk' : 'off'),
      checkUnder: env.AGE_CHECK_UNDER,
      monthlyBudget: env.AGE_CHECK_MONTHLY_BUDGET,
      pricePerCheck: env.AGE_CHECK_PRICE,
      didit:
        env.DIDIT_API_KEY && env.DIDIT_WEBHOOK_SECRET && env.DIDIT_WORKFLOW_ID
          ? {
              apiKey: env.DIDIT_API_KEY,
              webhookSecret: env.DIDIT_WEBHOOK_SECRET,
              workflowId: env.DIDIT_WORKFLOW_ID,
            }
          : undefined,
    },
    storage: { configured: Boolean(env.STORAGE_BUCKET && env.STORAGE_ENDPOINT), bucket: env.STORAGE_BUCKET },
    qstash: {
      url: env.QSTASH_URL ?? 'https://qstash-eu-central-1.upstash.io',
      token: env.QSTASH_TOKEN,
      signingKeys:
        env.QSTASH_CURRENT_SIGNING_KEY && env.QSTASH_NEXT_SIGNING_KEY
          ? { current: env.QSTASH_CURRENT_SIGNING_KEY, next: env.QSTASH_NEXT_SIGNING_KEY }
          : undefined,
    },
    welcomeEmail: { enabled: env.WELCOME_EMAIL_ENABLED, logoUrl: env.WELCOME_EMAIL_LOGO_URL },
    mail: {
      // Like api-oq-agile-athletes: setting EMAIL_USER and EMAIL_APP_PASSWORD is enough to use Gmail.
      transport: env.MAIL_TRANSPORT ?? (env.EMAIL_USER ? 'gmail' : isProduction ? 'none' : 'log'),
      user: env.EMAIL_USER,
      // Gmail sends from the account itself; MAIL_FROM only changes the display name (or a verified alias).
      from:
        env.MAIL_FROM ?? (env.EMAIL_USER ? `Blinger <${env.EMAIL_USER}>` : 'Blinger <no-reply@localhost>'),
      reviewEmail: env.REVIEW_EMAIL,
    },
    photos: {
      urlSecret: env.PHOTO_URL_SECRET ?? ephemeral(),
      defaultStatus: env.PHOTO_DEFAULT_STATUS,
      urlTtlSeconds: 60 * 60,
      faceCheck: { enabled: env.FACE_CHECK === 'on', minScore: 0.8, minArea: 0.03 },
    },
    matches: {
      firstMessageMs: env.MATCH_FIRST_MESSAGE_HOURS * HOUR_MS,
      inactiveMs: env.MATCH_INACTIVE_HOURS * HOUR_MS,
      expiryStartsAt: env.MATCH_EXPIRY_STARTS_AT ? new Date(env.MATCH_EXPIRY_STARTS_AT) : null,
      ...MATCH_LADDER,
    },
    push: { provider: env.PUSH_PROVIDER ?? (isProduction ? 'expo' : 'mock') },
    moderation: {
      // A fixed key outside production (not random per process: the CLI and the API must agree).
      hashSecret:
        env.MODERATION_HASH_SECRET ?? (isProduction ? undefined : 'development-only-moderation-hash-key'),
      retentionMs: env.SAFETY_RETENTION_DAYS * 24 * HOUR_MS,
      banAppealDays: 14,
    },
    secrets: {
      REVENUECAT_SECRET_API_KEY: env.REVENUECAT_SECRET_API_KEY,
      REVENUECAT_WEBHOOK_AUTH: env.REVENUECAT_WEBHOOK_AUTH,
      OPENAI_API_KEY: env.OPENAI_API_KEY,
      STORAGE_ACCESS_KEY: env.STORAGE_ACCESS_KEY,
      STORAGE_SECRET_KEY: env.STORAGE_SECRET_KEY,
      ACCESS_TOKEN_SECRET: accessSecret,
      REFRESH_TOKEN_PEPPER: refreshPepper,
      EXPO_ACCESS_TOKEN: env.EXPO_ACCESS_TOKEN,
      EMAIL_APP_PASSWORD: env.EMAIL_APP_PASSWORD,
      REVIEW_PASSWORD: env.REVIEW_PASSWORD,
    },
  };
}

export function loadConfig(source: Record<string, string | undefined> = process.env): AppConfig {
  return buildConfig(parseEnv(source));
}
