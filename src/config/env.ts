import { z } from 'zod';

/**
 * Environment contract. Validated once at startup; the process refuses to start on invalid input.
 * Error messages name the offending variables but never echo their values (they may be secrets).
 */

const emptyToUndefined = (value: unknown) =>
  typeof value === 'string' && value.trim() === '' ? undefined : value;

const optionalString = z.preprocess(emptyToUndefined, z.string().trim().min(1).optional());
const optionalUrl = z.preprocess(emptyToUndefined, z.url().optional());
const bool = (fallback: boolean) => z.preprocess(emptyToUndefined, z.stringbool().default(fallback));
const int = (fallback: number, min: number, max: number) =>
  z.preprocess(emptyToUndefined, z.coerce.number().int().min(min).max(max).default(fallback));

const csv = z.preprocess(
  emptyToUndefined,
  z
    .string()
    .optional()
    .transform((value) =>
      (value ?? '')
        .split(',')
        .map((item) => item.trim())
        .filter(Boolean),
    ),
);

/** Express `trust proxy`: false, true, a hop count, or a comma-separated list of subnets/keywords. */
const trustProxy = z.preprocess(
  emptyToUndefined,
  z
    .string()
    .default('false')
    .transform((value): boolean | number | string => {
      if (value === 'true') return true;
      if (value === 'false') return false;
      if (/^\d+$/.test(value)) return Number(value);
      return value;
    }),
);

