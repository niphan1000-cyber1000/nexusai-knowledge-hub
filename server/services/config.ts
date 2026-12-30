/**
 * Server-side runtime configuration separating DEMO and LIVE execution modes.
 * Application mode is immutable for the lifetime of the server process.
 * Never exposes secrets to the browser. Prefers fail-closed defaults for LIVE mode.
 */
import type { AppMode } from '../../shared/types';
import {
  DEFAULT_ALLOWLIST_GENERATION_MODELS,
  DEFAULT_GEMINI_MODEL,
  GEMINI_EMBEDDING_MODEL,
  getConfiguredEmbeddingDimensions,
  isGeminiConfigured,
  isKnownSupportedGeminiEmbeddingModel,
  isKnownSupportedGeminiGenerationModel,
  REQUIRED_PGVECTOR_DIMENSIONS,
} from './gemini';

export type RateLimitBackendMode = 'redis' | 'gateway' | 'memory';

export interface RuntimeConfig {
  readonly mode: AppMode;
  readonly nodeEnv: string;
  readonly port: number;
  readonly appUrl?: string;
  readonly trustProxy: boolean | number;
  readonly cspFrameAncestors?: string;
  readonly databaseUrl: string | undefined;
  readonly embeddingDimensions: number;
  readonly geminiDefaultModel: string;
  readonly geminiAllowedModels: string[];
  readonly geminiEmbeddingModel: string;
  readonly agentMaxConcurrentRuns: number;
  readonly agentExecutionTimeoutMs: number;
  readonly allowedOrigins: string[];
  readonly allowDemoIdentity: boolean;
  readonly allowLexicalFallbackInLive: boolean;
  readonly failClosedOnLiveStartup: boolean;
  readonly geminiConfigured: boolean;
  readonly redisUrl?: string;
  readonly redisTlsCaPath?: string;
  readonly redisTimeoutMs: number;
  readonly gatewaySharedSecret?: string;
  readonly gatewaySecretHeader: string;
  readonly rateLimitBackend: RateLimitBackendMode;
  readonly rateLimitWindowMs: number;
  readonly rateLimitPreauthIpMax: number;
  readonly rateLimitMax: number;
  readonly rateLimitChatMax: number;
  readonly rateLimitEmbeddingsMax: number;
  readonly rateLimitUploadMax: number;
  readonly rateLimitAgentMax: number;
  readonly rateLimitTenantGeneralMax: number;
  readonly rateLimitTenantChatMax: number;
  readonly rateLimitTenantEmbeddingsMax: number;
  readonly rateLimitTenantUploadMax: number;
  readonly rateLimitTenantAgentMax: number;
  readonly rateLimitFailClosedOnRedisError: boolean;
  readonly rateLimitAllowMemoryFallbackInDemo: boolean;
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
export const DEFAULT_GEMINI_ALLOWED_MODELS = DEFAULT_ALLOWLIST_GENERATION_MODELS;

export function isOidcSessionSecretValid(secret?: string): boolean {
  return (secret?.trim().length ?? 0) >= MIN_OIDC_SESSION_SECRET_LENGTH;
}

export function normalizeConfiguredAppUrl(raw?: string): string | undefined {
  const trimmed = raw?.trim();
  if (!trimmed || trimmed === 'MY_APP_URL') return undefined;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return undefined;
    return parsed.origin;
  } catch {
    return undefined;
  }
}

export function isTrustedAppUrlValid(appUrl?: string, nodeEnv = 'development'): boolean {
  const normalized = normalizeConfiguredAppUrl(appUrl);
  if (!normalized) return false;
  if (nodeEnv === 'production') {
    try {
      const parsed = new URL(normalized);
      return parsed.protocol === 'https:';
    } catch {
      return false;
    }
  }
  return true;
}

function parsePositiveInt(raw: unknown, fallback: number, min = 1, max = 1_000_000): number {
  const n = Number(raw);
  if (Number.isInteger(n) && n >= min && n <= max) return n;
  return fallback;
}

