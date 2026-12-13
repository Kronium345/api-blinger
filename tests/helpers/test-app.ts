import { Writable } from 'node:stream';
import mongoose from 'mongoose';
import { vi } from 'vitest';
import { createApp } from '../../src/app.js';
import { loadConfig, type AppConfig } from '../../src/config/index.js';
import { createProviders, createServices, type AppDependencies } from '../../src/container.js';
import { fixedClock } from '../../src/lib/clock.js';
import { createLogger } from '../../src/lib/logger.js';

/** Minimal valid env for tests. The URI points at a non-resolvable host: nothing connects to it. */
export const TEST_ENV = {
  NODE_ENV: 'test',
  MONGODB_URI: 'mongodb://db.test.invalid:27017/blinger_test',
  LOG_LEVEL: 'info',
  CORS_ORIGINS: 'http://localhost:8081',
};

/** Plan 22: the age-check settings production requires (FICTIONAL values; nothing calls Didit in tests). */
export const AGE_ASSURANCE_PROD = {
  DIDIT_API_KEY: 'test-didit-key',
  DIDIT_WEBHOOK_SECRET: 'test-didit-webhook-secret',
  DIDIT_WORKFLOW_ID: 'test-didit-workflow',
  AGE_CHECK_MONTHLY_BUDGET: '10',
};

export function testConfig(overrides: Record<string, string> = {}): AppConfig {
  return loadConfig({ ...TEST_ENV, ...overrides });
}

/** Logger that captures JSON lines in memory so tests can assert on (redacted) output. */
export function captureLogger(level = 'info') {
  const lines: string[] = [];
  const stream = new Writable({
    write(chunk: Buffer, _enc, callback) {
      lines.push(...chunk.toString('utf8').split('\n').filter(Boolean));
      callback();
    },
  });
  return { logger: createLogger({ level }, stream), lines };
}

export function buildTestApp(
  options: { env?: Record<string, string>; dbUp?: boolean; deps?: Partial<AppDependencies> } = {},
) {
  const config = testConfig(options.env);
  const { logger, lines } = captureLogger();
  const clock = fixedClock('2026-01-15T12:00:00.000Z');
  const database = { ping: vi.fn(() => Promise.resolve(options.dbUp ?? true)) };
  const providers = createProviders(config, clock);
  // An unopened connection: fast tests never reach the database (bufferCommands is off, so it fails fast).
  const services = createServices({
    config,
    connection: mongoose.createConnection(),
    providers,
    clock,
    logger,
  });
  const deps: AppDependencies = {
    config,
    logger,
    clock,
    database,
    providers,
    services,
    runtime: { shuttingDown: false },
    ...options.deps,
  };
  return { app: createApp(deps), deps, database, logLines: lines };
}
