import express from 'express';
import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { errorHandler } from '../../src/middleware/error-handler.js';
import { requestId } from '../../src/middleware/request-id.js';
import { validate } from '../../src/middleware/validate.js';
import { buildTestApp, captureLogger } from '../helpers/test-app.js';

describe('security headers', () => {
  it('sets hardened headers and hides the framework', async () => {
    const { app } = buildTestApp();
    const res = await request(app).get('/api/v1');
    expect(res.headers['x-powered-by']).toBeUndefined();
    expect(res.headers['content-security-policy']).toContain("default-src 'none'");
    expect(res.headers['x-content-type-options']).toBe('nosniff');
    expect(res.headers['referrer-policy']).toBe('no-referrer');
    expect(res.headers['strict-transport-security']).toBeDefined();
  });
});

describe('error responses', () => {
  it('never leak stack traces or internal messages, but log them server-side', async () => {
    const { logger, lines } = captureLogger();
    const app = express();
    app.use(requestId());
    app.get('/boom', () => {
      throw new Error('internal detail: users.email "ada@example.test" at /srv/app.js:42');
    });
    app.use(errorHandler(logger));

    const res = await request(app).get('/boom').expect(500);
    expect(res.body).toEqual({
      error: {
        code: 'INTERNAL_ERROR',
        message: 'Something went wrong. Please try again later.',
        requestId: res.headers['x-request-id'],
      },
    });
    expect(JSON.stringify(res.body)).not.toMatch(/stack|internal detail|ada@example\.test/);
    expect(lines.join('\n')).toContain('Unhandled error');
  });
});

describe('input validation', () => {
  const app = express();
  app.use(requestId());
  app.use(express.json());
  app.post(
    '/likes',
    validate({
      body: z.strictObject({
        targetId: z.string().regex(/^[a-f0-9]{24}$/),
        action: z.enum(['like', 'pass']),
      }),
    }),
    (_req, res) => {
      res.json({ data: res.locals.validated });
    },
  );
  app.use(errorHandler(captureLogger().logger));

  it('rejects Mongo operators in place of values', async () => {
    const res = await request(app)
      .post('/likes')
      .send({ targetId: { $ne: null }, action: 'like' })
      .expect(400);
    expect(res.body.error.code).toBe('VALIDATION_ERROR');
  });

  it('rejects mass-assignment of server-owned fields', async () => {
    const res = await request(app)
      .post('/likes')
      .send({ targetId: 'a'.repeat(24), action: 'like', actorId: 'b'.repeat(24), isPremium: true })
      .expect(400);
    expect(res.body.error.details).toEqual(
      expect.arrayContaining([expect.objectContaining({ code: 'unrecognized_keys' })]),
    );
  });

  it('accepts a valid allowlisted body', async () => {
    await request(app)
      .post('/likes')
      .send({ targetId: 'a'.repeat(24), action: 'pass' })
      .expect(200);
  });
});

describe('access logs', () => {
  it('omit query strings and auth headers', async () => {
    const { app, logLines } = buildTestApp();
    await request(app)
      .get('/api/v1/unknown?token=FICTIONAL-QUERY-SECRET')
      .set('Authorization', 'Bearer FICTIONAL-BEARER');
    const logs = logLines.join('\n');
    expect(logs).toContain('/api/v1/unknown');
    expect(logs).toContain('"requestId":"');
    expect(logs).not.toContain('FICTIONAL-QUERY-SECRET');
    expect(logs).not.toContain('FICTIONAL-BEARER');
  });
});
