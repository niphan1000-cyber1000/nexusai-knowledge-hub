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
  __nexusEphemeralSessionSecret?: Buffer;
};

const pendingStates = (globalStore.__nexusOAuthPendingStates ??= new Map());
const sessions = (globalStore.__nexusOidcSessions ??= new Map());
const discoveryCache = (globalStore.__nexusOidcDiscovery ??= new Map());

function sha256Hex(value: string): string {
  return crypto.createHash('sha256').update(value, 'utf8').digest('hex');
}

const TOKEN_ENVELOPE_VERSION = 'v1';
const TOKEN_AAD = Buffer.from('nexusai-oidc-session-v1', 'utf8');
export const MIN_OIDC_SESSION_SECRET_LENGTH = 32;

export function hasValidOidcSessionSecret(secretOverride?: string): boolean {
  const configured = (secretOverride ?? process.env['OIDC_SESSION_SECRET'] ?? '').trim();
  return configured.length >= MIN_OIDC_SESSION_SECRET_LENGTH;
}

function resolveMasterSecret(secretOverride?: string, requireExplicitSecret = false): Buffer {
  const explicitOidcSecret = (secretOverride ?? process.env['OIDC_SESSION_SECRET'] ?? '').trim();
  if (requireExplicitSecret) {
    if (explicitOidcSecret.length < MIN_OIDC_SESSION_SECRET_LENGTH) {
      const err = new Error(
        `OIDC_SESSION_SECRET must be set to at least ${MIN_OIDC_SESSION_SECRET_LENGTH} characters when SSO is enabled in LIVE mode.`,
      ) as Error & { code?: string; status?: number };
      err.code = 'OIDC_SESSION_SECRET_INVALID';
      err.status = 503;
      throw err;
    }
    return crypto.createHash('sha256').update(explicitOidcSecret, 'utf8').digest();
  }
  const configured = explicitOidcSecret || process.env['SESSION_ENCRYPTION_KEY']?.trim();
  if (configured) {
    return crypto.createHash('sha256').update(configured, 'utf8').digest();
  }
  if (!globalStore.__nexusEphemeralSessionSecret) {
    globalStore.__nexusEphemeralSessionSecret = crypto.randomBytes(32);
  }
  return globalStore.__nexusEphemeralSessionSecret;
}

function derivePurposeKey(info: string, secretOverride?: string, requireExplicitSecret = false): Buffer {
  const ikm = resolveMasterSecret(secretOverride, requireExplicitSecret);
  return Buffer.from(
    crypto.hkdfSync('sha256', ikm, Buffer.from('nexusai-oidc-salt', 'utf8'), Buffer.from(info, 'utf8'), 32),
  );
}

export function hashOidcSessionId(
  rawSessionId: string,
  secretOverride?: string,
  requireExplicitSecret = false,
): string {
  const hmacKey = derivePurposeKey('oidc-session-id-hmac', secretOverride, requireExplicitSecret);
  return crypto.createHmac('sha256', hmacKey).update(rawSessionId, 'utf8').digest('hex');
}

export function encryptOidcToken(
  plaintextToken: string,
  secretOverride?: string,
  requireExplicitSecret = false,
): string {
  const encKey = derivePurposeKey('oidc-token-aes256gcm', secretOverride, requireExplicitSecret);
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', encKey, iv);
  cipher.setAAD(TOKEN_AAD);
  const ciphertext = Buffer.concat([cipher.update(plaintextToken, 'utf8'), cipher.final()]);
  const authTag = cipher.getAuthTag();
  return `${TOKEN_ENVELOPE_VERSION}:${iv.toString('base64url')}:${authTag.toString('base64url')}:${ciphertext.toString('base64url')}`;
}

export function decryptOidcToken(
  payload: string,
  secretOverride?: string,
  requireExplicitSecret = false,
): string | null {
  if (!payload || typeof payload !== 'string') return null;
  const parts = payload.split(':');
  if (parts.length !== 4 || parts[0] !== TOKEN_ENVELOPE_VERSION) return null;
  try {
    const iv = Buffer.from(parts[1], 'base64url');
    const authTag = Buffer.from(parts[2], 'base64url');
    const ciphertext = Buffer.from(parts[3], 'base64url');
    if (iv.length !== 12 || authTag.length !== 16) return null;

    const encKey = derivePurposeKey('oidc-token-aes256gcm', secretOverride, requireExplicitSecret);
    const decipher = crypto.createDecipheriv('aes-256-gcm', encKey, iv);
    decipher.setAAD(TOKEN_AAD);
    decipher.setAuthTag(authTag);
    const plain = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
    return plain.toString('utf8');
  } catch (err) {
    if ((err as { code?: string }).code === 'OIDC_SESSION_SECRET_INVALID') {
      throw err;
    }
    return null;
  }
}

