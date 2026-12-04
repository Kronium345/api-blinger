import type { AppConfig } from './config/index.js';
import type { DatabaseHealth } from './database/mongo.js';
import { createMockAiProvider } from './integrations/openai/ai.mock.js';
import { disabledAiProvider, type AiProvider } from './integrations/openai/ai.provider.js';
import { createMockPushProvider } from './integrations/expo/push.mock.js';
import { disabledPushProvider, type PushProvider } from './integrations/expo/push.provider.js';
import { createMockRevenueCatProvider } from './integrations/revenuecat/revenuecat.mock.js';
import {
  disabledRevenueCatProvider,
  type RevenueCatProvider,
} from './integrations/revenuecat/revenuecat.provider.js';
import { createMockStorageProvider } from './integrations/storage/storage.mock.js';
import { disabledStorageProvider, type StorageProvider } from './integrations/storage/storage.provider.js';
import { systemClock, type Clock } from './lib/clock.js';
import type { Logger } from './lib/logger.js';
import { createMockIdentityProvider } from './modules/auth/identity-provider.mock.js';
import { disabledIdentityProvider, type IdentityProvider } from './modules/auth/identity-provider.js';

export interface Providers {
  identity: IdentityProvider;
  storage: StorageProvider;
  revenueCat: RevenueCatProvider;
  ai: AiProvider;
  push: PushProvider;
}

/** Process-level state shared with health checks. */
export interface RuntimeState {
  shuttingDown: boolean;
}

/** Everything the HTTP app needs. Tests build this directly with fakes. */
export interface AppDependencies {
  config: AppConfig;
  logger: Logger;
  clock: Clock;
  database: DatabaseHealth;
  providers: Providers;
  runtime: RuntimeState;
}

/**
 * Phase 1 provider wiring. No live adapters exist yet, so:
 *  - development/test: in-memory mocks (fictional data, no network, no spend);
 *  - production: disabled adapters that fail closed with "not configured".
 * Real adapters are added per phase behind the same interfaces and only with approval.
 */
export function createProviders(config: AppConfig, clock: Clock = systemClock): Providers {
  if (config.isProduction) {
    return {
      identity: disabledIdentityProvider,
      storage: disabledStorageProvider,
      revenueCat: disabledRevenueCatProvider,
      ai: disabledAiProvider,
      push: disabledPushProvider,
    };
  }
  return {
    identity: createMockIdentityProvider(),
    storage: createMockStorageProvider(clock),
    revenueCat: createMockRevenueCatProvider(config.revenueCat.environment, clock),
    ai: config.ai.enabled ? createMockAiProvider() : disabledAiProvider,
    push: createMockPushProvider(),
  };
}
