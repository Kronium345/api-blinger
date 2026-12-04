import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { buildTestApp } from '../helpers/test-app.js';

describe('health', () => {
  it('GET /health/live is cheap and does not touch the database', async () => {
    const { app, database } = buildTestApp({ dbUp: false });
    const res = await request(app).get('/health/live').expect(200);
    expect(res.body).toEqual({ data: { status: 'ok' } });
    expect(res.headers['cache-control']).toBe('no-store');
    expect(database.ping).not.toHaveBeenCalled();
  });

  it('GET /health/ready returns 200 when MongoDB responds', async () => {
    const { app } = buildTestApp({ dbUp: true });
    const res = await request(app).get('/health/ready').expect(200);
    expect(res.body).toEqual({ data: { status: 'ready', checks: { database: 'up' } } });
  });

  it('GET /health/ready returns 503 with the error envelope when MongoDB is down', async () => {
    const { app } = buildTestApp({ dbUp: false });
    const res = await request(app).get('/health/ready').expect(503);
    expect(res.headers['retry-after']).toBe('5');
    expect(res.body.error).toMatchObject({
      code: 'SERVICE_UNAVAILABLE',
      details: { checks: { database: 'down' } },
      requestId: res.headers['x-request-id'],
    });
  });

  it('GET /health/ready returns 503 while shutting down', async () => {
    const { app, deps, database } = buildTestApp({ dbUp: true });
    deps.runtime.shuttingDown = true;
    await request(app).get('/health/ready').expect(503);
    expect(database.ping).not.toHaveBeenCalled();
  });
});

describe('/api/v1', () => {
  it('returns API metadata in the success envelope', async () => {
    const { app } = buildTestApp();
    const res = await request(app).get('/api/v1').expect(200);
    expect(res.body).toEqual({ data: { name: 'api-blinger', apiVersion: 'v1' } });
  });

  it('returns 404 envelope for unknown routes', async () => {
    const { app } = buildTestApp();
    const res = await request(app).get('/api/v1/nope').expect(404);
    expect(res.body).toEqual({
      error: {
        code: 'NOT_FOUND',
        message: 'No route matches this request.',
        requestId: res.headers['x-request-id'],
      },
    });
  });

  it('does not serve the unversioned mobile sketch paths', async () => {
    const { app } = buildTestApp();
    await request(app).get('/v1/me/profile').expect(404);
  });

  it('rejects malformed JSON with 400 INVALID_JSON', async () => {
    const { app } = buildTestApp();
    const res = await request(app)
      .post('/api/v1/nope')
      .set('Content-Type', 'application/json')
      .send('{"a":')
      .expect(400);
    expect(res.body.error.code).toBe('INVALID_JSON');
  });

  it('rejects bodies above the configured limit with 413', async () => {
    const { app } = buildTestApp({ env: { BODY_LIMIT: '1kb' } });
    const res = await request(app)
      .post('/api/v1/nope')
      .set('Content-Type', 'application/json')
      .send(JSON.stringify({ text: 'x'.repeat(2_000) }))
      .expect(413);
    expect(res.body.error.code).toBe('PAYLOAD_TOO_LARGE');
  });

  it('rate-limits with 429, Retry-After and the error envelope', async () => {
    const { app } = buildTestApp({ env: { RATE_LIMIT_MAX: '2', RATE_LIMIT_WINDOW_MS: '60000' } });
    await request(app).get('/api/v1').expect(200);
    const second = await request(app).get('/api/v1').expect(200);
    expect(second.headers.ratelimit).toBeDefined();
    const res = await request(app).get('/api/v1').expect(429);
    expect(Number(res.headers['retry-after'])).toBeGreaterThan(0);
    expect(res.body.error.code).toBe('RATE_LIMITED');
  });

  it('does not rate-limit health probes', async () => {
    const { app } = buildTestApp({ env: { RATE_LIMIT_MAX: '1' } });
    for (let i = 0; i < 3; i += 1) await request(app).get('/health/live').expect(200);
  });
});

describe('request IDs', () => {
  it('generates a UUID when none is supplied', async () => {
    const { app } = buildTestApp();
    const res = await request(app).get('/health/live');
    expect(res.headers['x-request-id']).toMatch(/^[0-9a-f-]{36}$/);
  });

  it('echoes a safe inbound request ID', async () => {
    const { app } = buildTestApp();
    const res = await request(app).get('/api/v1').set('X-Request-Id', 'mobile-req-12345');
    expect(res.headers['x-request-id']).toBe('mobile-req-12345');
  });

  it('replaces unsafe inbound request IDs', async () => {
    const { app } = buildTestApp();
    const res = await request(app).get('/api/v1').set('X-Request-Id', 'bad id with spaces and "quotes"');
    expect(res.headers['x-request-id']).not.toContain('bad');
  });
});

describe('CORS', () => {
  it('allows configured origins', async () => {
    const { app } = buildTestApp({ env: { CORS_ORIGINS: 'http://localhost:8081' } });
    const res = await request(app).get('/api/v1').set('Origin', 'http://localhost:8081');
    expect(res.headers['access-control-allow-origin']).toBe('http://localhost:8081');
  });

  it('does not grant unlisted origins', async () => {
    const { app } = buildTestApp({ env: { CORS_ORIGINS: 'http://localhost:8081' } });
    const res = await request(app).get('/api/v1').set('Origin', 'https://evil.example');
    expect(res.headers['access-control-allow-origin']).toBeUndefined();
  });
});

describe('OpenAPI', () => {
  it('serves an OpenAPI 3.1 document covering implemented routes', async () => {
    const { app } = buildTestApp();
    const res = await request(app).get('/api/v1/openapi.json').expect(200);
    expect(res.body.openapi).toBe('3.1.0');
    expect(Object.keys(res.body.paths as Record<string, unknown>)).toEqual(
      expect.arrayContaining(['/health/live', '/health/ready', '/api/v1']),
    );
    expect(res.body.components.schemas.ErrorResponse).toBeDefined();
  });

  it('serves the docs UI with a relaxed CSP only on that path', async () => {
    const { app } = buildTestApp();
    const res = await request(app).get('/api/v1/docs/').expect(200);
    expect(res.text).toContain('swagger');
    expect(res.headers['content-security-policy']).toContain("script-src 'self'");
  });

  it('hides docs when disabled', async () => {
    const { app } = buildTestApp({ env: { API_DOCS_ENABLED: 'false' } });
    await request(app).get('/api/v1/openapi.json').expect(404);
    await request(app).get('/api/v1/docs/').expect(404);
  });
});