export interface OidcSessionStoreAdapter {
  saveOidcSessionRecord?(record: {
    sessionIdHash: string;
    userId: string | null;
    tokenCiphertext: string;
    createdAt: string;
    lastActiveAt: string;
    maxExpiresAt: string;
  }): Promise<void>;
  getOidcSessionRecord?(sessionIdHash: string): Promise<{
    sessionIdHash: string;
    userId: string | null;
    tokenCiphertext: string;
    createdAt: string;
    lastActiveAt: string;
    maxExpiresAt: string;
  } | null>;
  touchOidcSessionRecord?(sessionIdHash: string, lastActiveAt: string): Promise<void>;
  deleteOidcSessionRecord?(sessionIdHash: string): Promise<void>;
  purgeExpiredOidcSessions?(idleCutoffIso: string): Promise<number>;
  saveOAuthStateRecord?(record: {
    stateHash: string;
    nonceHash: string;
    codeVerifierCiphertext: string;
    oidcNonce: string;
    redirectUri: string;
    expiresAt: string;
    createdAt: string;
  }): Promise<void>;
  consumeOAuthStateRecord?(stateHash: string): Promise<{
    stateHash: string;
    nonceHash: string;
    codeVerifierCiphertext: string;
    oidcNonce: string;
    redirectUri: string;
    expiresAt: string;
    createdAt?: string;
  } | null>;
  purgeExpiredOAuthStates?(nowIso?: string): Promise<number>;
}

