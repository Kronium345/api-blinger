/**
 * Stable machine-readable error codes. Clients branch on `code`; `message` is human-readable and safe.
 * Keep in step with docs/api-conventions.md and the OpenAPI ErrorResponse schema.
 */
export const ErrorCode = {
  BAD_REQUEST: 'BAD_REQUEST',
  VALIDATION_ERROR: 'VALIDATION_ERROR',
  INVALID_JSON: 'INVALID_JSON',
  UNAUTHENTICATED: 'UNAUTHENTICATED',
  FORBIDDEN: 'FORBIDDEN',
  NOT_FOUND: 'NOT_FOUND',
  CONFLICT: 'CONFLICT',
  PAYLOAD_TOO_LARGE: 'PAYLOAD_TOO_LARGE',
  UNSUPPORTED_MEDIA_TYPE: 'UNSUPPORTED_MEDIA_TYPE',
  UNPROCESSABLE: 'UNPROCESSABLE',
  RATE_LIMITED: 'RATE_LIMITED',
  INTERNAL_ERROR: 'INTERNAL_ERROR',
  SERVICE_UNAVAILABLE: 'SERVICE_UNAVAILABLE',
  FEATURE_DISABLED: 'FEATURE_DISABLED',
  ACCOUNT_DISABLED: 'ACCOUNT_DISABLED',
  REAUTH_REQUIRED: 'REAUTH_REQUIRED',
  PLUS_REQUIRED: 'PLUS_REQUIRED',
  QUOTA_EXCEEDED: 'QUOTA_EXCEEDED',
  IDEMPOTENCY_KEY_REQUIRED: 'IDEMPOTENCY_KEY_REQUIRED',
  IDEMPOTENCY_KEY_REUSED: 'IDEMPOTENCY_KEY_REUSED',
  REQUEST_IN_PROGRESS: 'REQUEST_IN_PROGRESS',
  CONTENT_REJECTED: 'CONTENT_REJECTED',
  AI_PAUSED: 'AI_PAUSED',
  AI_REGION_UNAVAILABLE: 'AI_REGION_UNAVAILABLE',
  PREMIUM_STATE_UNAVAILABLE: 'PREMIUM_STATE_UNAVAILABLE',
  PROFILE_NOT_FOUND: 'PROFILE_NOT_FOUND',
  NOTHING_TO_UNDO: 'NOTHING_TO_UNDO',
  PROFILE_REQUIRED: 'PROFILE_REQUIRED',
  UNDERAGE: 'UNDERAGE',
  AGE_ASSURANCE_REQUIRED: 'AGE_ASSURANCE_REQUIRED',
  AGE_ASSURANCE_PENDING: 'AGE_ASSURANCE_PENDING',
  DOB_LOCKED: 'DOB_LOCKED',
  INVALID_INTEREST: 'INVALID_INTEREST',
  INVALID_TEXT: 'INVALID_TEXT',
  AGREEMENT_REQUIRED: 'AGREEMENT_REQUIRED',
  CONSENT_OUTDATED: 'CONSENT_OUTDATED',
  ALREADY_ANSWERED: 'ALREADY_ANSWERED',
  MESSAGE_LIMIT: 'MESSAGE_LIMIT',
  INVALID_IMAGE: 'INVALID_IMAGE',
  IMAGE_TOO_SMALL: 'IMAGE_TOO_SMALL',
  PHOTO_LIMIT: 'PHOTO_LIMIT',
  MAIN_PHOTO_FACE: 'MAIN_PHOTO_FACE',
  FACE_CHECK_UNAVAILABLE: 'FACE_CHECK_UNAVAILABLE',
  INVALID_CODE: 'INVALID_CODE',
  CODE_ATTEMPTS: 'CODE_ATTEMPTS',
  INVALID_CREDENTIALS: 'INVALID_CREDENTIALS',
  TOO_MANY_ATTEMPTS: 'TOO_MANY_ATTEMPTS',
  PROFILE_INCOMPLETE: 'PROFILE_INCOMPLETE',
  REPLY_FIRST: 'REPLY_FIRST',
  LIKES_PAUSED: 'LIKES_PAUSED',
  APPEAL_EXISTS: 'APPEAL_EXISTS',
  APPEAL_CLOSED: 'APPEAL_CLOSED',
} as const;

export type ErrorCode = (typeof ErrorCode)[keyof typeof ErrorCode];

export interface AppErrorOptions {
  details?: unknown;
  cause?: unknown;
  /** Seconds; sent as Retry-After for 429/503. */
  retryAfter?: number;
}

/** An error that is safe to show to the client. Anything else becomes a generic 500. */
export class AppError extends Error {
  readonly details: unknown;
  readonly retryAfter: number | undefined;

  constructor(
    readonly status: number,
    readonly code: ErrorCode,
    message: string,
    options: AppErrorOptions = {},
  ) {
    super(message, { cause: options.cause });
    this.name = 'AppError';
    this.details = options.details;
    this.retryAfter = options.retryAfter;
  }

  static badRequest(message = 'The request is invalid.', details?: unknown) {
    return new AppError(400, ErrorCode.BAD_REQUEST, message, { details });
  }
  static unauthenticated(message = 'Authentication is required.') {
    return new AppError(401, ErrorCode.UNAUTHENTICATED, message);
  }
  static forbidden(message = 'You do not have permission to do that.') {
    return new AppError(403, ErrorCode.FORBIDDEN, message);
  }
  /** Also used for resources the actor may not see, so existence is not disclosed. */
  static notFound(message = 'The requested resource was not found.') {
    return new AppError(404, ErrorCode.NOT_FOUND, message);
  }
  static conflict(message = 'The request conflicts with the current state.') {
    return new AppError(409, ErrorCode.CONFLICT, message);
  }
  static unprocessable(message: string, details?: unknown) {
    return new AppError(422, ErrorCode.UNPROCESSABLE, message, { details });
  }
  static rateLimited(retryAfter: number, message = 'Too many requests. Please try again later.') {
    return new AppError(429, ErrorCode.RATE_LIMITED, message, { retryAfter });
  }
  static unavailable(message = 'The service is temporarily unavailable.', retryAfter?: number) {
    return new AppError(503, ErrorCode.SERVICE_UNAVAILABLE, message, { retryAfter });
  }
  static featureDisabled(message = 'This feature is not available right now.') {
    return new AppError(503, ErrorCode.FEATURE_DISABLED, message);
  }
}
