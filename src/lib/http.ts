import type { Response } from 'express';

/** Success envelope: `{ data, meta? }`. */
export interface SuccessBody<T> {
  data: T;
  meta?: Record<string, unknown>;
}

/** Error envelope: `{ error: { code, message, details?, requestId } }`. */
export interface ErrorBody {
  error: { code: string; message: string; details?: unknown; requestId: string };
}

export function sendData(
  res: Response,
  data: unknown,
  options: { status?: number; meta?: Record<string, unknown> } = {},
) {
  const body: SuccessBody<unknown> = options.meta ? { data, meta: options.meta } : { data };
  res.status(options.status ?? 200).json(body);
}
