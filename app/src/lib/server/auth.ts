import { createHash, timingSafeEqual } from 'node:crypto';

export const SESSION_COOKIE = 'agent_session';
const KNOWN_DEFAULT_TOKEN = 'dev-token-change-me';

function authTokenProblem(token: string): string | undefined {
  if (!token) {
    return 'PWA_AUTH_TOKEN is not set. Set PWA_AUTH_TOKEN to a private secret before starting the server.';
  }
  if (token === KNOWN_DEFAULT_TOKEN) {
    return 'PWA_AUTH_TOKEN is still the known public default. Change PWA_AUTH_TOKEN to a private secret before starting the server.';
  }
  return undefined;
}

/** Fail closed before the harness or HTTP server starts accepting requests. */
export function assertAuthTokenConfigured(): void {
  const token = (process.env.PWA_AUTH_TOKEN ?? '').trim();
  const problem = authTokenProblem(token);
  if (!problem) return;
  const message = `[agent] refusing to start: ${problem}`;
  console.error(message);
  throw new Error(message);
}

export function expectedToken(): string {
  const token = (process.env.PWA_AUTH_TOKEN ?? '').trim();
  const problem = authTokenProblem(token);
  if (problem) throw new Error(problem);
  return token;
}

function safeEqual(a: string, b: string): boolean {
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  if (left.length !== right.length) return false;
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
