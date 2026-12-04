import { describe, expect, it } from 'vitest';
import { redactUri } from '../../src/database/mongo.js';
import { captureLogger } from '../helpers/test-app.js';

describe('logger redaction', () => {
  it('redacts credentials and personal data', () => {
    const { logger, lines } = captureLogger();
    logger.info(
      {
        req: { headers: { authorization: 'Bearer FICTIONAL-TOKEN', cookie: 'sid=FICTIONAL' } },
        user: { email: 'ada@example.test', dateOfBirth: '1990-01-01', refreshToken: 'FICTIONAL-RT' },
        provider: { apiKey: 'sk-FICTIONAL', secret: 'FICTIONAL-SECRET' },
      },
      'test',
    );
    const line = lines.join('\n');
    for (const value of [
      'FICTIONAL-TOKEN',
      'sid=FICTIONAL',
      'ada@example.test',
      '1990-01-01',
      'FICTIONAL-RT',
      'sk-FICTIONAL',
      'FICTIONAL-SECRET',
    ]) {
      expect(line).not.toContain(value);
    }
    expect(line).toContain('[REDACTED]');
  });

  it('strips credentials from Mongo URIs in error messages', () => {
    expect(redactUri('failed mongodb+srv://user:p%40ss@cluster.example.net/db')).toBe(
      'failed mongodb+srv://[REDACTED]@cluster.example.net/db',
    );
    expect(redactUri('mongodb://localhost:27017/db')).toBe('mongodb://localhost:27017/db');
  });
});
