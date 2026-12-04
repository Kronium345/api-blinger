/**
 * Errors raised by integration adapters. Messages are generic and safe to log: adapters must never
 * put provider response bodies, credentials or user data into them.
 */
export class ProviderError extends Error {
  constructor(
    readonly provider: string,
    readonly kind: 'unavailable' | 'rejected' | 'invalid_response' | 'not_configured',
    message: string,
    readonly retryable = kind === 'unavailable',
  ) {
    super(message);
    this.name = 'ProviderError';
  }
}

export function notConfigured(provider: string): ProviderError {
  return new ProviderError(
    provider,
    'not_configured',
    `${provider} is not configured in this environment`,
    false,
  );
}