export function loadRuntimeConfig(overrides?: Partial<RuntimeConfig>): RuntimeConfig {
  const nodeEnv = overrides?.nodeEnv ?? process.env.NODE_ENV ?? 'development';
  const rawModeEnv = process.env.APP_MODE?.trim().toUpperCase();
  // Fail closed in production: if APP_MODE is not explicitly set, require LIVE instead of silently exposing DEMO Admin.
  const inferredMode: AppMode =
    rawModeEnv === 'LIVE' ? 'LIVE' : rawModeEnv === 'DEMO' ? 'DEMO' : nodeEnv === 'production' ? 'LIVE' : 'DEMO';
  const mode: AppMode = overrides?.mode ?? inferredMode;
  const databaseUrl = overrides?.databaseUrl ?? (process.env.DATABASE_URL?.trim() || undefined);
  const appUrl =
    overrides?.appUrl !== undefined
      ? normalizeConfiguredAppUrl(overrides.appUrl)
      : normalizeConfiguredAppUrl(process.env.APP_URL);

  const rawTrustProxy = process.env.TRUST_PROXY?.trim();
  let trustProxy: boolean | number = false;
  if (overrides?.trustProxy !== undefined) {
    trustProxy = overrides.trustProxy;
  } else if (rawTrustProxy) {
    if (rawTrustProxy === 'true') trustProxy = true;
    else if (rawTrustProxy === 'false') trustProxy = false;
    else if (/^\d+$/.test(rawTrustProxy)) trustProxy = Number(rawTrustProxy);
  }

  const cspFrameAncestors =
    overrides?.cspFrameAncestors !== undefined
      ? overrides.cspFrameAncestors.trim() || undefined
      : process.env.CSP_FRAME_ANCESTORS?.trim() || undefined;

  const rawDims = Number(
    overrides?.embeddingDimensions ?? process.env.EMBEDDING_DIMENSIONS ?? REQUIRED_PGVECTOR_DIMENSIONS,
  );
  const embeddingDimensions =
    Number.isInteger(rawDims) && rawDims > 0 ? rawDims : getConfiguredEmbeddingDimensions();

  const geminiDefaultModel =
    overrides?.geminiDefaultModel?.trim() ||
    process.env.GEMINI_DEFAULT_MODEL?.trim() ||
    DEFAULT_GEMINI_MODEL;
  const configuredAllowed =
    overrides?.geminiAllowedModels ??
    (process.env.GEMINI_ALLOWED_MODELS ?? '')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
  const geminiAllowedModels = Array.from(
    new Set(
      configuredAllowed.length > 0
        ? [geminiDefaultModel, ...configuredAllowed]
        : [geminiDefaultModel, ...DEFAULT_GEMINI_ALLOWED_MODELS],
    ),
  );
  const geminiEmbeddingModel =
    overrides?.geminiEmbeddingModel?.trim() ||
    process.env.GEMINI_EMBEDDING_MODEL?.trim() ||
    GEMINI_EMBEDDING_MODEL;

  const rawMaxConcurrent = Number(
    overrides?.agentMaxConcurrentRuns ?? process.env.AGENT_MAX_CONCURRENT_RUNS ?? 4,
  );
  const agentMaxConcurrentRuns =
    Number.isInteger(rawMaxConcurrent) && rawMaxConcurrent >= 1 && rawMaxConcurrent <= 64
      ? rawMaxConcurrent
      : 4;

  const rawAgentTimeout = Number(
    overrides?.agentExecutionTimeoutMs ?? process.env.AGENT_EXECUTION_TIMEOUT_MS ?? 90_000,
  );
  const agentExecutionTimeoutMs =
    Number.isFinite(rawAgentTimeout) && rawAgentTimeout >= 100 && rawAgentTimeout <= 600_000
      ? Math.floor(rawAgentTimeout)
      : 90_000;

  const allowedOrigins =
    overrides?.allowedOrigins ??
    (process.env.ALLOWED_ORIGINS ?? '')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);

  const redisUrl =
    overrides?.redisUrl !== undefined
      ? overrides.redisUrl?.trim() || undefined
      : process.env.REDIS_URL?.trim() || undefined;
  const redisTlsCaPath =
    overrides?.redisTlsCaPath !== undefined
      ? overrides.redisTlsCaPath?.trim() || undefined
      : process.env.REDIS_TLS_CA_PATH?.trim() || undefined;
  const redisTimeoutMs = parsePositiveInt(
    overrides?.redisTimeoutMs ?? process.env.REDIS_TIMEOUT_MS,
    450,
    100,
    10_000,
  );
  const gatewaySharedSecret =
    overrides?.gatewaySharedSecret !== undefined
      ? overrides.gatewaySharedSecret?.trim() || undefined
      : process.env.GATEWAY_SHARED_SECRET?.trim() || undefined;
  const gatewaySecretHeader = (
    overrides?.gatewaySecretHeader?.trim() ||
    process.env.GATEWAY_SECRET_HEADER?.trim() ||
    'x-nexus-gateway-secret'
  ).toLowerCase();

  const rawRlBackend = (overrides?.rateLimitBackend ?? process.env.RATE_LIMIT_BACKEND)?.trim().toLowerCase();
  const rateLimitBackend: RateLimitBackendMode =
    rawRlBackend === 'redis'
      ? 'redis'
      : rawRlBackend === 'gateway'
        ? 'gateway'
        : rawRlBackend === 'memory'
          ? 'memory'
          : redisUrl
            ? 'redis'
            : 'memory';

  const rateLimitWindowMs = parsePositiveInt(
    overrides?.rateLimitWindowMs ?? process.env.RATE_LIMIT_WINDOW_MS,
    60_000,
    1000,
    3_600_000,
  );
  const rateLimitPreauthIpMax = parsePositiveInt(
    overrides?.rateLimitPreauthIpMax ?? process.env.RATE_LIMIT_PREAUTH_IP_MAX,
    60,
  );
  const rateLimitMax = parsePositiveInt(overrides?.rateLimitMax ?? process.env.RATE_LIMIT_MAX, 180);
  const rateLimitChatMax = parsePositiveInt(
    overrides?.rateLimitChatMax ?? process.env.RATE_LIMIT_CHAT_MAX,
    30,
  );
  const rateLimitEmbeddingsMax = parsePositiveInt(
    overrides?.rateLimitEmbeddingsMax ?? process.env.RATE_LIMIT_EMBEDDINGS_MAX,
    40,
  );
  const rateLimitUploadMax = parsePositiveInt(
    overrides?.rateLimitUploadMax ?? process.env.RATE_LIMIT_UPLOAD_MAX,
    15,
  );
  const rateLimitAgentMax = parsePositiveInt(
    overrides?.rateLimitAgentMax ?? process.env.RATE_LIMIT_AGENT_MAX,
    10,
  );
  const rateLimitTenantGeneralMax = parsePositiveInt(
    overrides?.rateLimitTenantGeneralMax ?? process.env.RATE_LIMIT_TENANT_GENERAL_MAX,
    Math.max(rateLimitMax * 5, 500),
  );
  const rateLimitTenantChatMax = parsePositiveInt(
    overrides?.rateLimitTenantChatMax ?? process.env.RATE_LIMIT_TENANT_CHAT_MAX,
    Math.max(rateLimitChatMax * 5, 100),
  );
  const rateLimitTenantEmbeddingsMax = parsePositiveInt(
    overrides?.rateLimitTenantEmbeddingsMax ?? process.env.RATE_LIMIT_TENANT_EMBEDDINGS_MAX,
    Math.max(rateLimitEmbeddingsMax * 5, 150),
  );
  const rateLimitTenantUploadMax = parsePositiveInt(
    overrides?.rateLimitTenantUploadMax ?? process.env.RATE_LIMIT_TENANT_UPLOAD_MAX,
    Math.max(rateLimitUploadMax * 5, 50),
  );
  const rateLimitTenantAgentMax = parsePositiveInt(
    overrides?.rateLimitTenantAgentMax ?? process.env.RATE_LIMIT_TENANT_AGENT_MAX,
    Math.max(rateLimitAgentMax * 5, 30),
  );
  // Fail closed on Redis errors in LIVE or production environments; allow memory fallback only in DEMO mode.
  const rateLimitFailClosedOnRedisError =
    overrides?.rateLimitFailClosedOnRedisError ?? (mode === 'LIVE' || nodeEnv === 'production');
  const rateLimitAllowMemoryFallbackInDemo =
    mode === 'DEMO' &&
    nodeEnv !== 'production' &&
    (overrides?.rateLimitAllowMemoryFallbackInDemo ?? process.env.RATE_LIMIT_ALLOW_MEMORY_FALLBACK_IN_DEMO !== 'false');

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
    appUrl,
    trustProxy,
    cspFrameAncestors,
    databaseUrl,
    embeddingDimensions,
    geminiDefaultModel,
    geminiAllowedModels,
    geminiEmbeddingModel,
    agentMaxConcurrentRuns,
    agentExecutionTimeoutMs,
    allowedOrigins,
    allowDemoIdentity,
    allowLexicalFallbackInLive,
    failClosedOnLiveStartup,
    geminiConfigured,
    redisUrl,
    redisTlsCaPath,
    redisTimeoutMs,
    gatewaySharedSecret,
    gatewaySecretHeader,
    rateLimitBackend,
    rateLimitWindowMs,
    rateLimitPreauthIpMax,
    rateLimitMax,
    rateLimitChatMax,
    rateLimitEmbeddingsMax,
    rateLimitUploadMax,
    rateLimitAgentMax,
    rateLimitTenantGeneralMax,
    rateLimitTenantChatMax,
    rateLimitTenantEmbeddingsMax,
    rateLimitTenantUploadMax,
    rateLimitTenantAgentMax,
    rateLimitFailClosedOnRedisError,
    rateLimitAllowMemoryFallbackInDemo,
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

