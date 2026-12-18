import { json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import {
  SESSION_COOKIE,
  checkLoginThrottle,
  recordLoginFailure,
  resetLoginThrottle,
  sessionCookieValue,
  verifyRawToken
} from '$lib/server/auth';

function loginSource(getClientAddress: () => string): string {
  try {
    return getClientAddress() || 'unknown';
  } catch {
    return 'unknown';
  }
}

export const POST: RequestHandler = async ({ request, cookies, getClientAddress }) => {
  const source = loginSource(getClientAddress);
  const throttle = checkLoginThrottle(source);
  if (!throttle.allowed) {
    return json(
      {
        error: `Too many failed login attempts. Try again in ${throttle.retryAfterSeconds}s.`,
        retryAfterSeconds: throttle.retryAfterSeconds
      },
      { status: 429, headers: { 'retry-after': String(throttle.retryAfterSeconds) } }
    );
  }

  const body = (await request.json().catch(() => ({}))) as { token?: unknown };
  const token = typeof body.token === 'string' ? body.token.trim() : '';
  if (!verifyRawToken(token)) {
    recordLoginFailure(source);
    return json({ error: 'Invalid access token' }, { status: 401 });
  }
  resetLoginThrottle(source);
  cookies.set(SESSION_COOKIE, sessionCookieValue(), {
    path: '/',
    httpOnly: true,
    sameSite: 'lax',
    maxAge: 60 * 60 * 24 * 30,
    secure: process.env.COOKIE_SECURE === 'true'
  });
  return json({ ok: true });
};
