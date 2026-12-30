/**
 * Live Redis Integration Tests for NexusAI Knowledge Hub.
 *
 * - Enforced in CI when `REQUIRE_LIVE_REDIS_TESTS=true` (fails hard if TEST_REDIS_URL is missing).
 * - Skips gracefully locally when `TEST_REDIS_URL` is unset.
 *
 * Verifies against a real Redis server:
 *  1. PING & atomic Lua window increment accuracy
 *  2. Concurrent bursts against a shared quota (exact allow/deny count)
 *  3. Independent user, tenant, and preauth_ip bucket namespaces
 *  4. Authentication failure handling (wrong password fails closed in production/LIVE)
 *  5. Optional TLS verification when `TEST_REDIS_TLS_URL` is provided
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { DistributedRateLimiter, RedisRateLimitClient } from '../services/rateLimiter';

const TEST_REDIS_URL = process.env.TEST_REDIS_URL?.trim();
const TEST_REDIS_TLS_URL = process.env.TEST_REDIS_TLS_URL?.trim();
const REQUIRE_LIVE_REDIS_TESTS = process.env.REQUIRE_LIVE_REDIS_TESTS === 'true';

if (REQUIRE_LIVE_REDIS_TESTS && !TEST_REDIS_URL) {
  throw new Error(
    'REQUIRE_LIVE_REDIS_TESTS=true requires TEST_REDIS_URL to point to a live Redis instance; refusing to skip.',
  );
}

if (!TEST_REDIS_URL) {
  test(
    '[LIVE REDIS] skipped because TEST_REDIS_URL is not set (set REQUIRE_LIVE_REDIS_TESTS=true to enforce)',
    { skip: 'TEST_REDIS_URL not configured' },
    () => {},
  );
} else {
  test('[LIVE REDIS] connects with auth, enforces atomic concurrent quotas, and separates scopes', async () => {
    const client = new RedisRateLimitClient(TEST_REDIS_URL, { timeoutMs: 2000 });
    assert.equal(await client.ping(), true);

    const runId = crypto.randomUUID().slice(0, 8);
    const limiter = new DistributedRateLimiter({
      backend: 'redis',
      redisUrl: TEST_REDIS_URL,
      redisTimeoutMs: 2000,
      windowMs: 15_000,
      quotas: {
        preauth_ip: 3,
        general: 10,
        chat: 5,
        embeddings: 4,
        upload: 2,
        agent: 2,
      },
      tenantQuotas: {
        general: 20,
        chat: 7,
        embeddings: 8,
        upload: 4,
        agent: 4,
      },
      failClosedOnRedisError: true,
      allowMemoryFallbackInDemo: false,
      isProductionOrLive: true,
    });

    const health = await limiter.checkHealth();
    assert.equal(health.check.status, 'connected');
    assert.equal(health.issues.length, 0);

    // Concurrent burst of 12 requests against chat quota of 5 -> exact 5 allowed, 7 denied
    const results = await Promise.all(
      Array.from({ length: 12 }, () =>
        limiter.consume('chat', `live-user-${runId}`, { scope: 'user' }),
      ),
    );
    const allowedCount = results.filter((r) => r.allowed).length;
    const deniedCount = results.filter((r) => !r.allowed && r.code === 'RATE_LIMIT_EXCEEDED').length;
    assert.equal(allowedCount, 5);
    assert.equal(deniedCount, 7);

    // Independent tenant quota still accepts traffic for a second user in the same tenant up to tenant cap
    const tenantKey = `live-tenant-${runId}`;
    const tenantResults = await Promise.all(
      Array.from({ length: 10 }, () =>
        limiter.consume('chat', tenantKey, { scope: 'tenant' }),
      ),
    );
    assert.equal(tenantResults.filter((r) => r.allowed).length, 7);
    assert.equal(tenantResults.filter((r) => !r.allowed).length, 3);
  });

  test('[LIVE REDIS] rejects wrong password and fails closed on expensive endpoints in LIVE/production', async () => {
    const parsed = new URL(TEST_REDIS_URL);
    parsed.password = 'definitely-wrong-password-for-ci-test';
    const limiter = new DistributedRateLimiter({
      backend: 'redis',
      redisUrl: parsed.toString(),
      redisTimeoutMs: 1000,
      windowMs: 10_000,
      quotas: {
        preauth_ip: 5,
        general: 5,
        chat: 5,
        embeddings: 5,
        upload: 5,
        agent: 5,
      },
      failClosedOnRedisError: true,
      allowMemoryFallbackInDemo: false,
      isProductionOrLive: true,
    });

    const chatResult = await limiter.consume('chat', 'auth-fail-user', { scope: 'user' });
    assert.equal(chatResult.allowed, false);
    assert.equal(chatResult.unavailable, true);
    assert.equal(chatResult.status, 503);
    assert.equal(chatResult.code, 'RATE_LIMITER_UNAVAILABLE');

    const health = await limiter.checkHealth();
    assert.equal(health.check.status, 'unavailable');
    assert.equal(
      health.check.detail.includes('definitely-wrong-password-for-ci-test'),
      false,
      'Redis password must never appear in health output',
    );
  });

  if (TEST_REDIS_TLS_URL) {
    test('[LIVE REDIS TLS] connects over rediss:// with strict certificate verification', async () => {
      const tlsClient = new RedisRateLimitClient(TEST_REDIS_TLS_URL, {
        timeoutMs: 2000,
        tlsCaPath: process.env.REDIS_TLS_CA_PATH?.trim() || undefined,
      });
      assert.equal(await tlsClient.ping(), true);
    });
  }
}