export const envSchema = z
  .object({
    NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
    HOST: z.string().default('0.0.0.0'),
    PORT: int(5000, 1, 65535),
    LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).default('info'),
    PUBLIC_API_URL: optionalUrl,

    // Database
    MONGODB_URI: z
      .string()
      .trim()
      .regex(/^mongodb(\+srv)?:\/\//, 'must be a mongodb:// or mongodb+srv:// connection string'),
    MONGODB_SERVER_SELECTION_TIMEOUT_MS: int(5_000, 500, 60_000),
    MONGODB_AUTO_INDEX: z.preprocess(emptyToUndefined, z.stringbool().optional()),

    // HTTP hardening
    CORS_ORIGINS: csv,
    TRUST_PROXY: trustProxy,
    BODY_LIMIT: z
      .string()
      .regex(/^\d+(b|kb|mb)$/i, 'must look like 100kb')
      .default('100kb'),
    RATE_LIMIT_WINDOW_MS: int(60_000, 1_000, 3_600_000),
    RATE_LIMIT_MAX: int(120, 1, 100_000),
    REQUEST_TIMEOUT_MS: int(30_000, 1_000, 300_000),
    SHUTDOWN_TIMEOUT_MS: int(10_000, 1_000, 120_000),
    API_DOCS_ENABLED: z.preprocess(emptyToUndefined, z.stringbool().optional()),

    // Identity (managed provider preferred; decision pending)
    AUTH_ISSUER: optionalString,
    AUTH_AUDIENCE: optionalString,
    AUTH_JWKS_URL: optionalUrl,
    // Blinger sessions (POST /auth/:provider). Both secrets >= 32 chars; unset = sign-in disabled in production.
    ACCESS_TOKEN_SECRET: optionalString,
    REFRESH_TOKEN_PEPPER: optionalString,
    // Sign in with Apple / Google: accepted ID-token audiences (bundle IDs / OAuth client IDs).
    APPLE_AUDIENCES: csv,
    GOOGLE_CLIENT_IDS: csv,

    // Optional infrastructure
    REDIS_URL: optionalUrl,

    // Object storage (private bucket)
    STORAGE_ENDPOINT: optionalUrl,
    STORAGE_BUCKET: optionalString,
    STORAGE_REGION: optionalString,
    STORAGE_ACCESS_KEY: optionalString,
    STORAGE_SECRET_KEY: optionalString,

    // Profile photos: signs the short-lived image URLs. Unset in production: photo uploads and images return 503.
    PHOTO_URL_SECRET: optionalString,
    // New uploads start visible (owner's decision, 2026-12-04) or pending review once moderation exists.
    PHOTO_DEFAULT_STATUS: z.enum(['visible', 'pending']).default('visible'),
    // Main photo face check (YuNet). `off` only for machines that can't load the model: every photo is
    // then `unchecked` and any photo can be the main one.
    FACE_CHECK: z.enum(['on', 'off']).default('on'),

    // Match expiry (plan 13): hours to send a first message, and hours of silence after the last
    // message. Fractions are allowed so a local test can use minutes. Deadlines never start before the
    // rollout, which the server records itself (app_settings); MATCH_EXPIRY_STARTS_AT only overrides it.
    MATCH_FIRST_MESSAGE_HOURS: z.preprocess(
      emptyToUndefined,
      z.coerce.number().positive().max(720).default(48),
    ),
    MATCH_INACTIVE_HOURS: z.preprocess(emptyToUndefined, z.coerce.number().positive().max(720).default(96)),
    MATCH_EXPIRY_STARTS_AT: z.preprocess(emptyToUndefined, z.iso.datetime().optional()),

    // Moderation (plan 14). The key for ban hashes (HMAC of sign-in identities): unset in production
    // means bans can't be finalised; outside production a fixed development key is used so the CLI and
    // the API agree. Moderation records and ban hashes are kept this many days after they're made.
    MODERATION_HASH_SECRET: optionalString,
    SAFETY_RETENTION_DAYS: z.preprocess(
      emptyToUndefined,
      z.coerce.number().int().min(30).max(3650).default(730),
    ),

    // RevenueCat (server-side only)
    REVENUECAT_SECRET_API_KEY: optionalString,
    REVENUECAT_WEBHOOK_AUTH: optionalString,
    REVENUECAT_PROJECT_ID: optionalString,
    REVENUECAT_ALLOWED_APP_IDS: csv,
    REVENUECAT_ENVIRONMENT: z.enum(['sandbox', 'production']).default('sandbox'),
    // Extra tester emails whose sandbox (TestFlight / licence-tester) purchases count in production; REVIEW_EMAIL is always included.
    REVENUECAT_SANDBOX_TESTERS: csv,

    // Spark Coach (AI) — disabled unless explicitly enabled
    AI_ENABLED: bool(false),
    OPENAI_API_KEY: optionalString,
    OPENAI_MODEL: optionalString,
    /** US dollars a calendar month (UTC); Spark Coach pauses for everyone when it's reached. */
    AI_MONTHLY_BUDGET: z.preprocess(emptyToUndefined, z.coerce.number().min(0).default(0)),
    // Plan 18: Spark Coach only where OpenAI supports it. Default: enforce in production, off elsewhere.
    AI_REGION_CHECK: z.preprocess(emptyToUndefined, z.enum(['enforce', 'off']).optional()),
    // Temporary (2026-12-11): optional = the IP country alone decides when the app sends no store country
    // (Android builds up to 1.0 can miss it). A store country that is sent is still checked. Back to required
    // once a build that retries the store country is live.
    AI_REGION_STORE_COUNTRY: z.preprocess(
      emptyToUndefined,
      z.enum(['required', 'optional']).default('optional'),
    ),
    // Extra ISO alpha-2 codes to refuse (can only take countries away from the supported list).
    AI_BLOCKED_COUNTRIES: csv,
    // Development only: the client address to look up instead of the real one (refused in production).
    AI_REGION_TEST_IP: optionalString,
    // DB-IP Lite country database (npm run geo:update). Default data/dbip-country-lite.mmdb.
    GEOIP_DB_PATH: optionalString,
    /** US dollars per million tokens, for the budget. Defaults: gpt-6-luna on 2026-12-08. */
    AI_PRICE_INPUT_PER_M: z.preprocess(emptyToUndefined, z.coerce.number().min(0).default(0.1)),
    AI_PRICE_OUTPUT_PER_M: z.preprocess(emptyToUndefined, z.coerce.number().min(0).default(0.5)),

    // Age assurance (plan 22). off = no checks (development and test only); risk = the backend rules decide
    // who must pass a photo-ID check; everyone = every member must pass one. Default: risk in production.
    AGE_ASSURANCE_MODE: z.preprocess(emptyToUndefined, z.enum(['off', 'risk', 'everyone']).optional()),
    // Members whose declared age is under this must pass a check in risk mode.
    AGE_CHECK_UNDER: int(25, 19, 99),
    /** US dollars a calendar month (UTC); new checks wait when it's reached. Nobody is let through. */
    AGE_CHECK_MONTHLY_BUDGET: z.preprocess(emptyToUndefined, z.coerce.number().min(0).default(0)),
    /** US dollars counted per check started (Didit list price for its ID check on 2026-12-11). */
    AGE_CHECK_PRICE: z.preprocess(emptyToUndefined, z.coerce.number().min(0).default(0.33)),
    // Didit (the age-check provider): the application's API key, its webhook secret and the ID workflow.
    DIDIT_API_KEY: optionalString,
    DIDIT_WEBHOOK_SECRET: optionalString,
    DIDIT_WORKFLOW_ID: optionalString,

    // Push notifications (plan 15). expo = Expo Push Service; mock = record only; off = never send.
    // Default: expo in production, mock elsewhere. The token is needed only if push security is on in Expo.
    PUSH_PROVIDER: z.enum(['expo', 'mock', 'off']).optional(),
    EXPO_ACCESS_TOKEN: optionalString,

    // Email sign-in codes. gmail = Gmail through nodemailer; log = print codes (development only).
    // Unset: development logs codes; production turns email sign-in off (503).
    // staging = the current service before launch: FICTIONAL fixtures shown and seeding allowed.
    // Missing means production (fails safe). Switch to production before real members can sign up.
    DEPLOY_ENV: z.preprocess(emptyToUndefined, z.enum(['production', 'staging']).default('production')),
    MAIL_TRANSPORT: z.preprocess(emptyToUndefined, z.enum(['gmail', 'log']).optional()),
    MAIL_FROM: optionalString,
    // Gmail through nodemailer, as in api-oq-agile-athletes: the account and a Google app password.
    EMAIL_USER: z.preprocess(emptyToUndefined, z.email().optional()),
    EMAIL_APP_PASSWORD: optionalString,
    // Plan 19: the welcome email, delivered through Upstash QStash (as in api-oq-agile-athletes).
    QSTASH_URL: optionalUrl,
    QSTASH_TOKEN: optionalString,
    QSTASH_CURRENT_SIGNING_KEY: optionalString,
    QSTASH_NEXT_SIGNING_KEY: optionalString,
    WELCOME_EMAIL_ENABLED: bool(true),
    WELCOME_EMAIL_LOGO_URL: optionalUrl,
    // App Review account: this one address signs in with this password (no sign-up, no email sent).
    REVIEW_EMAIL: z.preprocess(emptyToUndefined, z.email().optional()),
    REVIEW_PASSWORD: z.preprocess(
      emptyToUndefined,
      z.string().min(10, 'must be at least 10 characters').max(128).optional(),
    ),
  })
  .superRefine((env, ctx) => {
    const issue = (path: string, message: string) => {
      ctx.addIssue({ code: 'custom', path: [path], message });
    };

    if (env.AI_ENABLED) {
      if (!env.OPENAI_API_KEY) issue('OPENAI_API_KEY', 'is required when AI_ENABLED=true');
      if (env.AI_MONTHLY_BUDGET <= 0) issue('AI_MONTHLY_BUDGET', 'must be > 0 when AI_ENABLED=true');
      if (env.NODE_ENV === 'production' && env.AI_REGION_CHECK === 'off') {
        issue('AI_REGION_CHECK', 'must be enforce in production while AI_ENABLED=true');
      }
    }
    if (env.NODE_ENV === 'production' && env.AGE_ASSURANCE_MODE === 'off') {
      issue('AGE_ASSURANCE_MODE', 'must be risk or everyone in production');
    }
    if (env.NODE_ENV === 'production' && env.AGE_ASSURANCE_MODE !== 'off') {
      if (!env.DIDIT_API_KEY) issue('DIDIT_API_KEY', 'is required in production (age assurance)');
      if (!env.DIDIT_WEBHOOK_SECRET)
        issue('DIDIT_WEBHOOK_SECRET', 'is required in production (age assurance)');
      if (!env.DIDIT_WORKFLOW_ID) issue('DIDIT_WORKFLOW_ID', 'is required in production (age assurance)');
      if (env.AGE_CHECK_MONTHLY_BUDGET <= 0)
        issue('AGE_CHECK_MONTHLY_BUDGET', 'must be > 0 in production (age assurance)');
    }
    if (
      [env.DIDIT_API_KEY, env.DIDIT_WEBHOOK_SECRET, env.DIDIT_WORKFLOW_ID].filter(Boolean).length % 3 !==
      0
    ) {
      issue(
        'DIDIT_WORKFLOW_ID',
        'DIDIT_API_KEY, DIDIT_WEBHOOK_SECRET and DIDIT_WORKFLOW_ID must be set together',
      );
    }
    if (Boolean(env.EMAIL_USER) !== Boolean(env.EMAIL_APP_PASSWORD)) {
      issue('EMAIL_APP_PASSWORD', 'EMAIL_USER and EMAIL_APP_PASSWORD must be set together');
    }
    if (env.MAIL_TRANSPORT === 'gmail' && !env.EMAIL_USER) {
      issue('EMAIL_USER', 'EMAIL_USER and EMAIL_APP_PASSWORD are required when MAIL_TRANSPORT=gmail');
    }
    if (Boolean(env.REVIEW_EMAIL) !== Boolean(env.REVIEW_PASSWORD)) {
      issue('REVIEW_PASSWORD', 'REVIEW_EMAIL and REVIEW_PASSWORD must be set together');
    }
    if (Boolean(env.QSTASH_CURRENT_SIGNING_KEY) !== Boolean(env.QSTASH_NEXT_SIGNING_KEY)) {
      issue(
        'QSTASH_NEXT_SIGNING_KEY',
        'QSTASH_CURRENT_SIGNING_KEY and QSTASH_NEXT_SIGNING_KEY must be set together',
      );
    }
    if (env.NODE_ENV === 'production' && env.QSTASH_TOKEN && !env.QSTASH_CURRENT_SIGNING_KEY) {
      issue('QSTASH_CURRENT_SIGNING_KEY', 'QSTASH_TOKEN in production needs both QStash signing keys');
    }
    if (env.WELCOME_EMAIL_LOGO_URL !== undefined && !env.WELCOME_EMAIL_LOGO_URL.startsWith('https://')) {
      issue('WELCOME_EMAIL_LOGO_URL', 'must be an https URL');
    }
    if (env.NODE_ENV === 'production' && env.AI_REGION_TEST_IP !== undefined) {
      issue('AI_REGION_TEST_IP', 'must not be set in production');
    }
    for (const code of env.AI_BLOCKED_COUNTRIES) {
      if (!/^[A-Za-z]{2}$/.test(code))
        issue('AI_BLOCKED_COUNTRIES', 'must be ISO 3166-1 alpha-2 codes, e.g. CN,HK');
    }
    if (env.NODE_ENV === 'production' && env.MAIL_TRANSPORT === 'log') {
      issue('MAIL_TRANSPORT', 'must not be log in production (codes would be written to logs)');
    }
    if (env.REVENUECAT_SECRET_API_KEY && !env.REVENUECAT_PROJECT_ID) {
      issue(
        'REVENUECAT_PROJECT_ID',
        'is required when REVENUECAT_SECRET_API_KEY is set (API v2 is project-scoped)',
      );
    }
    const authSet = [env.AUTH_ISSUER, env.AUTH_AUDIENCE, env.AUTH_JWKS_URL].filter(Boolean).length;
    if (authSet > 0 && authSet < 3) {
      issue('AUTH_JWKS_URL', 'AUTH_ISSUER, AUTH_AUDIENCE and AUTH_JWKS_URL must be set together');
    }
    if (env.REVENUECAT_WEBHOOK_AUTH !== undefined && env.REVENUECAT_WEBHOOK_AUTH.length < 32) {
      issue('REVENUECAT_WEBHOOK_AUTH', 'must be at least 32 characters');
    }
    if (env.MODERATION_HASH_SECRET !== undefined && env.MODERATION_HASH_SECRET.length < 32) {
      issue('MODERATION_HASH_SECRET', 'must be at least 32 characters');
    }
    if (env.NODE_ENV === 'production' && env.MODERATION_HASH_SECRET === undefined) {
      issue('MODERATION_HASH_SECRET', 'is required in production (bans could not block re-signup)');
    }
    if (env.PHOTO_URL_SECRET !== undefined && env.PHOTO_URL_SECRET.length < 32) {
      issue('PHOTO_URL_SECRET', 'must be at least 32 characters');
    }
    if (env.ACCESS_TOKEN_SECRET !== undefined && env.ACCESS_TOKEN_SECRET.length < 32) {
      issue('ACCESS_TOKEN_SECRET', 'must be at least 32 characters');
    }
    if (env.REFRESH_TOKEN_PEPPER !== undefined && env.REFRESH_TOKEN_PEPPER.length < 32) {
      issue('REFRESH_TOKEN_PEPPER', 'must be at least 32 characters');
    }
    if (Boolean(env.ACCESS_TOKEN_SECRET) !== Boolean(env.REFRESH_TOKEN_PEPPER)) {
      issue('REFRESH_TOKEN_PEPPER', 'ACCESS_TOKEN_SECRET and REFRESH_TOKEN_PEPPER must be set together');
    }

    if (env.NODE_ENV === 'production') {
      if (!env.PUBLIC_API_URL?.startsWith('https://'))
        issue('PUBLIC_API_URL', 'must be an https:// URL in production');
      if (env.CORS_ORIGINS.some((origin) => origin === '*'))
        issue('CORS_ORIGINS', 'must not contain * in production');
      for (const origin of env.CORS_ORIGINS) {
        if (!origin.startsWith('https://'))
          issue('CORS_ORIGINS', 'must list https:// origins only in production');
      }
      if (env.API_DOCS_ENABLED === true) issue('API_DOCS_ENABLED', 'must not be enabled in production');
      if (env.REVENUECAT_SECRET_API_KEY && !env.REVENUECAT_WEBHOOK_AUTH) {
        issue('REVENUECAT_WEBHOOK_AUTH', 'is required when RevenueCat is configured in production');
      }
    }
  });

export type Env = z.infer<typeof envSchema>;

export class ConfigError extends Error {
  constructor(readonly problems: string[]) {
    super(`Invalid environment configuration:\n  - ${problems.join('\n  - ')}`);
    this.name = 'ConfigError';
  }
}

/** Parse an environment map. Throws ConfigError listing variable names and rules only, never values. */
export function parseEnv(source: Record<string, string | undefined>): Env {
  const result = envSchema.safeParse(source);
  if (!result.success) {
    const problems = result.error.issues.map((issue) => {
      const key = issue.path.join('.') || '(root)';
      const message =
        issue.code === 'custom' || issue.code === 'invalid_format' ? issue.message : 'is missing or invalid';
      return `${key} ${message}`;
    });
    throw new ConfigError([...new Set(problems)]);
  }
  return result.data;
}
