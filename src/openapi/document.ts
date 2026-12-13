import { registerAuthDocs } from '../modules/auth/auth.openapi.js';
import { registerMatchesDocs } from '../modules/matches/matches.openapi.js';
import { registerPhotosDocs } from '../modules/photos/photos.openapi.js';
import { registerMatchingDocs } from '../modules/matching/matching.openapi.js';
import { registerConsentDocs } from '../modules/consent/consent.openapi.js';
import { registerNotificationsDocs } from '../modules/notifications/notifications.openapi.js';
import { registerProfilesDocs } from '../modules/profiles/profiles.openapi.js';
import { registerModerationDocs } from '../modules/moderation/moderation.openapi.js';
import { registerSafetyDocs } from '../modules/safety/safety.openapi.js';
import { registerHealthDocs } from '../modules/health/health.openapi.js';
import { registerMetaDocs } from '../modules/meta/meta.openapi.js';
import { registerAiDocs } from '../modules/ai/ai.openapi.js';
import { registerAgeAssuranceDocs } from '../modules/age-assurance/age-assurance.openapi.js';
import { registerSubscriptionsDocs } from '../modules/subscriptions/subscriptions.openapi.js';
import { registerUsageDocs } from '../modules/usage/usage.openapi.js';
import { registerUsersDocs } from '../modules/users/users.openapi.js';
import { registerWebhooksDocs } from '../modules/webhooks/webhooks.openapi.js';
import { buildOpenApiDocument, type DocsRegistrar } from './registry.js';

/** Every module that exposes routes adds its registrar here. The document is the API source of truth. */
export const docsRegistrars: DocsRegistrar[] = [
  registerHealthDocs,
  registerMetaDocs,
  registerAuthDocs,
  registerUsersDocs,
  registerSubscriptionsDocs,
  registerUsageDocs,
  registerProfilesDocs,
  registerConsentDocs,
  registerMatchingDocs,
  registerMatchesDocs,
  registerPhotosDocs,
  registerSafetyDocs,
  registerModerationDocs,
  registerNotificationsDocs,
  registerAiDocs,
  registerAgeAssuranceDocs,
  registerWebhooksDocs,
];

export function createOpenApiDocument(serverUrl?: string) {
  return buildOpenApiDocument(docsRegistrars, serverUrl);
}
