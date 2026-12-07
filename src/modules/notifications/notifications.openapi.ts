import type { OpenAPIRegistry } from '@asteasolutions/zod-to-openapi';
import { authErrors, bearer } from '../../openapi/common.js';
import { dataEnvelope, errorResponse, z } from '../../openapi/registry.js';
import { PUSH_PLATFORMS } from './notification.model.js';

const json = (schema: z.ZodType) => ({ content: { 'application/json': { schema } } });

const PrefsSchema = z
  .object({ matches: z.boolean(), messages: z.boolean(), reminders: z.boolean() })
  .openapi('NotificationPreferences');

export function registerNotificationsDocs(registry: OpenAPIRegistry) {
  const description =
    'Push notifications (plan 15): new match, new message (at most one per match per 15 minutes), a match waiting on you, and an update about your account. Fixed, nameless text only.';
  registry.registerPath({
    method: 'put',
    path: '/api/v1/notifications/device',
    tags: ['Notifications'],
    summary: 'Register this phone’s Expo push token (after the member opts in)',
    description,
    security: bearer,
    request: { body: json(z.object({ token: z.string(), platform: z.enum(PUSH_PLATFORMS) })) },
    responses: { 204: { description: 'Registered' }, 400: errorResponse('VALIDATION_ERROR'), ...authErrors },
  });
  registry.registerPath({
    method: 'delete',
    path: '/api/v1/notifications/device',
    tags: ['Notifications'],
    summary: 'Stop pushes to this phone (opt-out or sign-out)',
    security: bearer,
    request: { body: json(z.object({ token: z.string() })) },
    responses: { 204: { description: 'Removed (also when it was not registered)' }, ...authErrors },
  });
  registry.registerPath({
    method: 'get',
    path: '/api/v1/notifications/preferences',
    tags: ['Notifications'],
    summary: 'Your notification switches (all on by default)',
    security: bearer,
    responses: { 200: { description: 'Switches', ...json(dataEnvelope(PrefsSchema)) }, ...authErrors },
  });
  registry.registerPath({
    method: 'put',
    path: '/api/v1/notifications/preferences',
    tags: ['Notifications'],
    summary: 'Change one or more switches',
    security: bearer,
    request: { body: json(PrefsSchema.partial()) },
    responses: {
      200: { description: 'Saved', ...json(dataEnvelope(PrefsSchema)) },
      400: errorResponse('VALIDATION_ERROR'),
      ...authErrors,
    },
  });
}
