/**
 * Server-side OIDC Authorization Code + PKCE flow helpers, browser-bound CSRF state,
 * HttpOnly server-side session storage, and iframe-safe popup callback HTML renderer.
 * Tokens are stored strictly on the server and never exposed to browser storage or postMessage.
 */
import crypto from 'node:crypto';
import net from 'node:net';
import type { Request, Response } from 'express';

const STATE_TTL_MS = 10 * 60 * 1000; // 10 minutes
const MAX_PENDING_STATES = 1000;
const MAX_SESSIONS = 5000;
const DISCOVERY_TTL_MS = 60 * 60 * 1000; // 1 hour

export const STATE_COOKIE_NAME = 'oauth_state_nonce';
export const SESSION_COOKIE_NAME = 'oidc_session';

export interface PendingOAuthState {
  nonceHash: string;
  codeVerifier: string;
  oidcNonce: string;
  redirectUri: string;
  expiresAt: number;
}

export interface OidcSessionEntry {
  token: string;
  createdAt: number;
  lastActiveAt: number;
  maxExpiresAt: number;
}

interface DiscoveryCacheEntry {
  authorizeUrl: string;
  tokenUrl: string;
  expiresAt: number;
}

const globalStore = globalThis as typeof globalThis & {
  __nexusOAuthPendingStates?: Map<string, PendingOAuthState>;
  __nexusOidcSessions?: Map<string, OidcSessionEntry>;
  __nexusOidcDiscovery?: Map<string, DiscoveryCacheEntry>;
};

const pendingStates = (globalStore.__nexusOAuthPendingStates ??= new Map());
const sessions = (globalStore.__nexusOidcSessions ??= new Map());
const discoveryCache = (globalStore.__nexusOidcDiscovery ??= new Map());

function sha256Hex(value: string): string {
  return crypto.createHash('sha256').update(value, 'utf8').digest('hex');
}

export function getRequestOrigin(req: Request): string {
  const forwardedProto = typeof req.headers['x-forwarded-proto'] === 'string'
    ? req.headers['x-forwarded-proto'].split(',')[0].trim()
    : undefined;
  const proto = forwardedProto || (req.secure ? 'https' : 'http');
  const host = (typeof req.headers['x-forwarded-host'] === 'string'
    ? req.headers['x-forwarded-host'].split(',')[0].trim()
    : req.headers.host) || `localhost:${process.env['PORT'] || 3000}`;
  return `${proto}://${host}`.replace(/\/+$/, '');
}

export function getAppUrl(req?: Request): string {
  const envUrl = process.env['APP_URL']?.trim();
  if (envUrl && envUrl !== 'MY_APP_URL') {
    return envUrl.replace(/\/+$/, '');
  }
  if (req) {
    return getRequestOrigin(req);
  }
  return `http://localhost:${process.env['PORT'] || 3000}`;
}

export function getRedirectUri(req?: Request, callbackPath = '/auth/callback'): string {
  return `${getAppUrl(req)}${callbackPath}`;
}

export function isHttpsRequest(req: Request): boolean {
  const appUrl = process.env['APP_URL']?.trim();
  if (appUrl && appUrl !== 'MY_APP_URL' && appUrl.startsWith('https://')) {
    return true;
  }
  if (req.secure) return true;
  const proto = req.headers['x-forwarded-proto'];
  if (typeof proto === 'string' && proto.split(',')[0].trim().toLowerCase() === 'https') {
    return true;
  }
  return false;
}

export function isAllowedCookieMutationOrigin(req: Request): boolean {
  const origin = req.headers.origin;
  if (!origin) return false;
  let parsedOrigin: string;
  try {
    parsedOrigin = new URL(origin).origin;
  } catch {
    return false;
  }
  const envAppUrl = process.env['APP_URL']?.trim();
  if (envAppUrl && envAppUrl !== 'MY_APP_URL') {
    try {
      if (parsedOrigin === new URL(envAppUrl).origin) return true;
    } catch {
      // Ignore malformed APP_URL
    }
  }
  try {
    if (parsedOrigin === new URL(getRequestOrigin(req)).origin) return true;
  } catch {
    return false;
  }
  return false;
}

export function parseCookieHeader(header: string | undefined): Record<string, string> {
  if (!header) return {};
  const out: Record<string, string> = {};
  for (const part of header.split(';')) {
    const eq = part.indexOf('=');
    if (eq <= 0) continue;
    const key = part.slice(0, eq).trim();
    const val = part.slice(eq + 1).trim();
    if (!key) continue;
    try {
      out[key] = decodeURIComponent(val);
    } catch {
      out[key] = val;
    }
  }
  return out;
}

