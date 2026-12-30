/**
 * NexusAI Knowledge Hub — Server Entry Point & Vite Dev Host.
 * All AI and database credentials stay strictly on the server via process.env.
 * Application mode (DEMO vs LIVE) is immutable for the lifetime of the process.
 */
import 'dotenv/config';
import fs from 'node:fs';
import path from 'node:path';
import express from 'express';
import { createServer as createViteServer } from 'vite';
import { createApp } from './server/app';
import {
  assertLiveSsoStartup,
  assertSupportedGeminiConfig,
  checkLiveModeRequirements,
  isOidcSessionSecretValid,
  isTrustedAppUrlValid,
  loadRuntimeConfig,
  validateConfiguredGeminiModels,
} from './server/services/config';
import { createOidcProviderFromEnv } from './server/services/oidcAuth';
import { createRepository } from './server/services/repository';

async function start() {
  const config = loadRuntimeConfig();
  assertLiveSsoStartup(config);
  if (config.mode === 'LIVE') {
    assertSupportedGeminiConfig(config);
  }

  const repository = createRepository(config.mode, config.databaseUrl, {
    expectedEmbeddingDimensions: config.embeddingDimensions,
  });

  // Wire configurable OIDC / Microsoft Entra ID provider with DB identity resolution and automatic upsert in LIVE mode.
  const { provider: liveAuthProvider } = createOidcProviderFromEnv(
    config.mode === 'LIVE' && repository.resolveUserByExternalIdentity
      ? async (issuer, subject) => repository.resolveUserByExternalIdentity!(issuer, subject)
      : undefined,
    config.mode === 'LIVE' && repository.upsertUser
      ? async (user, externalSubject, issuer) => repository.upsertUser!(user, externalSubject, issuer)
      : undefined,
  );

  // Run actual database connectivity/pgvector/schema health check before deciding LIVE readiness.
  if (config.mode === 'LIVE') {
    await repository.checkHealth();
    if (config.failClosedOnLiveStartup) {
      const geminiModelValidation = validateConfiguredGeminiModels(config);
      const check = checkLiveModeRequirements({
        authProviderConfigured: liveAuthProvider.isConfigured(),
        ssoConfigured: Boolean(config.oidcClientId),
        oidcSessionSecretConfigured: isOidcSessionSecretValid(config.oidcSessionSecret),
        trustedAppUrlValid:
          config.nodeEnv === 'production' ? isTrustedAppUrlValid(config.appUrl, config.nodeEnv) : true,
        databaseConnected: repository.isConnected(),
        geminiConfigured: config.geminiConfigured,
        geminiModelIssues: geminiModelValidation.issues,
      });
      if (!check.ready) {
        await repository.close().catch(() => undefined);
        throw new Error(
          `Refusing to start in LIVE mode with unsatisfied security/integration requirements:\n- ${check.missing.join('\n- ')}`,
        );
      }
    }
  }

  const { app, shutdownResources } = createApp({ config, repository, liveAuthProvider });

  const isProd = config.nodeEnv === 'production';
  if (!isProd) {
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path.resolve(process.cwd(), 'dist');
    app.use(express.static(distDir));
    app.get('*', (_req, res) => {
      const indexFile = path.join(distDir, 'index.html');
      if (fs.existsSync(indexFile)) {
        res.sendFile(indexFile);
      } else {
        res.status(404).send('Build output not found.');
      }
    });
  }

  const server = app.listen(config.port, '0.0.0.0', () => {
    console.log(
      `NexusAI Knowledge Hub server listening on http://localhost:${config.port} (${config.mode} mode [immutable], backend: ${repository.backendName})`,
    );
  });

  let shuttingDown = false;
  const shutdown = async (signalName: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`Received ${signalName}, starting graceful shutdown...`);
    const forceTimer = setTimeout(() => {
      console.error('Graceful shutdown timed out; closing idle sockets and exiting.');
      server.closeAllConnections?.();
      process.exit(1);
    }, 10_000);
    forceTimer.unref?.();

    await shutdownResources().catch(() => undefined);
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
      server.closeIdleConnections?.();
    });
    await repository.close().catch(() => undefined);
    clearTimeout(forceTimer);
    process.exit(0);
  };
  process.on('SIGTERM', () => {
    void shutdown('SIGTERM');
  });
  process.on('SIGINT', () => {
    void shutdown('SIGINT');
  });
}

start().catch((err) => {
  console.error('Failed to start server:', err instanceof Error ? err.message : err);
  process.exit(1);
});
