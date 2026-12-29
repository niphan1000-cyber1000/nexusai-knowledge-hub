/**
 * Server-side runtime configuration separating DEMO and LIVE execution modes.
 * Application mode is immutable for the lifetime of the server process.
 * Never exposes secrets to the browser. Prefers fail-closed defaults for LIVE mode.
 */
import type { AppMode } from '../../shared/types';
import { isGeminiConfigured } from './gemini';

export interface RuntimeConfig {
  readonly mode: AppMode;
  readonly nodeEnv: string;
  readonly port: number;
  readonly trustProxy: boolean | number;
  readonly databaseUrl: string | undefined;
  readonly embeddingDimensions: number;
  readonly allowedOrigins: string[];
  readonly allowDemoIdentity: boolean;
  readonly allowLexicalFallbackInLive: boolean;
  readonly failClosedOnLiveStartup: boolean;
  readonly geminiConfigured: boolean;
  readonly oidcIssuer?: string;
  readonly oidcAudience?: string;
  readonly oidcJwksUri?: string;
  readonly oidcClientId?: string;
  readonly oidcClientSecret?: string;
  readonly oidcSessionSecret?: string;
  readonly oidcAuthorizeUrl?: string;
  readonly oidcTokenUrl?: string;
  readonly oidcScope: string;
}

export const MIN_OIDC_SESSION_SECRET_LENGTH = 32;

export function isOidcSessionSecretValid(secret?: string): boolean {
  return (secret?.trim().length ?? 0) >= MIN_OIDC_SESSION_SECRET_LENGTH;
}

export function loadRuntimeConfig(overrides?: Partial<RuntimeConfig>): RuntimeConfig {
  const nodeEnv = overrides?.nodeEnv ?? process.env.NODE_ENV ?? 'development';
  const rawModeEnv = process.env.APP_MODE?.trim().toUpperCase();
  // Fail closed in production: if APP_MODE is not explicitly set, require LIVE instead of silently exposing DEMO Admin.
  const inferredMode: AppMode =
    rawModeEnv === 'LIVE' ? 'LIVE' : rawModeEnv === 'DEMO' ? 'DEMO' : nodeEnv === 'production' ? 'LIVE' : 'DEMO';
  const mode: AppMode = overrides?.mode ?? inferredMode;
  const databaseUrl = overrides?.databaseUrl ?? (process.env.DATABASE_URL?.trim() || undefined);

  const rawTrustProxy = process.env.TRUST_PROXY?.trim();
  const hasCloudProxyUrl = Boolean(process.env.APP_URL?.trim() && process.env.APP_URL.trim() !== 'MY_APP_URL');
  let trustProxy: boolean | number = nodeEnv === 'production' || hasCloudProxyUrl ? 1 : false;
  if (overrides?.trustProxy !== undefined) {
    trustProxy = overrides.trustProxy;
  } else if (rawTrustProxy) {
    if (rawTrustProxy === 'true') trustProxy = true;
    else if (rawTrustProxy === 'false') trustProxy = false;
    else if (/^\d+$/.test(rawTrustProxy)) trustProxy = Number(rawTrustProxy);
  }

  const rawDims = Number(overrides?.embeddingDimensions ?? process.env.EMBEDDING_DIMENSIONS ?? 768);
  const embeddingDimensions = Number.isInteger(rawDims) && rawDims > 0 ? rawDims : 768;

  const allowedOrigins =
    overrides?.allowedOrigins ??
    (process.env.ALLOWED_ORIGINS ?? '')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);

  // DEMO identity header is strictly disabled in LIVE mode regardless of env var.
  const allowDemoIdentity =
    mode === 'DEMO' && (overrides?.allowDemoIdentity ?? process.env.ENABLE_DEMO_IDENTITY !== 'false');

  const allowLexicalFallbackInLive =
    overrides?.allowLexicalFallbackInLive ?? process.env.ALLOW_LEXICAL_FALLBACK_IN_LIVE === 'true';

  const failClosedOnLiveStartup =
    overrides?.failClosedOnLiveStartup ?? process.env.LIVE_FAIL_CLOSED_STARTUP !== 'false';

  const geminiConfigured = overrides?.geminiConfigured ?? isGeminiConfigured();

  return Object.freeze({
    mode,
    nodeEnv,
    port: overrides?.port ?? Number(process.env.PORT ?? 3000),
    trustProxy,
    databaseUrl,
    embeddingDimensions,
    allowedOrigins,
    allowDemoIdentity,
    allowLexicalFallbackInLive,
    failClosedOnLiveStartup,
    geminiConfigured,
    oidcIssuer: overrides?.oidcIssuer ?? (process.env.OIDC_ISSUER?.trim() || undefined),
    oidcAudience: overrides?.oidcAudience ?? (process.env.OIDC_AUDIENCE?.trim() || undefined),
    oidcJwksUri: overrides?.oidcJwksUri ?? (process.env.OIDC_JWKS_URI?.trim() || undefined),
    oidcClientId: overrides?.oidcClientId ?? (process.env.OIDC_CLIENT_ID?.trim() || undefined),
    oidcClientSecret: overrides?.oidcClientSecret ?? (process.env.OIDC_CLIENT_SECRET?.trim() || undefined),
    oidcSessionSecret: overrides?.oidcSessionSecret ?? (process.env.OIDC_SESSION_SECRET?.trim() || undefined),
    oidcAuthorizeUrl: overrides?.oidcAuthorizeUrl ?? (process.env.OIDC_AUTHORIZE_URL?.trim() || undefined),
    oidcTokenUrl: overrides?.oidcTokenUrl ?? (process.env.OIDC_TOKEN_URL?.trim() || undefined),
    oidcScope: overrides?.oidcScope ?? (process.env.OIDC_SCOPE?.trim() || 'openid profile email'),
  });
}

export function assertLiveSsoSessionSecret(
  config: Pick<RuntimeConfig, 'mode' | 'oidcClientId' | 'oidcSessionSecret'>,
): void {
  if (config.mode === 'LIVE' && Boolean(config.oidcClientId) && !isOidcSessionSecretValid(config.oidcSessionSecret)) {
    throw new Error(
      `Refusing to start in LIVE mode with SSO enabled: OIDC_SESSION_SECRET must be configured with at least ${MIN_OIDC_SESSION_SECRET_LENGTH} characters.`,
    );
  }
}

export interface LiveRequirementCheck {
  ready: boolean;
  missing: string[];
}

export function checkLiveModeRequirements(params: {
  authProviderConfigured: boolean;
  ssoConfigured?: boolean;
  oidcSessionSecretConfigured?: boolean;
  databaseConnected: boolean;
  geminiConfigured: boolean;
}): LiveRequirementCheck {
  const missing: string[] = [];
  if (!params.authProviderConfigured) {
    missing.push('Verified authentication provider is not configured (set OIDC_ISSUER, OIDC_AUDIENCE, and OIDC_JWKS_URI).');
  }
  if (params.ssoConfigured && !params.oidcSessionSecretConfigured) {
    missing.push(
      `OIDC_SESSION_SECRET must be configured with at least ${MIN_OIDC_SESSION_SECRET_LENGTH} characters when SSO (OIDC_CLIENT_ID) is enabled in LIVE mode.`,
    );
  }
  if (!params.databaseConnected) {
    missing.push('PostgreSQL + pgvector readiness verification has not passed (connectivity, vector/pg_trgm extensions, schema v004, and embedding dimension).');
  }
  if (!params.geminiConfigured) {
    missing.push('GEMINI_API_KEY is not configured on the server for LIVE generation and embeddings.');
  }
  return { ready: missing.length === 0, missing };
}
