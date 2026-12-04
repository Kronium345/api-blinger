import type { ErrorRequestHandler, RequestHandler } from 'express';
import { ZodError } from 'zod';
import { AppError, ErrorCode } from '../lib/errors.js';
import type { ErrorBody } from '../lib/http.js';
import type { Logger } from '../lib/logger.js';

export function notFoundHandler(): RequestHandler {
  return (_req, _res, next) => {
    next(AppError.notFound('No route matches this request.'));
  };
}

interface BodyParserError {
  type?: string;
  status?: number;
}

/** Translate known framework errors into AppErrors; everything unknown becomes a generic 500. */
export function toAppError(error: unknown): AppError {
  if (error instanceof AppError) return error;

  if (error instanceof ZodError) {
    return new AppError(400, ErrorCode.VALIDATION_ERROR, 'The request failed validation.', {
      details: error.issues.map((issue) => ({
        path: issue.path.join('.'),
        message: issue.message,
        code: issue.code,
      })),
    });
  }

  const parserError = error as BodyParserError | null;
  switch (parserError?.type) {
    case 'entity.parse.failed':
      return new AppError(400, ErrorCode.INVALID_JSON, 'The request body is not valid JSON.');
    case 'entity.too.large':
      return new AppError(413, ErrorCode.PAYLOAD_TOO_LARGE, 'The request body is too large.');
    case 'encoding.unsupported':
    case 'charset.unsupported':
      return new AppError(415, ErrorCode.UNSUPPORTED_MEDIA_TYPE, 'The request encoding is not supported.');
  }

  return new AppError(500, ErrorCode.INTERNAL_ERROR, 'Something went wrong. Please try again later.', {
    cause: error,
  });
}

/**
 * Last middleware. Responds with the error envelope; never includes stack traces, internal messages
 * or request data. Unexpected errors are logged with their stack server-side only.
 */
export function errorHandler(logger: Logger): ErrorRequestHandler {
  return (error: unknown, req, res, next) => {
    if (res.headersSent) {
      next(error);
      return;
    }
    const appError = toAppError(error);
    const requestId = req.requestId;

    if (appError.status >= 500 && appError.code === ErrorCode.INTERNAL_ERROR) {
      logger.error({ err: error, requestId }, 'Unhandled error');
    }

    if (appError.retryAfter !== undefined) res.setHeader('Retry-After', String(appError.retryAfter));

    const body: ErrorBody = {
      error: {
        code: appError.code,
        message: appError.message,
        ...(appError.details !== undefined ? { details: appError.details } : {}),
        requestId,
      },
    };
    res.status(appError.status).json(body);
  };
}