export function validateConfiguredGeminiModels(
  config: Pick<RuntimeConfig, 'geminiDefaultModel' | 'geminiAllowedModels' | 'geminiEmbeddingModel'>,
): { valid: boolean; issues: string[] } {
  const issues: string[] = [];
  if (!isKnownSupportedGeminiGenerationModel(config.geminiDefaultModel)) {
    issues.push(
      `Invalid or deprecated GEMINI_DEFAULT_MODEL "${config.geminiDefaultModel}". Use an active Gemini generation model ID and confirm live availability with "npm run smoke:gemini".`,
    );
  }
  const invalidAllowed = config.geminiAllowedModels.filter(
    (m) => !isKnownSupportedGeminiGenerationModel(m),
  );
  if (invalidAllowed.length > 0) {
    issues.push(
      `Invalid or deprecated GEMINI_ALLOWED_MODELS entries (${invalidAllowed.join(', ')}). Confirm active model IDs via "npm run smoke:gemini".`,
    );
  }
  if (!isKnownSupportedGeminiEmbeddingModel(config.geminiEmbeddingModel)) {
    issues.push(
      `Invalid or deprecated GEMINI_EMBEDDING_MODEL "${config.geminiEmbeddingModel}". Expected an active embedding model such as "${GEMINI_EMBEDDING_MODEL}".`,
    );
  }
  return { valid: issues.length === 0, issues };
}

