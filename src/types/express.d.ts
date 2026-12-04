import 'express-serve-static-core';

declare module 'express-serve-static-core' {
  interface Request {
    /** Correlation ID: a safe inbound X-Request-Id or a fresh UUID. Echoed in responses and errors. */
    requestId: string;
  }
}
