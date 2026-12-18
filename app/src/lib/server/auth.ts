import { createHash, timingSafeEqual } from 'node:crypto';

export const SESSION_COOKIE = 'agent_session';
const DEFAULT_DEV_TOKEN = 'dev-token-change-me';

export function expectedToken(): string {
  return process.env.PWA_AUTH_TOKEN || DEFAULT_DEV_TOKEN;
}

function safeEqual(a: string, b: string): boolean {
  // Hash both sides to fixed-length digests so unequal input lengths never
  // short-circuit before the constant-time comparison.
  const left = createHash('sha256').update(a).digest();
  const right = createHash('sha256').update(b).digest();
  return timingSafeEqual(left, right);
}

export function verifyRawToken(candidate: string): boolean {
  return safeEqual(candidate, expectedToken());
}

/** Cookie stores a derived opaque value, never the raw PWA_AUTH_TOKEN. */
export function sessionCookieValue(): string {
  return createHash('sha256').update(`${expectedToken()}:agent-blueprint-session`).digest('hex');
}

export function verifySessionCookie(value: string | undefined): boolean {
  if (!value) return false;
  return safeEqual(value, sessionCookieValue());
}

const DEFAULT_LOGIN_THROTTLE_MAX_FAILURES = 5;
const DEFAULT_LOGIN_THROTTLE_WINDOW_MS = 5 * 60 * 1000;
const MAX_TRACKED_LOGIN_SOURCES = 10_000;

type LoginFailureWindow = { failures: number; windowStart: number };
const loginFailureWindows = new Map<string, LoginFailureWindow>();

function positiveEnvInt(name: string, fallback: number): number {
  const raw = process.env[name];
  if (!raw) return fallback;
  const value = Number(raw);
  return Number.isSafeInteger(value) && value > 0 ? value : fallback;
}

export function loginThrottleMaxFailures(): number {
  return positiveEnvInt('LOGIN_THROTTLE_MAX_FAILURES', DEFAULT_LOGIN_THROTTLE_MAX_FAILURES);
}

export function loginThrottleWindowMs(): number {
  return positiveEnvInt('LOGIN_THROTTLE_WINDOW_MS', DEFAULT_LOGIN_THROTTLE_WINDOW_MS);
}

function pruneExpiredLoginWindows(now: number, windowMs: number): void {
  for (const [source, entry] of loginFailureWindows) {
    if (now - entry.windowStart >= windowMs) loginFailureWindows.delete(source);
  }
}

export type LoginThrottleState =
  | { allowed: true }
  | { allowed: false; retryAfterSeconds: number };

/** Per-source, in-process fixed-window refusal after repeated failed logins. */
export function checkLoginThrottle(source: string): LoginThrottleState {
  const now = Date.now();
  const windowMs = loginThrottleWindowMs();
  const entry = loginFailureWindows.get(source);
  if (!entry) return { allowed: true };
  if (now - entry.windowStart >= windowMs) {
    loginFailureWindows.delete(source);
    return { allowed: true };
  }
  if (entry.failures < loginThrottleMaxFailures()) return { allowed: true };
  const remainingMs = entry.windowStart + windowMs - now;
  return { allowed: false, retryAfterSeconds: Math.max(1, Math.ceil(remainingMs / 1000)) };
}

export function recordLoginFailure(source: string): void {
  const now = Date.now();
  const windowMs = loginThrottleWindowMs();
  const entry = loginFailureWindows.get(source);
  if (!entry || now - entry.windowStart >= windowMs) {
    if (!loginFailureWindows.has(source) && loginFailureWindows.size >= MAX_TRACKED_LOGIN_SOURCES) {
      pruneExpiredLoginWindows(now, windowMs);
      if (loginFailureWindows.size >= MAX_TRACKED_LOGIN_SOURCES) {
        const oldest = loginFailureWindows.keys().next().value;
        if (oldest !== undefined) loginFailureWindows.delete(oldest);
      }
    }
    loginFailureWindows.set(source, { failures: 1, windowStart: now });
    return;
  }
  entry.failures = Math.min(entry.failures + 1, loginThrottleMaxFailures());
}

export function resetLoginThrottle(source: string): void {
  loginFailureWindows.delete(source);
}
