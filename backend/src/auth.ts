// Sign-in for the deployed app. The server holds a Ribit session and a
// Google session, so nobody may use its API without the app password.
//
// Signing in with APP_PASSWORD returns a token: an expiry time signed with
// APP_SECRET (HMAC-SHA256). The frontend sends it as "Authorization: Bearer".
// A token only proves the password was known; it holds no other data.

import { createHmac, timingSafeEqual } from 'node:crypto';

const TOKEN_DAYS = 30;

function sign(payload: string, secret: string): string {
  return createHmac('sha256', secret).update(payload).digest('base64url');
}

function sameText(a: string, b: string): boolean {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

export function checkPassword(given: unknown, password: string): boolean {
  return typeof given === 'string' && sameText(given, password);
}

export function issueToken(secret: string, now = Date.now()): { token: string; expiresAt: string } {
  const expires = now + TOKEN_DAYS * 24 * 60 * 60 * 1000;
  const payload = Buffer.from(JSON.stringify({ exp: expires })).toString('base64url');
  return { token: `${payload}.${sign(payload, secret)}`, expiresAt: new Date(expires).toISOString() };
}

export function verifyToken(token: string | undefined, secret: string, now = Date.now()): boolean {
  if (!token) return false;
  const [payload, signature, extra] = token.split('.');
  if (!payload || !signature || extra !== undefined || !sameText(signature, sign(payload, secret))) return false;
  try {
    const { exp } = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as { exp?: number };
    return typeof exp === 'number' && exp > now;
  } catch {
    return false;
  }
}

/** Failed sign-ins allowed per address in a window, to stop password guessing. */
const MAX_FAILURES = 10;
const FAILURE_WINDOW_MS = 15 * 60 * 1000;
const failures = new Map<string, { count: number; since: number }>();

export function tooManyFailures(address: string, now = Date.now()): boolean {
  const entry = failures.get(address);
  if (!entry || now - entry.since > FAILURE_WINDOW_MS) return false;
  return entry.count >= MAX_FAILURES;
}

export function recordFailure(address: string, now = Date.now()): void {
  const entry = failures.get(address);
  if (!entry || now - entry.since > FAILURE_WINDOW_MS) failures.set(address, { count: 1, since: now });
  else entry.count += 1;
}
