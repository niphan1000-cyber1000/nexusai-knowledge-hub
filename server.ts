/**
 * NexusAI Knowledge Hub — Server Entry Point & Vite Dev Host.
 * All AI credentials stay strictly on the server via process.env.GEMINI_API_KEY.
 */
import 'dotenv/config';
import fs from 'node:fs';
import path from 'node:path';
import express from 'express';
import { createServer as createViteServer } from 'vite';
import { createApp } from './server/app';
import { checkLiveModeRequirements, loadRuntimeConfig } from './server/services/config';
import { UnconfiguredLiveAuthProvider } from './server/services/auth';
import { createRepository } from './server/services/repository';

async function start() {
  const config = loadRuntimeConfig();
  const repository = createRepository(config.mode, config.databaseUrl);
  const liveAuthProvider = new UnconfiguredLiveAuthProvider();

  if (config.mode === 'LIVE' && config.failClosedOnLiveStartup) {
    const check = checkLiveModeRequirements({
      authProviderConfigured: liveAuthProvider.isConfigured(),
      databaseConnected: repository.isConnected(),
      geminiConfigured: config.geminiConfigured,
    });
    if (!check.ready) {
      throw new Error(
        `Refusing to start in LIVE mode with unsatisfied security/integration requirements:\n- ${check.missing.join('\n- ')}`,
      );
    }
  }

  const { app } = createApp({ config, repository, liveAuthProvider });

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

  app.listen(config.port, '0.0.0.0', () => {
    console.log(
      `NexusAI Knowledge Hub server listening on http://localhost:${config.port} (${config.mode} mode, backend: ${repository.backendName})`,
    );
  });
}

start().catch((err) => {
  console.error('Failed to start server:', err instanceof Error ? err.message : err);
  process.exit(1);
});
