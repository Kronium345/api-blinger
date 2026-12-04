import type { RequestHandler } from 'express';
import type { z } from 'zod';

export interface RequestSchemas {
  params?: z.ZodType;
  query?: z.ZodType;
  body?: z.ZodType;
}

/**
 * Validate params, query and body against Zod schemas (use `z.strictObject` so unknown keys,
 * including `$`-operators and mass-assignment fields, are rejected). Parsed values are stored on
 * `res.locals.validated`; handlers read from there rather than the raw request.
 */
export function validate(schemas: RequestSchemas): RequestHandler {
  return (req, res, next) => {
    res.locals.validated = {
      params: schemas.params ? schemas.params.parse(req.params) : undefined,
      query: schemas.query ? schemas.query.parse(req.query) : undefined,
      body: schemas.body ? schemas.body.parse(req.body) : undefined,
    };
    next();
  };
}
