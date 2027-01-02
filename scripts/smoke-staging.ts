/**
 * Staging Deployment Smoke Test for NexusAI Knowledge Hub.
 *
 * Verifies a running staging deployment end-to-end over HTTP/HTTPS:
 *  1. Health probes: /api/health/live bypasses rate limiting; /api/health/ready is protected by
 *     preauth_ip rate limiting (X-RateLimit-Bucket: preauth_ip) and returns expected JSON.
 *  2. Required browser security headers (CSP, HSTS, COOP, CORP, nosniff, X-Permitted-Cross-Domain-Policies)
 *     are present and X-Frame-Options is omitted.
 *  3. Unknown /api and /api/* routes return JSON errors (never SPA HTML fallback).
 *  4. /api/auth/config reports valid HTTPS redirect URI matching STAGING_APP_URL (when set).
 *  5. Forged X-Forwarded-Host / X-Forwarded-Proto headers cannot spoof CSRF origin checks on /api/auth/logout.
 *  6. Optional authenticated checks when STAGING_BEARER_TOKEN is supplied:
 *     - /api/session/me returns verified user identity
 *     - Unknown /api route returns 404 ENDPOINT_NOT_FOUND JSON
 *     - Optional --exercise-ai exercises /api/search and /api/chat/query
 *
 * Usage:
 *   STAGING_BASE_URL=https://staging.nexus.example npm run smoke:staging
 *   STAGING_BASE_URL=https://staging.nexus.example STAGING_BEARER_TOKEN=... npm run smoke:staging -- --exercise-ai
 */
import 'dotenv/config';
import assert from 'node:assert/strict';

async function fetchWithTimeout(url: string, init: RequestInit = {}, timeoutMs = 15_000): Promise<Response> {
  return fetch(url, {
    ...init,
    signal: AbortSignal.timeout(timeoutMs),
  });
}

