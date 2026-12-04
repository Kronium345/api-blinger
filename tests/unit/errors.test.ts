import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { AppError } from '../../src/lib/errors.js';
import { toAppError } from '../../src/middleware/error-handler.js';

describe('toAppError', () => {
  it('passes AppErrors through', () => {
    const error = AppError.conflict();
    expect(toAppError(error)).toBe(error);
  });

  it('maps Zod errors to 400 VALIDATION_ERROR with paths', () => {
    const result = z.strictObject({ targetId: z.string() }).safeParse({ targetId: 1, $where: 'x' });
    const error = toAppError(result.error);
    expect(error.status).toBe(400);
    expect(error.code).toBe('VALIDATION_ERROR');
    expect(error.details).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ path: 'targetId' }),
        expect.objectContaining({ code: 'unrecognized_keys' }),
      ]),
    );
  });

  it('maps body-parser errors', () => {
    expect(toAppError({ type: 'entity.parse.failed' }).status).toBe(400);
    expect(toAppError({ type: 'entity.too.large' }).status).toBe(413);
    expect(toAppError({ type: 'encoding.unsupported' }).status).toBe(415);
  });

  it('hides unknown errors behind a generic 500', () => {
    const error = toAppError(new Error('E11000 duplicate key users.email "someone@example.test"'));
    expect(error.status).toBe(500);
    expect(error.code).toBe('INTERNAL_ERROR');
    expect(error.message).not.toContain('E11000');
  });
});