export function setCookieAttributeHeader(
  res: Response,
  name: string,
  value: string,
  opts: {
    req: Request;
    path: string;
    maxAgeSeconds?: number;
  },
): void {
  const https = isHttpsRequest(opts.req);
  const segments = [
    `${name}=${encodeURIComponent(value)}`,
    `Path=${opts.path}`,
    'HttpOnly',
    https ? 'SameSite=None' : 'SameSite=Lax',
  ];
  if (https) {
    segments.push('Secure');
  }
  if (typeof opts.maxAgeSeconds === 'number') {
    segments.push(`Max-Age=${Math.max(0, Math.floor(opts.maxAgeSeconds))}`);
  }
  const prev = res.getHeader('Set-Cookie');
  const next = segments.join('; ');
  if (Array.isArray(prev)) {
    res.setHeader('Set-Cookie', [...prev, next]);
  } else if (typeof prev === 'string') {
    res.setHeader('Set-Cookie', [prev, next]);
  } else {
    res.setHeader('Set-Cookie', next);
  }
}

export function clearCookieAttributeHeader(res: Response, name: string, req: Request, cookiePath: string): void {
  setCookieAttributeHeader(res, name, '', { req, path: cookiePath, maxAgeSeconds: 0 });
}

export function createPkcePair(): { codeVerifier: string; codeChallenge: string } {
  const codeVerifier = crypto.randomBytes(32).toString('base64url');
  const codeChallenge = crypto.createHash('sha256').update(codeVerifier, 'utf8').digest('base64url');
  return { codeVerifier, codeChallenge };
}

export function createOAuthState(redirectUri: string): {
  state: string;
  nonce: string;
  codeVerifier: string;
  codeChallenge: string;
  oidcNonce: string;
} {
  const now = Date.now();
  for (const [key, entry] of pendingStates.entries()) {
    if (entry.expiresAt <= now) pendingStates.delete(key);
  }
  while (pendingStates.size >= MAX_PENDING_STATES) {
    const oldestKey = pendingStates.keys().next().value;
    if (!oldestKey) break;
    pendingStates.delete(oldestKey);
  }
  const state = crypto.randomBytes(32).toString('hex');
  const nonce = crypto.randomBytes(32).toString('hex');
  const oidcNonce = crypto.randomBytes(24).toString('base64url');
  const { codeVerifier, codeChallenge } = createPkcePair();

  pendingStates.set(state, {
    nonceHash: sha256Hex(nonce),
    codeVerifier,
    oidcNonce,
    redirectUri,
    expiresAt: now + STATE_TTL_MS,
  });
  return { state, nonce, codeVerifier, codeChallenge, oidcNonce };
}

export function consumeOAuthState(
  incomingState: string | undefined,
  cookieNonce: string | undefined,
): PendingOAuthState | null {
  if (!incomingState || !cookieNonce) return null;
  const entry = pendingStates.get(incomingState);
  if (!entry) return null;
  pendingStates.delete(incomingState); // Single-use
  if (entry.expiresAt <= Date.now()) return null;

  const expectedBuf = Buffer.from(entry.nonceHash, 'utf8');
  const actualBuf = Buffer.from(sha256Hex(cookieNonce), 'utf8');
  const valid =
    expectedBuf.length === actualBuf.length &&
    crypto.timingSafeEqual(expectedBuf, actualBuf);
  return valid ? entry : null;
}

export function saveOidcSession(
  token: string,
  sessionTimeoutMinutes: number,
  maxTokenLifetimeMs = 24 * 60 * 60 * 1000,
): string {
  const now = Date.now();
  for (const [key, entry] of sessions.entries()) {
    if (entry.maxExpiresAt <= now || entry.lastActiveAt + sessionTimeoutMinutes * 60_000 <= now) {
      sessions.delete(key);
    }
  }
  while (sessions.size >= MAX_SESSIONS) {
    const oldestKey = sessions.keys().next().value;
    if (!oldestKey) break;
    sessions.delete(oldestKey);
  }
  const sessionId = crypto.randomBytes(32).toString('hex');
  sessions.set(sessionId, {
    token,
    createdAt: now,
    lastActiveAt: now,
    maxExpiresAt: now + maxTokenLifetimeMs,
  });
  return sessionId;
}

export function getOidcSessionToken(
  sessionId: string | undefined,
  sessionTimeoutMinutes: number,
): string | null {
  if (!sessionId) return null;
  const entry = sessions.get(sessionId);
  if (!entry) return null;
  const now = Date.now();
  const idleCutoff = entry.lastActiveAt + Math.max(1, sessionTimeoutMinutes) * 60_000;
  if (entry.maxExpiresAt <= now || idleCutoff <= now) {
    sessions.delete(sessionId);
    return null;
  }
  entry.lastActiveAt = now;
  return entry.token;
}

export function deleteOidcSession(sessionId: string | undefined): void {
  if (sessionId) sessions.delete(sessionId);
}

export function clearAllOidcTestStores(): void {
  pendingStates.clear();
  sessions.clear();
  discoveryCache.clear();
}

