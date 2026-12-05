import type { OpenAPIRegistry } from '@asteasolutions/zod-to-openapi';
import { authErrors, bearer } from '../../openapi/common.js';
import { dataEnvelope, errorResponse, z } from '../../openapi/registry.js';
import { GENDERS, RELATIONSHIP_GOALS, SHOW_ME } from './profile.model.js';

const json = (schema: z.ZodType) => ({ content: { 'application/json': { schema } } });

const MyProfileSchema = z
  .object({
    id: z.string(),
    displayName: z.string(),
    birthDate: z
      .string()
      .nullable()
      .openapi({ description: 'YYYY-MM-DD. Only ever returned to its owner; locked after onboarding.' }),
    age: z.number().int(),
    areaId: z.string().nullable(),
    areaLabel: z.string(),
    bio: z.string(),
    goals: z.array(z.enum(RELATIONSHIP_GOALS)),
    gender: z
      .enum(GENDERS)
      .nullable()
      .openapi({ description: 'Shown on your profile. null on profiles from before it was asked.' }),
    showMe: z.enum(SHOW_ME).nullable().openapi({
      description: 'Private: only you see it. Used only to choose who you see and who sees you.',
    }),
    interests: z.array(z.string()).openapi({ description: 'From the curated list.' }),
    customInterests: z.array(z.string()).openapi({ description: 'The member’s own tags (up to 3).' }),
    prompt: z
      .object({ questionId: z.string().nullable(), question: z.string(), answer: z.string() })
      .nullable(),
    agreementVersion: z
      .string()
      .nullable()
      .openapi({ description: 'Latest Terms version accepted; compare with /profiles/options.' }),
  })
  .openapi('MyProfile');

const ProfileOptionsSchema = z
  .object({
    areas: z
      .array(z.object({ id: z.string(), label: z.string(), lat: z.number(), lon: z.number() }))
      .openapi({
        description:
          'Town and city centres. The app picks the nearest ON THE DEVICE and sends only the id; coordinates are never sent.',
      }),
    interestGroups: z.array(z.object({ id: z.string(), label: z.string(), interests: z.array(z.string()) })),
    goals: z.array(z.enum(RELATIONSHIP_GOALS)),
    genders: z.array(z.object({ id: z.enum(GENDERS), label: z.string() })),
    showMe: z.array(z.object({ id: z.enum(SHOW_ME), label: z.string() })),
    promptQuestions: z.array(z.object({ id: z.string(), question: z.string() })),
    agreementVersion: z.string(),
    limits: z.object({
      minimumAge: z.number().int(),
      displayName: z.object({ min: z.number().int(), max: z.number().int() }),
      bio: z.object({ max: z.number().int() }),
      promptAnswer: z.object({ max: z.number().int() }),
      goals: z.object({ min: z.number().int(), max: z.number().int() }),
      interests: z.object({ min: z.number().int(), max: z.number().int() }),
      customInterests: z.object({
        max: z.number().int(),
        minLength: z.number().int(),
        maxLength: z.number().int(),
      }),
    }),
  })
  .openapi('ProfileOptions');

export function registerProfilesDocs(registry: OpenAPIRegistry) {
  registry.registerPath({
    method: 'get',
    path: '/api/v1/profiles/options',
    tags: ['Profiles'],
    summary: 'Choices for onboarding and profile editing',
    security: bearer,
    responses: {
      200: { description: 'Options', ...json(dataEnvelope(ProfileOptionsSchema)) },
      ...authErrors,
    },
  });
  registry.registerPath({
    method: 'get',
    path: '/api/v1/profiles/me',
    tags: ['Profiles'],
    summary: 'Your own profile',
    security: bearer,
    responses: {
      200: { description: 'Profile', ...json(dataEnvelope(MyProfileSchema)) },
      404: errorResponse('PROFILE_NOT_FOUND: onboarding not finished.'),
      401: authErrors[401],
      403: errorResponse('UNDERAGE (Blinger is 18+), or ACCOUNT_DISABLED.'),
      429: authErrors[429],
    },
  });
  registry.registerPath({
    method: 'post',
    path: '/api/v1/profiles/me/age-check',
    tags: ['Profiles'],
    summary: 'Check a date of birth during onboarding',
    description:
      'Nothing is stored for adults (the date is saved with the profile). An under-18 date is recorded and the account can never finish onboarding.',
    security: bearer,
    request: { body: json(z.object({ birthDate: z.string().openapi({ description: 'YYYY-MM-DD' }) })) },
    responses: {
      204: { description: '18 or over' },
      400: errorResponse('VALIDATION_ERROR: not a real date.'),
      401: authErrors[401],
      403: errorResponse('UNDERAGE'),
      429: authErrors[429],
    },
  });
  registry.registerPath({
    method: 'put',
    path: '/api/v1/profiles/me',
    tags: ['Profiles'],
    summary: 'Create (finishes onboarding) or replace your profile',
    description:
      'Creating needs birthDate (18+) and acceptAgreementVersion equal to the current version, and activates the account. Afterwards birthDate is locked (omit it or send the same value). Text with links, contact details or blocked words is refused.',
    security: bearer,
    request: {
      body: json(
        z.object({
          displayName: z.string(),
          birthDate: z.string().optional().openapi({ description: 'YYYY-MM-DD' }),
          areaId: z.string(),
          goals: z.array(z.enum(RELATIONSHIP_GOALS)),
          gender: z.enum(GENDERS),
          showMe: z.enum(SHOW_ME),
          interests: z.array(z.string()),
          customInterests: z.array(z.string()).optional(),
          bio: z.string().optional(),
          prompt: z.object({ questionId: z.string(), answer: z.string() }).nullable().optional(),
          acceptAgreementVersion: z.string().optional(),
        }),
      ),
    },
    responses: {
      200: { description: 'Saved profile', ...json(dataEnvelope(MyProfileSchema)) },
      400: errorResponse(
        'VALIDATION_ERROR, INVALID_TEXT, INVALID_INTEREST or DOB_LOCKED (details.field / details.value).',
      ),
      401: authErrors[401],
      403: errorResponse('UNDERAGE: under 18; the account cannot finish onboarding. Or ACCOUNT_DISABLED.'),
      409: errorResponse('AGREEMENT_REQUIRED: accept the current Terms version (details.version).'),
      429: authErrors[429],
    },
  });
}