export function assertSupportedGeminiConfig(
  config: Pick<RuntimeConfig, 'geminiDefaultModel' | 'geminiAllowedModels' | 'geminiEmbeddingModel'>,
): void {
  const check = validateConfiguredGeminiModels(config);
  if (!check.valid) {
    const err = new Error(`Invalid Gemini model configuration: ${check.issues.join(' ')}`) as Error & {
      code?: string;
      status?: number;
    };
    err.code = 'UNSUPPORTED_MODEL';
    err.status = 400;
    throw err;
  }
}

export function assertLiveSsoSessionSecret(
  config: Pick<RuntimeConfig, 'mode' | 'oidcClientId' | 'oidcSessionSecret'> &
    Partial<Pick<RuntimeConfig, 'nodeEnv' | 'appUrl'>>,
): void {
  if (config.mode === 'LIVE' && Boolean(config.oidcClientId) && !isOidcSessionSecretValid(config.oidcSessionSecret)) {
    throw new Error(
      `Refusing to start in LIVE mode with SSO enabled: OIDC_SESSION_SECRET must be configured with at least ${MIN_OIDC_SESSION_SECRET_LENGTH} characters.`,
    );
  }
  if (
    config.mode === 'LIVE' &&
    config.nodeEnv === 'production' &&
    Boolean(config.oidcClientId) &&
    !isTrustedAppUrlValid(config.appUrl, config.nodeEnv)
  ) {
    throw new Error(
      'Refusing to start in LIVE production mode with SSO enabled: fixed trusted HTTPS APP_URL is required for OIDC redirect URI verification.',
    );
  }
}

export const assertLiveSsoStartup = assertLiveSsoSessionSecret;

export interface LiveRequirementCheck {
  ready: boolean;
  missing: string[];
}

export function checkLiveModeRequirements(params: {
  authProviderConfigured: boolean;
  ssoConfigured?: boolean;
  oidcSessionSecretConfigured?: boolean;
  trustedAppUrlValid?: boolean;
  databaseConnected: boolean;
  geminiConfigured: boolean;
  geminiModelIssues?: string[];
  rateLimiterIssues?: string[];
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
  if (params.ssoConfigured && params.trustedAppUrlValid === false) {
    missing.push('Fixed trusted HTTPS APP_URL must be configured when SSO is enabled in LIVE production mode.');
  }
  if (!params.databaseConnected) {
    missing.push(
      'PostgreSQL + pgvector readiness verification has not passed (connectivity, vector/pg_trgm extensions, migrations 004/005, required indexes, and embedding dimension).',
    );
  }
  if (!params.geminiConfigured) {
    missing.push('GEMINI_API_KEY is not configured on the server for LIVE generation and embeddings.');
  }
  if (params.geminiModelIssues && params.geminiModelIssues.length > 0) {
    missing.push(...params.geminiModelIssues);
  }
  if (params.rateLimiterIssues && params.rateLimiterIssues.length > 0) {
    missing.push(...params.rateLimiterIssues);
  }
  return { ready: missing.length === 0, missing };
}
