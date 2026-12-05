import { createHmac, randomInt, timingSafeEqual } from 'node:crypto';
import { compare, hash } from 'bcryptjs';

export const CODE_TTL_MS = 10 * 60_000;
export const CODE_MAX_ATTEMPTS = 5;
export const PASSWORD_MIN = 10;
export const PASSWORD_MAX = 128;
export const BCRYPT_COST = 12;
/** Wrong passwords per address before sign-in pauses for that address. */
export const FAILURE_LIMIT = { windowMs: 15 * 60_000, max: 10 } as const;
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

export function hashPassword(password: string, cost = BCRYPT_COST): Promise<string> {
  return hash(password, cost);
}

// Compared against when there is no account, so a wrong address takes as long as a wrong password.
const DUMMY_HASH = '$2b$12$Bs/J93YwmAGh8JyKs0HzGuKqlCcuDSxsuGQ4T/0nCcHNW24fwvKWG';

export function checkPassword(password: string, passwordHash: string | null | undefined): Promise<boolean> {
  return passwordHash ? compare(password, passwordHash) : compare(password, DUMMY_HASH).then(() => false);
}

export type CodePurpose = 'signup' | 'reset';

/** The code email: the code and nothing personal. No tracking. */
export function codeEmail(purpose: CodePurpose, code: string) {
  const what =
    purpose === 'signup'
      ? 'Your code to confirm your Blinger account'
      : 'Your code to reset your Blinger password';
  const ignore = "It expires in 10 minutes. If you didn't ask for it, you can ignore this email.";
  const text = [`${what} is ${code}.`, '', ignore].join('\n');
  const html = `<p>${what} is</p><p style="font-size:28px;font-weight:bold;letter-spacing:4px">${code}</p><p>${ignore}</p>`;
  return {
    subject: purpose === 'signup' ? 'Confirm your Blinger account' : 'Reset your Blinger password',
    text,
    html,
  };
}

/** Sent instead of a code when someone signs up with an address that already has an account. */
export function alreadyRegisteredEmail() {
  const text = [
    'Someone (hopefully you) tried to create a Blinger account with this email address, but it already has one.',
    '',
    "Sign in with your password, or use 'Forgot password?' on the sign-in screen. If this wasn't you, you can ignore this email.",
  ].join('\n');
  const html =
    "<p>Someone (hopefully you) tried to create a Blinger account with this email address, but it already has one.</p><p>Sign in with your password, or use <strong>Forgot password?</strong> on the sign-in screen. If this wasn't you, you can ignore this email.</p>";
  return { subject: 'You already have a Blinger account', text, html };
}