function isPrivateOrLocalHostname(hostname: string): boolean {
  const lower = hostname.toLowerCase();
  if (lower === 'localhost' || lower.endsWith('.local') || lower === '::1') return true;
  const ipVer = net.isIP(lower);
  if (ipVer === 4) {
    const [a, b] = lower.split('.').map(Number);
    if (a === 127 || a === 10 || a === 0) return true;
    if (a === 169 && b === 254) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
  } else if (ipVer === 6) {
    if (lower === '::1' || lower.startsWith('fc') || lower.startsWith('fd') || lower.startsWith('fe80')) {
      return true;
    }
  }
  return false;
}

export function isSafePublicHttpsUrl(raw: string): boolean {
  try {
    const u = new URL(raw);
    if (u.protocol !== 'https:') return false;
    return !isPrivateOrLocalHostname(u.hostname);
  } catch {
    return false;
  }
}

export async function resolveOidcEndpoints(params: {
  issuer?: string;
  authorizeUrl?: string;
  tokenUrl?: string;
  fetchDiscovery?: (url: string) => Promise<{ authorization_endpoint?: string; token_endpoint?: string }>;
}): Promise<{ authorizeUrl: string; tokenUrl: string }> {
  const explicitAuth = params.authorizeUrl?.trim();
  const explicitToken = params.tokenUrl?.trim();
  if (explicitAuth && explicitToken) {
    if (!params.fetchDiscovery && (!isSafePublicHttpsUrl(explicitAuth) || !isSafePublicHttpsUrl(explicitToken))) {
      throw new Error('Configured OIDC authorize/token endpoints must use public HTTPS URLs.');
    }
    return { authorizeUrl: explicitAuth, tokenUrl: explicitToken };
  }

  const issuer = params.issuer?.trim();
  if (!issuer) {
    throw new Error('OIDC_ISSUER is not configured.');
  }

  const cached = discoveryCache.get(issuer);
  if (cached && cached.expiresAt > Date.now()) {
    return {
      authorizeUrl: explicitAuth || cached.authorizeUrl,
      tokenUrl: explicitToken || cached.tokenUrl,
    };
  }

  const discoveryUrl = `${issuer.replace(/\/+$/, '')}/.well-known/openid-configuration`;
  if (!params.fetchDiscovery && !isSafePublicHttpsUrl(discoveryUrl)) {
    throw new Error('OIDC issuer discovery URL must use a public HTTPS endpoint.');
  }

  const doc = params.fetchDiscovery
    ? await params.fetchDiscovery(discoveryUrl)
    : await (async () => {
        const resp = await fetch(discoveryUrl, { signal: AbortSignal.timeout(5000) });
        if (!resp.ok) {
          throw new Error(`OIDC discovery failed with HTTP ${resp.status}.`);
        }
        return (await resp.json()) as { authorization_endpoint?: string; token_endpoint?: string };
      })();

  const authorizeUrl = explicitAuth || doc.authorization_endpoint?.trim() || '';
  const tokenUrl = explicitToken || doc.token_endpoint?.trim() || '';
  if (!authorizeUrl || !tokenUrl) {
    throw new Error('OIDC discovery response is missing authorization_endpoint or token_endpoint.');
  }
  if (!params.fetchDiscovery && (!isSafePublicHttpsUrl(authorizeUrl) || !isSafePublicHttpsUrl(tokenUrl))) {
    throw new Error('Discovered OIDC endpoints must use public HTTPS URLs.');
  }

  discoveryCache.set(issuer, {
    authorizeUrl,
    tokenUrl,
    expiresAt: Date.now() + DISCOVERY_TTL_MS,
  });
  return { authorizeUrl, tokenUrl };
}

export function renderOAuthCallbackHtml(success: boolean, errorMessage?: string): string {
  const payload = success
    ? { type: 'OAUTH_AUTH_SUCCESS' }
    : { type: 'OAUTH_AUTH_ERROR', error: errorMessage || 'Authentication failed' };
  const safeJson = JSON.stringify(payload).replace(/</g, '\\u003c');
  const statusHeading = success ? 'Sign-in verified' : 'Sign-in failed';
  const statusText = success
    ? 'Authentication successful. This window should close automatically.'
    : 'Authentication could not be completed. You can close this window and try again.';

  return `<!doctype html>
<html>
  <head>
    <meta charset="utf-8" />
    <title>NexusAI OIDC Callback</title>
    <style>
      body { font-family: system-ui, -apple-system, sans-serif; background: #070B14; color: #E2E8F0; padding: 2rem; }
      .card { max-width: 420px; margin: 2rem auto; padding: 1.5rem; border-radius: 12px; background: #0D1424; border: 1px solid #1E293B; }
      h1 { font-size: 1rem; margin: 0 0 0.5rem; color: #F8FAFC; }
      p { font-size: 0.875rem; margin: 0; color: #94A3B8; line-height: 1.5; }
    </style>
  </head>
  <body>
    <div class="card">
      <h1>${statusHeading}</h1>
      <p>${statusText}</p>
    </div>
    <script>
      (function () {
        var msg = ${safeJson};
        if (window.opener) {
          window.opener.postMessage(msg, window.location.origin);
          window.close();
        } else {
          window.location.href = '/';
        }
      })();
    </script>
  </body>
</html>`;
}