function isLoopbackHostname(hostname: string): boolean {
  const lower = hostname.toLowerCase().replace(/^\[|\]$/g, '');
  return lower === 'localhost' || lower === '127.0.0.1' || lower === '::1';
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

export function getAppUrl(req?: Request, configuredAppUrl?: string): string {
  const explicit = configuredAppUrl?.trim();
  if (explicit && explicit !== 'MY_APP_URL') {
    return explicit.replace(/\/+$/, '');
  }
  const envUrl = process.env['APP_URL']?.trim();
  if (envUrl && envUrl !== 'MY_APP_URL') {
    return envUrl.replace(/\/+$/, '');
  }
  if (req) {
    return getRequestOrigin(req);
  }
  return `http://localhost:${process.env['PORT'] || 3000}`;
}

export function validateOAuthRedirectUri(
  redirectUri: string,
  opts?: { appUrl?: string; nodeEnv?: string; callbackPath?: string },
): boolean {
  try {
    const parsed = new URL(redirectUri);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
    if (parsed.username || parsed.password || parsed.hash) return false;
    if (opts?.callbackPath && parsed.pathname !== opts.callbackPath) return false;
    if (opts?.nodeEnv === 'production' && parsed.protocol !== 'https:') return false;
    if (opts?.appUrl) {
      const trustedOrigin = new URL(opts.appUrl).origin;
      if (parsed.origin !== trustedOrigin) return false;
    }
    return true;
  } catch {
    return false;
  }
}

export function resolveTrustedRedirectUri(
  req: Request,
  callbackPath = '/auth/callback',
  opts?: { appUrl?: string; mode?: string; nodeEnv?: string },
): string {
  const envAppUrl =
    opts && 'appUrl' in opts
      ? (opts.appUrl?.trim() || '')
      : (process.env['APP_URL']?.trim() || '');
  const hasConfiguredAppUrl = Boolean(envAppUrl && envAppUrl !== 'MY_APP_URL');

  if (hasConfiguredAppUrl && envAppUrl) {
    let parsedAppUrl: URL;
    try {
      parsedAppUrl = new URL(envAppUrl);
    } catch {
      const err = new Error('Configured APP_URL is malformed.') as Error & { code?: string; status?: number };
      err.code = 'UNTRUSTED_REDIRECT_ORIGIN';
      err.status = 500;
      throw err;
    }
    if (opts?.nodeEnv === 'production' && parsedAppUrl.protocol !== 'https:') {
      const err = new Error('Configured APP_URL must use HTTPS in production.') as Error & {
        code?: string;
        status?: number;
      };
      err.code = 'UNTRUSTED_REDIRECT_ORIGIN';
      err.status = 500;
      throw err;
    }
    return `${parsedAppUrl.origin}${callbackPath}`;
  }

  if (opts?.mode === 'LIVE' && opts?.nodeEnv === 'production') {
    const err = new Error(
      'Fixed trusted HTTPS APP_URL must be configured for OIDC redirect URI resolution in LIVE production deployments.',
    ) as Error & { code?: string; status?: number };
    err.code = 'UNTRUSTED_REDIRECT_ORIGIN';
    err.status = 503;
    throw err;
  }

  // Without explicit APP_URL (dev/test harnesses), reject any non-loopback or spoofed forwarded host in LIVE mode.
  const forwardedHostHeader =
    typeof req.headers['x-forwarded-host'] === 'string'
      ? req.headers['x-forwarded-host'].split(',')[0].trim()
      : undefined;
  const rawHostHeader = req.headers.host?.trim();
  if (forwardedHostHeader) {
    let fwdHost = '';
    try {
      fwdHost = new URL(`http://${forwardedHostHeader}`).hostname;
    } catch {
      fwdHost = '';
    }
    if (!fwdHost || !isLoopbackHostname(fwdHost)) {
      const err = new Error(
        `Untrusted forwarded redirect host "${forwardedHostHeader}". Configure a fixed APP_URL.`,
      ) as Error & { code?: string; status?: number };
      err.code = 'UNTRUSTED_REDIRECT_ORIGIN';
      err.status = 400;
      throw err;
    }
  }
  const effectiveOrigin = getRequestOrigin(req);
  let effectiveHostname = '';
  try {
    effectiveHostname = new URL(effectiveOrigin).hostname;
  } catch {
    effectiveHostname = '';
  }
  if (opts?.mode === 'LIVE' && (!effectiveHostname || !isLoopbackHostname(effectiveHostname))) {
    const err = new Error(
      `Untrusted OAuth redirect host "${rawHostHeader || effectiveOrigin}". Set APP_URL to a trusted origin.`,
    ) as Error & { code?: string; status?: number };
    err.code = 'UNTRUSTED_REDIRECT_ORIGIN';
    err.status = 400;
    throw err;
  }

  return `${effectiveOrigin}${callbackPath}`;
}

export function getRedirectUri(req?: Request, callbackPath = '/auth/callback'): string {
  return `${getAppUrl(req)}${callbackPath}`;
}

export function isHttpsRequest(req: Request, opts?: { appUrl?: string }): boolean {
  const rawAppUrl =
    opts && 'appUrl' in opts ? opts.appUrl?.trim() : process.env['APP_URL']?.trim();
  if (rawAppUrl && rawAppUrl !== 'MY_APP_URL' && rawAppUrl.startsWith('https://')) {
    return true;
  }
  if (req.secure) return true;
  return false;
}

export function isAllowedCookieMutationOrigin(
  req: Request,
  opts?: { appUrl?: string; nodeEnv?: string },
): boolean {
  const origin = req.headers.origin;
  if (!origin || origin === 'null') return false;

  let parsedUrl: URL;
  try {
    parsedUrl = new URL(origin);
    if (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') {
      return false;
    }
  } catch {
    return false;
  }
  const parsedOrigin = parsedUrl.origin;

  const nodeEnv = opts?.nodeEnv ?? process.env['NODE_ENV'] ?? 'development';
  const rawAppUrl =
    opts && 'appUrl' in opts ? opts.appUrl?.trim() : process.env['APP_URL']?.trim();
  const hasConfiguredAppUrl = Boolean(rawAppUrl && rawAppUrl !== 'MY_APP_URL');

  if (hasConfiguredAppUrl && rawAppUrl) {
    try {
      const configuredOrigin = new URL(rawAppUrl).origin;
      if (parsedOrigin === configuredOrigin) {
        return true;
      }
      if (nodeEnv === 'production') {
        return false;
      }
    } catch {
      return false;
    }
  }

  // Fail closed in production: never derive trusted CSRF origins from Host, X-Forwarded-Host, or X-Forwarded-Proto.
  if (nodeEnv === 'production') {
    return false;
  }

  // Local dev/test fallback outside production: allow direct loopback Host using actual TLS state.
  // Never honor X-Forwarded-Host or X-Forwarded-Proto for CSRF trust decisions.
  const rawHost = req.headers.host?.trim();
  if (!rawHost) return false;
  try {
    const scheme = req.socket && 'encrypted' in req.socket && req.socket.encrypted ? 'https' : 'http';
    const directLocalOrigin = new URL(`${scheme}://${rawHost}`);
    if (!isLoopbackHostname(directLocalOrigin.hostname)) {
      return false;
    }
    return parsedOrigin === directLocalOrigin.origin;
  } catch {
    return false;
  }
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
    appUrl?: string;
  },
): void {
  const https = isHttpsRequest(opts.req, { appUrl: opts.appUrl });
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

export function clearCookieAttributeHeader(
  res: Response,
  name: string,
  req: Request,
  cookiePath: string,
  appUrl?: string,
): void {
  setCookieAttributeHeader(res, name, '', { req, path: cookiePath, maxAgeSeconds: 0, appUrl });
}

export function createPkcePair(): { codeVerifier: string; codeChallenge: string } {
  const codeVerifier = crypto.randomBytes(32).toString('base64url');
  const codeChallenge = crypto.createHash('sha256').update(codeVerifier, 'utf8').digest('base64url');
  return { codeVerifier, codeChallenge };
}

export function createOAuthState(
  redirectUri: string,
  ttlMs = STATE_TTL_MS,
): {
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
    expiresAt: now + Math.max(100, ttlMs),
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

export async function createPersistedOAuthState(
  params: {
    redirectUri: string;
    secretOverride?: string;
    requireExplicitSecret?: boolean;
    ttlMs?: number;
  },
  store?: OidcSessionStoreAdapter,
): Promise<{
  state: string;
  nonce: string;
  codeVerifier: string;
  codeChallenge: string;
  oidcNonce: string;
}> {
  const ttlMs = Math.max(100, params.ttlMs ?? STATE_TTL_MS);
  if (store?.saveOAuthStateRecord) {
    const now = Date.now();
    const state = crypto.randomBytes(32).toString('hex');
    const nonce = crypto.randomBytes(32).toString('hex');
    const oidcNonce = crypto.randomBytes(24).toString('base64url');
    const { codeVerifier, codeChallenge } = createPkcePair();
    const codeVerifierCiphertext = encryptOidcToken(
      codeVerifier,
      params.secretOverride,
      Boolean(params.requireExplicitSecret),
    );

    await store.purgeExpiredOAuthStates?.(new Date(now).toISOString()).catch(() => undefined);
    await store.saveOAuthStateRecord({
      stateHash: sha256Hex(state),
      nonceHash: sha256Hex(nonce),
      codeVerifierCiphertext,
      oidcNonce,
      redirectUri: params.redirectUri,
      expiresAt: new Date(now + ttlMs).toISOString(),
      createdAt: new Date(now).toISOString(),
    });
    return { state, nonce, codeVerifier, codeChallenge, oidcNonce };
  }

  resolveMasterSecret(params.secretOverride, Boolean(params.requireExplicitSecret));
  return createOAuthState(params.redirectUri, ttlMs);
}

export async function consumePersistedOAuthState(
  params: {
    incomingState: string | undefined;
    cookieNonce: string | undefined;
    secretOverride?: string;
    requireExplicitSecret?: boolean;
  },
  store?: OidcSessionStoreAdapter,
): Promise<PendingOAuthState | null> {
  if (!params.incomingState || !params.cookieNonce) return null;
  if (store?.consumeOAuthStateRecord) {
    const stateHash = sha256Hex(params.incomingState);
    const record = await store.consumeOAuthStateRecord(stateHash);
    if (!record) return null;
    const expiresAtMs = Date.parse(record.expiresAt);
    if (Number.isNaN(expiresAtMs) || expiresAtMs <= Date.now()) return null;

    const expectedBuf = Buffer.from(record.nonceHash, 'utf8');
    const actualBuf = Buffer.from(sha256Hex(params.cookieNonce), 'utf8');
    const nonceValid =
      expectedBuf.length === actualBuf.length && crypto.timingSafeEqual(expectedBuf, actualBuf);
    if (!nonceValid) return null;

    const codeVerifier = decryptOidcToken(
      record.codeVerifierCiphertext,
      params.secretOverride,
      Boolean(params.requireExplicitSecret),
    );
    if (!codeVerifier) return null;

    return {
      nonceHash: record.nonceHash,
      codeVerifier,
      oidcNonce: record.oidcNonce,
      redirectUri: record.redirectUri,
      expiresAt: expiresAtMs,
    };
  }

  resolveMasterSecret(params.secretOverride, Boolean(params.requireExplicitSecret));
  return consumeOAuthState(params.incomingState, params.cookieNonce);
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
  sessions.set(hashOidcSessionId(sessionId), {
    token: encryptOidcToken(token),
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
  const sessionHash = hashOidcSessionId(sessionId);
  const entry = sessions.get(sessionHash);
  if (!entry) return null;
  const now = Date.now();
  const idleCutoff = entry.lastActiveAt + Math.max(1, sessionTimeoutMinutes) * 60_000;
  if (entry.maxExpiresAt <= now || idleCutoff <= now) {
    sessions.delete(sessionHash);
    return null;
  }
  entry.lastActiveAt = now;
  return decryptOidcToken(entry.token);
}

export function deleteOidcSession(sessionId: string | undefined): void {
  if (sessionId) sessions.delete(hashOidcSessionId(sessionId));
}

export async function savePersistedOidcSession(
  params: {
    token: string;
    userId?: string | null;
    sessionTimeoutMinutes: number;
    maxTokenLifetimeMs?: number;
    secretOverride?: string;
    requireExplicitSecret?: boolean;
  },
  store?: OidcSessionStoreAdapter,
): Promise<string> {
  const maxLife = params.maxTokenLifetimeMs ?? 24 * 60 * 60 * 1000;
  const secretOverride = params.secretOverride;
  const requireExplicitSecret = Boolean(params.requireExplicitSecret);
  if (store?.saveOidcSessionRecord) {
    const now = Date.now();
    const sessionId = crypto.randomBytes(32).toString('hex');
    const sessionIdHash = hashOidcSessionId(sessionId, secretOverride, requireExplicitSecret);
    const tokenCiphertext = encryptOidcToken(params.token, secretOverride, requireExplicitSecret);
    const idleCutoffIso = new Date(now - Math.max(1, params.sessionTimeoutMinutes) * 60_000).toISOString();
    await store.purgeExpiredOidcSessions?.(idleCutoffIso).catch(() => undefined);
    await store.saveOidcSessionRecord({
      sessionIdHash,
      userId: params.userId ?? null,
      tokenCiphertext,
      createdAt: new Date(now).toISOString(),
      lastActiveAt: new Date(now).toISOString(),
      maxExpiresAt: new Date(now + maxLife).toISOString(),
    });
    return sessionId;
  }
  resolveMasterSecret(secretOverride, requireExplicitSecret);
  return saveOidcSession(params.token, params.sessionTimeoutMinutes, maxLife);
}

export async function getPersistedOidcSessionToken(
  sessionId: string | undefined,
  sessionTimeoutMinutes: number,
  store?: OidcSessionStoreAdapter,
  opts?: { secretOverride?: string; requireExplicitSecret?: boolean },
): Promise<string | null> {
  if (!sessionId) return null;
  const secretOverride = opts?.secretOverride;
  const requireExplicitSecret = Boolean(opts?.requireExplicitSecret);
  if (store?.getOidcSessionRecord) {
    const sessionIdHash = hashOidcSessionId(sessionId, secretOverride, requireExplicitSecret);
    const record = await store.getOidcSessionRecord(sessionIdHash);
    if (!record) return null;
    const now = Date.now();
    const maxExpiresMs = Date.parse(record.maxExpiresAt);
    const lastActiveMs = Date.parse(record.lastActiveAt);
    const idleCutoff = lastActiveMs + Math.max(1, sessionTimeoutMinutes) * 60_000;
    if (Number.isNaN(maxExpiresMs) || Number.isNaN(lastActiveMs) || maxExpiresMs <= now || idleCutoff <= now) {
      await store.deleteOidcSessionRecord?.(sessionIdHash).catch(() => undefined);
      return null;
    }
    const token = decryptOidcToken(record.tokenCiphertext, secretOverride, requireExplicitSecret);
    if (!token) {
      await store.deleteOidcSessionRecord?.(sessionIdHash).catch(() => undefined);
      return null;
    }
    await store.touchOidcSessionRecord?.(sessionIdHash, new Date(now).toISOString()).catch(() => undefined);
    return token;
  }
  resolveMasterSecret(secretOverride, requireExplicitSecret);
  return getOidcSessionToken(sessionId, sessionTimeoutMinutes);
}

export async function deletePersistedOidcSession(
  sessionId: string | undefined,
  store?: OidcSessionStoreAdapter,
  opts?: { secretOverride?: string; requireExplicitSecret?: boolean },
): Promise<void> {
  if (!sessionId) return;
  if (store?.deleteOidcSessionRecord) {
    await store.deleteOidcSessionRecord(
      hashOidcSessionId(sessionId, opts?.secretOverride, Boolean(opts?.requireExplicitSecret)),
    );
    return;
  }
  deleteOidcSession(sessionId);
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

export function renderOAuthCallbackHtml(success: boolean, errorMessage?: string, scriptNonce?: string): string {
  const payload = success
    ? { type: 'OAUTH_AUTH_SUCCESS' }
    : { type: 'OAUTH_AUTH_ERROR', error: errorMessage || 'Authentication failed' };
  const safeJson = JSON.stringify(payload).replace(/</g, '\\u003c');
  const safeNonce = scriptNonce?.replace(/[^a-zA-Z0-9+/=_-]/g, '');
  const nonceAttr = safeNonce ? ` nonce="${safeNonce}"` : '';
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
    <script${nonceAttr}>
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
