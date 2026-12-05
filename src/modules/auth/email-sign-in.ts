import { createHmac, randomInt, timingSafeEqual } from 'node:crypto';

export const CODE_TTL_MS = 10 * 60_000;
export const CODE_MAX_ATTEMPTS = 5;
export const SEND_LIMITS = [
  { windowMs: 15 * 60_000, max: 3 },
  { windowMs: 60 * 60_000, max: 10 },
] as const;

/** Trimmed and lower-cased. Dots and plus tags are kept: they can be different mailboxes. */
export function normaliseEmail(email: string): string {
  return email.trim().toLowerCase();
}

export function hashEmail(pepper: string, normalised: string): string {
  return createHmac('sha256', pepper).update(`email:${normalised}`).digest('base64url');
}

export function hashCode(pepper: string, emailHash: string, code: string): string {
  return createHmac('sha256', pepper).update(`code:${emailHash}:${code}`).digest('base64url');
}

export function newCode(): string {
  return String(randomInt(0, 1_000_000)).padStart(6, '0');
}

export function sameSecret(a: string, b: string): boolean {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

/** The sign-in email: the code and nothing personal. No tracking. */
export function codeEmail(code: string) {
  const text = `Your Blinger sign-in code is ${code}.\n\nIt expires in 10 minutes. If you didn't ask for it, you can ignore this email.`;
  const html = `<p>Your Blinger sign-in code is</p><p style="font-size:28px;font-weight:bold;letter-spacing:4px">${code}</p><p>It expires in 10 minutes. If you didn't ask for it, you can ignore this email.</p>`;
  return { subject: 'Your Blinger sign-in code', text, html };
}
