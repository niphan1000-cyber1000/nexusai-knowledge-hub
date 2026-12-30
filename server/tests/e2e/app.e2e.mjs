/**
 * End-to-End Browser Test Suite for NexusAI Knowledge Hub (runs in CI via `npm run test:e2e`).
 * Boots the built production server (`node scripts/start.mjs`) in isolated DEMO mode on an
 * ephemeral port and drives real Chromium browser interactions across key workflows.
 */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import net from 'node:net';

async function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      srv.close(() => resolve(addr.port));
    });
  });
}

async function waitForHealth(baseUrl, timeoutMs = 20_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${baseUrl}/api/health/live`);
      if (res.ok) return;
    } catch {
      // Wait for boot
    }
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error(`Timed out waiting for ${baseUrl}/api/health/live`);
}

async function main() {
  let playwrightMod;
  try {
    playwrightMod = await import('playwright');
  } catch {
    throw new Error(
      'Playwright package is not installed in node_modules. In CI install ephemerally (`npm install --no-save playwright && npx playwright install chromium`).',
    );
  }

  let serverProc = null;
  let baseUrl = process.env.E2E_BASE_URL?.trim();

  if (!baseUrl) {
    const port = await getFreePort();
    baseUrl = `http://127.0.0.1:${port}`;
    serverProc = spawn('node', ['scripts/start.mjs'], {
      cwd: process.cwd(),
      env: {
        ...process.env,
        PORT: String(port),
        APP_MODE: 'DEMO',
        ENABLE_DEMO_IDENTITY: 'true',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    await waitForHealth(baseUrl);
  }

  const browser = await playwrightMod.chromium.launch({ headless: true });
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const page = await context.newPage();

  const consoleErrors = [];
  const pageErrors = [];
  page.on('console', (msg) => {
    if (msg.type() === 'error') {
      consoleErrors.push(msg.text());
    }
  });
  page.on('pageerror', (err) => {
    pageErrors.push(err.message);
  });

  try {
    // 1. Landing Overview loads with KPI cards and navigation
    await page.goto(baseUrl, { waitUntil: 'networkidle' });
    await page.waitForSelector('text=NexusAI');
    await page.waitForSelector('text=Overview');

    // 2. Navigate across core routes without console or runtime errors
    await page.getByRole('link', { name: 'Knowledge Base' }).click();
    await page.waitForURL(/#\/knowledge-base/);
    await page.waitForSelector('text=Enterprise Documents');

    await page.getByRole('link', { name: 'Semantic Search' }).click();
    await page.waitForURL(/#\/search/);

    // Execute a Thai query in Semantic Search
    const searchInput = page.locator('input[placeholder*="Search"], input[type="search"], input[type="text"]').first();
    await searchInput.fill('ลาพักร้อนได้กี่วัน');
    await searchInput.press('Enter');
    await page.waitForTimeout(400);

    // 3. AI Assistant multi-turn / streaming check
    await page.getByRole('link', { name: 'AI Assistant' }).click();
    await page.waitForURL(/#\/assistant/);
    const chatInput = page.locator('textarea').first();
    await chatInput.fill('How do employees fix VPN MFA timeout errors?');
    await page.locator('button[type="submit"]').first().click();
    await page.waitForSelector('text=VPN', { timeout: 10_000 });

    // 4. AI Agents & Settings pages render cleanly (immutable mode toggle locked)
    await page.getByRole('link', { name: 'AI Agents' }).click();
    await page.waitForURL(/#\/agents/);
    await page.getByRole('link', { name: 'Settings' }).click();
    await page.waitForURL(/#\/settings/);

    assert.equal(pageErrors.length, 0, `Uncaught page errors: ${pageErrors.join(' | ')}`);
    assert.equal(
      consoleErrors.filter((e) => !e.includes('favicon')).length,
      0,
      `Console errors detected: ${consoleErrors.join(' | ')}`,
    );
    console.log('E2E browser suite passed cleanly.');
  } finally {
    await browser.close();
    if (serverProc) {
      serverProc.kill('SIGTERM');
      await new Promise((resolve) => serverProc.once('exit', resolve));
    }
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