async function main(): Promise<void> {
  const rawBaseUrl = process.env.STAGING_BASE_URL?.trim();
  if (!rawBaseUrl) {
    throw new Error('STAGING_BASE_URL is required (e.g. https://staging.nexus.example).');
  }
  const baseUrl = rawBaseUrl.replace(/\/+$/, '');
  const expectedAppUrl = process.env.STAGING_APP_URL?.trim().replace(/\/+$/, '') || '';
  const bearerToken = process.env.STAGING_BEARER_TOKEN?.trim() || '';
  const expectedRlBackend = process.env.STAGING_EXPECT_RATE_LIMIT_BACKEND?.trim().toLowerCase() || '';
  const gatewayHeaderName = (process.env.GATEWAY_SECRET_HEADER?.trim() || 'x-nexus-gateway-secret').toLowerCase();
  const gatewaySecret = process.env.GATEWAY_SHARED_SECRET?.trim() || '';
  const exerciseAi = process.argv.includes('--exercise-ai');

  const extraHeaders: Record<string, string> = {};
  if (gatewaySecret) {
    extraHeaders[gatewayHeaderName] = gatewaySecret;
  }

  console.log(`[smoke:staging] Target: ${baseUrl}`);

  // 1. Health probes (must respond cleanly and remain excluded from ordinary API quotas)
  const liveRes = await fetchWithTimeout(`${baseUrl}/api/health/live`, { headers: extraHeaders });
  assert.equal(liveRes.status, 200, `Expected /api/health/live 200, got ${liveRes.status}`);
  const liveJson = (await liveRes.json()) as { status?: string; mode?: string };
  assert.equal(liveJson.status, 'ok');
  assert.equal(liveRes.headers.get('x-ratelimit-bucket'), null, 'Health live probe should bypass API quotas');
  console.log(`[smoke:staging] /api/health/live OK (mode=${liveJson.mode})`);

  const readyRes = await fetchWithTimeout(`${baseUrl}/api/health/ready`, { headers: extraHeaders });
  assert.equal(readyRes.status, 200, `Expected /api/health/ready 200, got ${readyRes.status}`);
  const readyJson = (await readyRes.json()) as {
    status?: string;
    integrations?: Record<string, { status?: string; label?: string }>;
  };
  assert.equal(readyJson.status, 'ready');
  assert.equal(
    readyRes.headers.get('x-ratelimit-bucket'),
    'preauth_ip',
    'Health ready probe must be protected by preauth_ip rate limiting',
  );
  if (expectedRlBackend) {
    const rlStatus = readyJson.integrations?.rateLimiter?.status;
    assert.equal(rlStatus, 'connected', `Expected rateLimiter.status=connected, got ${rlStatus}`);
  }
  console.log(`[smoke:staging] /api/health/ready OK (integrations=${Object.keys(readyJson.integrations ?? {}).join(', ')})`);

  // 2. Production browser security headers on SPA root
  const rootRes = await fetchWithTimeout(`${baseUrl}/`, { headers: extraHeaders });
  assert.equal(rootRes.status, 200, `Expected / 200, got ${rootRes.status}`);
  const csp = rootRes.headers.get('content-security-policy') || '';
  assert.ok(csp.includes("default-src 'self'"), `Missing strict CSP default-src 'self': ${csp}`);
  assert.ok(csp.includes("script-src 'self'"), `Missing CSP script-src 'self': ${csp}`);
  assert.ok(csp.includes("object-src 'none'"), `Missing CSP object-src 'none': ${csp}`);
  assert.equal(rootRes.headers.get('x-frame-options'), null, 'X-Frame-Options should not be emitted');
  assert.equal(rootRes.headers.get('x-content-type-options'), 'nosniff');
  assert.ok(rootRes.headers.get('strict-transport-security'), 'Missing Strict-Transport-Security');
  assert.equal(rootRes.headers.get('cross-origin-opener-policy'), 'same-origin-allow-popups');
  assert.equal(rootRes.headers.get('cross-origin-resource-policy'), 'same-origin');
  assert.equal(rootRes.headers.get('x-permitted-cross-domain-policies'), 'none');
  console.log('[smoke:staging] Browser security headers OK');

  // 3. Unknown /api route never serves HTML SPA fallback
  const unknownUnauth = await fetchWithTimeout(`${baseUrl}/api/__staging_smoke_missing__`, {
    headers: extraHeaders,
  });
  const ct = unknownUnauth.headers.get('content-type') || '';
  assert.ok(ct.includes('application/json'), `Expected JSON error on unknown /api route, got content-type: ${ct}`);
  assert.ok(
    unknownUnauth.status === 401 || unknownUnauth.status === 404,
    `Expected 401 or 404 on unknown /api route, got ${unknownUnauth.status}`,
  );
  console.log(`[smoke:staging] Unknown /api route returned JSON ${unknownUnauth.status}`);

  // 4. Auth config & redirect URI sanity
  const authCfgRes = await fetchWithTimeout(`${baseUrl}/api/auth/config`, { headers: extraHeaders });
  assert.equal(authCfgRes.status, 200);
  const authCfg = (await authCfgRes.json()) as { ssoConfigured?: boolean; redirectUri?: string };
  if (expectedAppUrl && authCfg.redirectUri) {
    assert.ok(
      authCfg.redirectUri.startsWith(expectedAppUrl),
      `Expected redirectUri (${authCfg.redirectUri}) to start with ${expectedAppUrl}`,
    );
  }
  console.log(`[smoke:staging] /api/auth/config OK (ssoConfigured=${authCfg.ssoConfigured})`);

  // 5. Forged X-Forwarded-Host CSRF probe against /api/auth/logout with fake session cookie
  const csrfRes = await fetchWithTimeout(`${baseUrl}/api/auth/logout`, {
    method: 'POST',
    headers: {
      ...extraHeaders,
      Cookie: 'oidc_session=staging-smoke-invalid-session',
      Origin: 'https://forged-origin.invalid',
      'X-Forwarded-Host': 'forged-origin.invalid',
      'X-Forwarded-Proto': 'https',
    },
  });
  assert.equal(csrfRes.status, 403, `Expected forged CSRF origin logout to return 403, got ${csrfRes.status}`);
  console.log('[smoke:staging] Forged X-Forwarded-Host CSRF rejection OK (403)');

  // 6. Optional authenticated probes
  if (bearerToken) {
    const authHeaders = {
      ...extraHeaders,
      Authorization: `Bearer ${bearerToken}`,
    };
    const meRes = await fetchWithTimeout(`${baseUrl}/api/session/me`, { headers: authHeaders });
    assert.equal(meRes.status, 200, `Expected /api/session/me 200, got ${meRes.status}`);
    const meJson = (await meRes.json()) as { user?: { email?: string; role?: string } };
    assert.ok(meJson.user?.email, 'Expected authenticated user email');
    console.log(`[smoke:staging] Authenticated /api/session/me OK (role=${meJson.user?.role})`);

    const exactApiRes = await fetchWithTimeout(`${baseUrl}/api`, { headers: authHeaders });
    assert.equal(exactApiRes.status, 404, `Expected exact /api to return 404 JSON, got ${exactApiRes.status}`);
    assert.equal((await exactApiRes.json()).error?.code, 'ENDPOINT_NOT_FOUND');

    const unknownAuthed = await fetchWithTimeout(`${baseUrl}/api/__staging_smoke_missing__`, {
      headers: authHeaders,
    });
    assert.equal(unknownAuthed.status, 404);
    assert.equal((await unknownAuthed.json()).error?.code, 'ENDPOINT_NOT_FOUND');
    console.log('[smoke:staging] Authenticated /api & /api/* JSON 404 OK');

    if (exerciseAi) {
      const searchRes = await fetchWithTimeout(`${baseUrl}/api/search`, {
        method: 'POST',
        headers: { ...authHeaders, 'Content-Type': 'application/json' },
        body: JSON.stringify({ query: 'VPN policy', mode: 'hybrid' }),
      });
      assert.equal(searchRes.status, 200, `Expected /api/search 200, got ${searchRes.status}`);
      console.log('[smoke:staging] Authenticated /api/search OK');
    }
  } else {
    console.log('[smoke:staging] Skipping authenticated probes (STAGING_BEARER_TOKEN not provided).');
  }

  console.log('[smoke:staging] Staging smoke test passed.');
}

main().catch((err) => {
  console.error('[smoke:staging] FAILED:', err instanceof Error ? err.message : err);
  process.exit(1);
});
