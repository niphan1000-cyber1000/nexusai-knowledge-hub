/**
 * Server-side runtime configuration separating DEMO and LIVE execution modes.
 * Never exposes secrets to the browser. Prefers fail-closed defaults for LIVE mode.
 */
import type { AppMode } from '../../shared/types';
import { isGeminiConfigured } from './gemini';

export interface RuntimeConfig {
  mode: AppMode;
  nodeEnv: string;
  port: number;
  databaseUrl: string | undefined;
  allowedOrigins: string[];
  allowDemoIdentity: boolean;
  allowRuntimeModeSwitch: boolean;
  allowLexicalFallbackInLive: boolean;
  failClosedOnLiveStartup: boolean;
  geminiConfigured: boolean;
}

export function loadRuntimeConfig(overrides?: Partial<RuntimeConfig>): RuntimeConfig {
  const rawMode = (process.env.APP_MODE ?? 'DEMO').trim().toUpperCase();
  const mode: AppMode = overrides?.mode ?? (rawMode === 'LIVE' ? 'LIVE' : 'DEMO');
  const nodeEnv = overrides?.nodeEnv ?? process.env.NODE_ENV ?? 'development';
  const databaseUrl = overrides?.databaseUrl ?? (process.env.DATABASE_URL?.trim() || undefined);
  const allowedOrigins =
    overrides?.allowedOrigins ??
    (process.env.ALLOWED_ORIGINS ?? '')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);

  // DEMO identity header is strictly disabled in LIVE mode regardless of env var.
  const allowDemoIdentity =
    mode === 'DEMO' && (overrides?.allowDemoIdentity ?? process.env.ENABLE_DEMO_IDENTITY !== 'false');

  // Runtime switching via Settings PUT is disabled in LIVE mode unless explicitly allowed.
  const allowRuntimeModeSwitch =
    overrides?.allowRuntimeModeSwitch ?? process.env.ALLOW_RUNTIME_MODE_SWITCH === 'true';

  const allowLexicalFallbackInLive =
    overrides?.allowLexicalFallbackInLive ?? process.env.ALLOW_LEXICAL_FALLBACK_IN_LIVE === 'true';

  const failClosedOnLiveStartup =
    overrides?.failClosedOnLiveStartup ?? process.env.LIVE_FAIL_CLOSED_STARTUP !== 'false';

  const geminiConfigured = overrides?.geminiConfigured ?? isGeminiConfigured();

  return {
    mode,
    nodeEnv,
    port: overrides?.port ?? Number(process.env.PORT ?? 3000),
    databaseUrl,
    allowedOrigins,
    allowDemoIdentity,
    allowRuntimeModeSwitch,
    allowLexicalFallbackInLive,
    failClosedOnLiveStartup,
    geminiConfigured,
  };
}

export interface LiveRequirementCheck {
  ready: boolean;
  missing: string[];
}

export function checkLiveModeRequirements(params: {
  authProviderConfigured: boolean;
  databaseConnected: boolean;
  geminiConfigured: boolean;
}): LiveRequirementCheck {
  const missing: string[] = [];
  if (!params.authProviderConfigured) {
    missing.push('Verified authentication provider is not configured (LIVE mode forbids simulated X-Nexus-User-Id headers).');
  }
  if (!params.databaseConnected) {
    missing.push('PostgreSQL + pgvector repository is not connected (setting DATABASE_URL alone does not establish a verified connection).');
  }
  if (!params.geminiConfigured) {
    missing.push('GEMINI_API_KEY is not configured on the server for LIVE generation and embeddings.');
  }
  return { ready: missing.length === 0, missing };
}
