/**
 * Authentication and centralized authorization middleware.
 * Strictly separates simulated DEMO identity from verified LIVE authentication.
 * Fails closed: never defaults missing or unknown users to Platform Administrator.
 */
import type { NextFunction, Request, RequestHandler, Response } from 'express';
import type { AppMode, AuthMode, IntegrationCheck, User } from '../../shared/types';
import { hasPermission, type Permission } from '../core/security';

export interface TokenVerifyOptions {
  expectedNonce?: string;
  allowedAudiences?: string[];
  /** When true, enforces strict OIDC ID token aud and azp rules (never applied to access tokens). */
  isIdToken?: boolean;
  /** Expected OIDC_CLIENT_ID required when isIdToken is true. */
  expectedClientId?: string;
}

export interface AuthProvider {
  readonly name: string;
  isConfigured(): boolean;
  verifyRequest(req: Request): Promise<User | null>;
  verifyBearerToken?(token: string, options?: TokenVerifyOptions): Promise<User | null>;
  checkHealth(): Promise<IntegrationCheck>;
}

/**
 * Default fail-closed LIVE authentication provider used until a real
 * OIDC / JWT / Firebase Auth verifier is plugged in.
 */
export class UnconfiguredLiveAuthProvider implements AuthProvider {
  readonly name = 'unconfigured-live-auth';

  isConfigured(): boolean {
    return false;
  }

  async verifyRequest(_req: Request): Promise<User | null> {
    return null;
  }

  async checkHealth(): Promise<IntegrationCheck> {
    return {
      status: 'unavailable',
      label: 'Auth Provider Missing',
      detail: 'No verified LIVE authentication provider (OIDC/JWT/Firebase Auth) is configured. LIVE mode fails closed.',
    };
  }
}

export interface AuthenticatedLocals {
  requestId: string;
  user?: User;
  authMode?: AuthMode;
}

function sendAuthError(res: Response, status: number, code: string, message: string): void {
  res.status(status).json({
    error: {
      code,
      message,
      requestId: res.locals.requestId ?? 'unknown',
    },
  });
}

export function getAuthenticatedUser(res: Response): User | null {
  return (res.locals.user as User | undefined) ?? null;
}

export function getAuthMode(res: Response): AuthMode {
  return (res.locals.authMode as AuthMode | undefined) ?? 'demo-simulated';
}

export interface CreateAuthMiddlewareOptions {
  getMode: () => AppMode;
  allowDemoIdentity: boolean;
  lookupDemoUser: (id: string) => User | null | Promise<User | null>;
  liveAuthProvider: AuthProvider;
  resolveCookieSessionToken?: (req: Request) => Promise<string | null> | string | null;
  validateCookieMutationOrigin?: (req: Request) => boolean;
}

const MUTATING_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

export function createAuthMiddleware(options: CreateAuthMiddlewareOptions): RequestHandler {
  return async (req: Request, res: Response, next: NextFunction) => {
    const mode = options.getMode();

    // LIVE mode: strictly ignore X-Nexus-User-Id and fail closed without real auth.
    if (mode === 'LIVE') {
      if (!options.liveAuthProvider.isConfigured()) {
        sendAuthError(
          res,
          503,
          'AUTH_PROVIDER_UNAVAILABLE',
          'LIVE mode authentication provider is not configured. Requests fail closed.',
        );
        return;
      }

      const hasBearer =
        typeof req.headers.authorization === 'string' && req.headers.authorization.startsWith('Bearer ');

      if (typeof req.headers['x-nexus-user-id'] === 'string' && !hasBearer) {
        sendAuthError(
          res,
          401,
          'SIMULATED_IDENTITY_REJECTED',
          'Simulated X-Nexus-User-Id header is forbidden in LIVE mode. Provide a verified Authorization credential.',
        );
        return;
      }

      let verified: User | null = null;
      let usedCookieSession = false;
      try {
        if (hasBearer) {
          verified = await options.liveAuthProvider.verifyRequest(req);
        } else if (options.resolveCookieSessionToken && options.liveAuthProvider.verifyBearerToken) {
          const sessionToken = await options.resolveCookieSessionToken(req);
          if (sessionToken) {
            usedCookieSession = true;
            if (
              MUTATING_METHODS.has(req.method.toUpperCase()) &&
              options.validateCookieMutationOrigin &&
              !options.validateCookieMutationOrigin(req)
            ) {
              sendAuthError(
                res,
                403,
                'CSRF_ORIGIN_REJECTED',
                'Cross-origin cookie-authenticated mutations are forbidden.',
              );
              return;
            }
            verified = await options.liveAuthProvider.verifyBearerToken(sessionToken);
          }
        } else {
          verified = await options.liveAuthProvider.verifyRequest(req);
        }
      } catch (err) {
        const status = (err as { status?: number }).status;
        const code = (err as { code?: string }).code;
        if ((status === 409 || status === 503) && code) {
          sendAuthError(res, status, code, err instanceof Error ? err.message : 'Authentication failed.');
          return;
        }
        sendAuthError(res, 401, 'AUTHENTICATION_FAILED', 'Failed to verify authentication credentials.');
        return;
      }

      if (!verified) {
        sendAuthError(
          res,
          401,
          'UNAUTHENTICATED',
          usedCookieSession
            ? 'Your enterprise SSO session expired or is no longer authorized. Please sign in again.'
            : 'Valid authentication credentials are required in LIVE mode.',
        );
        return;
      }

      res.locals.user = { ...verified, isSimulatedIdentity: false };
      res.locals.authMode = 'live-verified';
      next();
      return;
    }

    // DEMO mode: only accept simulated identity when explicitly enabled.
    if (!options.allowDemoIdentity) {
      sendAuthError(
        res,
        503,
        'DEMO_IDENTITY_DISABLED',
        'Simulated DEMO identity is disabled by server configuration.',
      );
      return;
    }

    const rawUserId = req.headers['x-nexus-user-id'];
    const userId = typeof rawUserId === 'string' ? rawUserId.trim() : '';
    if (!userId) {
      sendAuthError(
        res,
        401,
        'MISSING_IDENTITY',
        'Missing X-Nexus-User-Id header for DEMO mode. Unknown or missing identities are never granted default privileges.',
      );
      return;
    }

    let demoUser: User | null = null;
    try {
      demoUser = await options.lookupDemoUser(userId);
    } catch {
      sendAuthError(res, 503, 'AUTH_LOOKUP_FAILED', 'Failed to resolve DEMO user identity.');
      return;
    }
    if (!demoUser) {
      sendAuthError(
        res,
        401,
        'UNKNOWN_IDENTITY',
        `Unknown DEMO user identity "${userId}".`,
      );
      return;
    }

    res.locals.user = { ...demoUser, isSimulatedIdentity: true };
    res.locals.authMode = 'demo-simulated';
    next();
  };
}

export function requireAuth(req: Request, res: Response, next: NextFunction): void {
  void req;
  if (!getAuthenticatedUser(res)) {
    sendAuthError(res, 401, 'UNAUTHENTICATED', 'Authentication is required.');
    return;
  }
  next();
}

export function requirePermission(permission: Permission): RequestHandler {
  return (_req: Request, res: Response, next: NextFunction) => {
    const user = getAuthenticatedUser(res);
    if (!user) {
      sendAuthError(res, 401, 'UNAUTHENTICATED', 'Authentication is required.');
      return;
    }
    if (!hasPermission(user, permission)) {
      sendAuthError(
        res,
        403,
        'FORBIDDEN',
        `Role "${user.role}" is not authorized for permission "${permission}".`,
      );
      return;
    }
    next();
  };
}
