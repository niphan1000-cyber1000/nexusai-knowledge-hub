/**
 * Distributed Rate Limiter supporting Redis (atomic Lua counter via RESP2 over TCP/TLS),
 * trusted API gateway enforcement (via Redis backend or verified gateway shared secret —
 * NEVER trusting client-controlled X-RateLimit-Remaining / RateLimit-Remaining headers),
 * and local in-memory fallback restricted strictly to DEMO / non-production environments.
 *
 * Separates pre-auth IP quotas (`preauth_ip`) from authenticated user & tenant quotas
 * (`general`, `chat`, `embeddings`, `upload`, `agent`).
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import tls from 'node:tls';
import type { IntegrationCheck } from '../../shared/types';
import { SlidingWindowRateLimiter } from '../core/security';
import type { RateLimitBackendMode } from './config';

export type RateLimitBucket = 'preauth_ip' | 'general' | 'chat' | 'embeddings' | 'upload' | 'agent';
export type RateLimitScope = 'ip' | 'user' | 'tenant';

export const EXPENSIVE_RATE_LIMIT_BUCKETS: ReadonlySet<RateLimitBucket> = new Set([
  'chat',
  'embeddings',
  'upload',
  'agent',
]);

export interface RateLimitConsumeResult {
  allowed: boolean;
  bucket: RateLimitBucket;
  scope: RateLimitScope;
  limit: number;
  remaining: number;
  retryAfterMs: number;
  backend: RateLimitBackendMode;
  unavailable?: boolean;
  status?: number;
  code?: 'RATE_LIMIT_EXCEEDED' | 'RATE_LIMITER_UNAVAILABLE' | 'GATEWAY_AUTH_REQUIRED';
  errorMessage?: string;
}

export interface RateLimiterQuotaConfig {
  preauth_ip: number;
  general: number;
  chat: number;
  embeddings: number;
  upload: number;
  agent: number;
}

export interface RateLimiterTenantQuotaConfig {
  general: number;
  chat: number;
  embeddings: number;
  upload: number;
  agent: number;
}

export interface RateLimitCheckSpec {
  bucket: RateLimitBucket;
  scope: RateLimitScope;
  subjectKey: string;
  limit?: number;
}

const LUA_FIXED_WINDOW_INCR = `
local current = redis.call('INCR', KEYS[1])
if current == 1 then
  redis.call('PEXPIRE', KEYS[1], tonumber(ARGV[1]))
end
local ttl = redis.call('PTTL', KEYS[1])
if ttl < 0 then
  redis.call('PEXPIRE', KEYS[1], tonumber(ARGV[1]))
  ttl = tonumber(ARGV[1])
end
return {current, ttl}
`.trim();

function encodeRespCommand(args: Array<string | number>): Buffer {
  const parts: string[] = [`*${args.length}\r\n`];
  for (const arg of args) {
    const str = String(arg);
    parts.push(`$${Buffer.byteLength(str, 'utf8')}\r\n${str}\r\n`);
  }
  return Buffer.from(parts.join(''), 'utf8');
}

function parseRespReply(buf: Buffer, offset = 0): { value: unknown; nextOffset: number } | null {
  if (offset >= buf.length) return null;
  const prefix = String.fromCharCode(buf[offset]);
  const lineEnd = buf.indexOf('\r\n', offset + 1);
  if (lineEnd === -1) return null;
  const header = buf.toString('utf8', offset + 1, lineEnd);

  if (prefix === '+') {
    return { value: header, nextOffset: lineEnd + 2 };
  }
  if (prefix === '-') {
    return { value: new Error(header), nextOffset: lineEnd + 2 };
  }
  if (prefix === ':') {
    return { value: Number(header), nextOffset: lineEnd + 2 };
  }
  if (prefix === '$') {
    const len = Number(header);
    if (len === -1) return { value: null, nextOffset: lineEnd + 2 };
    const start = lineEnd + 2;
    const end = start + len;
    if (buf.length < end + 2) return null;
    return { value: buf.toString('utf8', start, end), nextOffset: end + 2 };
  }
  if (prefix === '*') {
    const count = Number(header);
    if (count === -1) return { value: null, nextOffset: lineEnd + 2 };
    let cursor = lineEnd + 2;
    const items: unknown[] = [];
    for (let i = 0; i < count; i += 1) {
      const child = parseRespReply(buf, cursor);
      if (!child) return null;
      items.push(child.value);
      cursor = child.nextOffset;
    }
    return { value: items, nextOffset: cursor };
  }
  throw new Error(`Unsupported RESP prefix "${prefix}".`);
}

export interface ParsedRedisUrl {
  host: string;
  port: number;
  useTls: boolean;
  username?: string;
  password?: string;
  db?: number;
}

export function parseRedisConnectionUrl(rawUrl: string): ParsedRedisUrl {
  const parsed = new URL(rawUrl);
  if (parsed.protocol !== 'redis:' && parsed.protocol !== 'rediss:') {
    throw new Error(`Unsupported REDIS_URL protocol "${parsed.protocol}". Expected redis:// or rediss://.`);
  }
  const dbPath = parsed.pathname.replace(/^\//, '').trim();
  const db = dbPath && /^\d+$/.test(dbPath) ? Number(dbPath) : undefined;
  return {
    host: parsed.hostname || '127.0.0.1',
    port: parsed.port ? Number(parsed.port) : 6379,
    useTls: parsed.protocol === 'rediss:',
    username: parsed.username ? decodeURIComponent(parsed.username) : undefined,
    password: parsed.password ? decodeURIComponent(parsed.password) : undefined,
    db,
  };
}

function scrubRedisSecret(message: string, password?: string): string {
  let out = message.replace(/rediss?:\/\/[^\s@]+@/gi, 'redis://[redacted]@');
  if (password && password.length >= 3) {
    out = out.split(password).join('[redacted]');
  }
  return out;
}

export function verifyGatewaySharedSecret(
  providedHeader: string | string[] | undefined,
  expectedSecret: string | undefined,
): boolean {
  if (!expectedSecret || !expectedSecret.trim()) return false;
  const raw = Array.isArray(providedHeader) ? providedHeader[0] : providedHeader;
  if (typeof raw !== 'string' || !raw.trim()) return false;
  const providedDigest = crypto.createHash('sha256').update(raw.trim(), 'utf8').digest();
  const expectedDigest = crypto.createHash('sha256').update(expectedSecret.trim(), 'utf8').digest();
  return crypto.timingSafeEqual(providedDigest, expectedDigest);
}

export function sanitizeRateLimitKeyPart(raw: string, fallback = 'default'): string {
  const cleaned = raw.trim().toLowerCase().replace(/[^a-z0-9._:@-]/g, '_').slice(0, 96);
  return cleaned || fallback;
}

export class RedisRateLimitClient {
  private readonly target: ParsedRedisUrl;
  private readonly timeoutMs: number;
  private readonly tlsCa?: string | Buffer;

  constructor(
    redisUrl: string,
    opts?: number | { timeoutMs?: number; tlsCa?: string | Buffer; tlsCaPath?: string },
  ) {
    this.target = parseRedisConnectionUrl(redisUrl);
    if (typeof opts === 'number') {
      this.timeoutMs = Math.max(100, opts);
    } else {
      this.timeoutMs = Math.max(100, opts?.timeoutMs ?? 450);
      if (opts?.tlsCa) {
        this.tlsCa = opts.tlsCa;
      } else if (opts?.tlsCaPath?.trim()) {
        this.tlsCa = fs.readFileSync(opts.tlsCaPath.trim());
      }
    }
  }

  private async runCommands(commands: Array<Array<string | number>>): Promise<unknown[]> {
    return new Promise<unknown[]>((resolve, reject) => {
      const socket: net.Socket | tls.TLSSocket = this.target.useTls
        ? tls.connect({
            host: this.target.host,
            port: this.target.port,
            servername: net.isIP(this.target.host) ? undefined : this.target.host,
            rejectUnauthorized: true,
            ...(this.tlsCa ? { ca: this.tlsCa } : {}),
          })
        : net.createConnection({
            host: this.target.host,
            port: this.target.port,
          });

      let settled = false;
      let buffer = Buffer.alloc(0);
      const results: unknown[] = [];
      const timer = setTimeout(() => {
        finish(new Error(`Redis request timed out after ${this.timeoutMs}ms.`));
      }, this.timeoutMs);
      timer.unref?.();

      const finish = (err?: Error, values?: unknown[]) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        socket.removeAllListeners();
        socket.destroy();
        if (err) {
          reject(new Error(scrubRedisSecret(err.message, this.target.password)));
        } else {
          resolve(values ?? []);
        }
      };

      const fullPipeline: Array<Array<string | number>> = [];
      if (this.target.password) {
        if (this.target.username) {
          fullPipeline.push(['AUTH', this.target.username, this.target.password]);
        } else {
          fullPipeline.push(['AUTH', this.target.password]);
        }
      }
      if (typeof this.target.db === 'number' && this.target.db > 0) {
        fullPipeline.push(['SELECT', this.target.db]);
      }
      const authOffset = fullPipeline.length;
      fullPipeline.push(...commands);

      socket.on('error', (err) => finish(err));
      socket.on('timeout', () => finish(new Error('Redis socket timed out.')));
      socket.setTimeout(this.timeoutMs);

      const connectEvent = this.target.useTls ? 'secureConnect' : 'connect';
      socket.on(connectEvent, () => {
        const payload = Buffer.concat(fullPipeline.map((cmd) => encodeRespCommand(cmd)));
        socket.write(payload);
      });

      socket.on('data', (chunk: Buffer) => {
        buffer = Buffer.concat([buffer, chunk]);
        try {
          let offset = 0;
          while (results.length < fullPipeline.length) {
            const parsed = parseRespReply(buffer, offset);
            if (!parsed) break;
            if (parsed.value instanceof Error) {
              finish(parsed.value);
              return;
            }
            results.push(parsed.value);
            offset = parsed.nextOffset;
          }
          if (offset > 0) {
            buffer = buffer.subarray(offset);
          }
          if (results.length >= fullPipeline.length) {
            finish(undefined, results.slice(authOffset));
          }
        } catch (err) {
          finish(err instanceof Error ? err : new Error('Failed to parse Redis reply.'));
        }
      });

      socket.on('close', () => {
        if (!settled) {
          finish(new Error('Redis connection closed before reply completed.'));
        }
      });
    });
  }

  async ping(): Promise<boolean> {
    const [reply] = await this.runCommands([['PING']]);
    return reply === 'PONG' || reply === 'pong';
  }

  async incrementWindow(key: string, windowMs: number): Promise<{ count: number; ttlMs: number }> {
    const [evalReply] = await this.runCommands([['EVAL', LUA_FIXED_WINDOW_INCR, 1, key, windowMs]]);
    if (!Array.isArray(evalReply) || evalReply.length < 2) {
      throw new Error('Unexpected Redis rate limit EVAL reply.');
    }
    const count = Number(evalReply[0]);
    const ttlMs = Number(evalReply[1]);
    if (!Number.isFinite(count) || !Number.isFinite(ttlMs)) {
      throw new Error('Non-numeric Redis rate limit counter returned.');
    }
    return { count, ttlMs: Math.max(100, ttlMs) };
  }
}

export class DistributedRateLimiter {
  private readonly backend: RateLimitBackendMode;
  private readonly windowMs: number;
  private readonly quotas: RateLimiterQuotaConfig;
  private readonly tenantQuotas: RateLimiterTenantQuotaConfig;
  private readonly redisClient?: RedisRateLimitClient;
  private readonly gatewaySharedSecret?: string;
  private readonly failClosedOnRedisError: boolean;
  private readonly allowMemoryFallbackInDemo: boolean;
  private readonly isProductionOrLive: boolean;
  private readonly memoryLimiters = new Map<string, SlidingWindowRateLimiter>();
  private lastRedisError: string | null = null;
  private lastRedisSuccessAt: number | null = null;

  constructor(opts: {
    backend: RateLimitBackendMode;
    redisUrl?: string;
    redisTlsCa?: string | Buffer;
    redisTlsCaPath?: string;
    redisTimeoutMs?: number;
    gatewaySharedSecret?: string;
    windowMs: number;
    quotas: RateLimiterQuotaConfig;
    tenantQuotas?: RateLimiterTenantQuotaConfig;
    failClosedOnRedisError?: boolean;
    allowMemoryFallbackInDemo?: boolean;
    isProductionOrLive?: boolean;
  }) {
    this.backend = opts.backend;
    this.windowMs = Math.max(1000, opts.windowMs);
    this.quotas = opts.quotas;
    this.tenantQuotas = opts.tenantQuotas ?? {
      general: Math.max(opts.quotas.general * 5, 500),
      chat: Math.max(opts.quotas.chat * 5, 100),
      embeddings: Math.max(opts.quotas.embeddings * 5, 150),
      upload: Math.max(opts.quotas.upload * 5, 50),
      agent: Math.max(opts.quotas.agent * 5, 30),
    };
    this.gatewaySharedSecret = opts.gatewaySharedSecret?.trim() || undefined;
    this.isProductionOrLive = Boolean(opts.isProductionOrLive ?? opts.failClosedOnRedisError);
    this.failClosedOnRedisError = Boolean(opts.failClosedOnRedisError ?? true);
    this.allowMemoryFallbackInDemo = Boolean(opts.allowMemoryFallbackInDemo && !this.isProductionOrLive);

    if ((opts.backend === 'redis' || opts.backend === 'gateway') && opts.redisUrl) {
      this.redisClient = new RedisRateLimitClient(opts.redisUrl, {
        timeoutMs: opts.redisTimeoutMs ?? 450,
        tlsCa: opts.redisTlsCa,
        tlsCaPath: opts.redisTlsCaPath,
      });
    }
  }

  getBackend(): RateLimitBackendMode {
    return this.backend;
  }

  getLimitForBucket(bucket: RateLimitBucket, scope: RateLimitScope = bucket === 'preauth_ip' ? 'ip' : 'user'): number {
    if (scope === 'tenant' && bucket !== 'preauth_ip') {
      return Math.max(1, this.tenantQuotas[bucket]);
    }
    return Math.max(1, this.quotas[bucket]);
  }

  private getMemoryLimiter(bucket: RateLimitBucket, scope: RateLimitScope, limit: number): SlidingWindowRateLimiter {
    const cacheKey = `${scope}:${bucket}:${limit}`;
    let existing = this.memoryLimiters.get(cacheKey);
    if (!existing) {
      existing = new SlidingWindowRateLimiter(Math.max(1, limit), this.windowMs);
      this.memoryLimiters.set(cacheKey, existing);
    }
    return existing;
  }

  private buildUnavailableResult(
    bucket: RateLimitBucket,
    scope: RateLimitScope,
    limit: number,
    backend: RateLimitBackendMode,
    code: 'RATE_LIMITER_UNAVAILABLE' | 'GATEWAY_AUTH_REQUIRED',
    errorMessage: string,
  ): RateLimitConsumeResult {
    return {
      allowed: false,
      unavailable: true,
      status: 503,
      code,
      errorMessage,
      bucket,
      scope,
      limit,
      remaining: 0,
      retryAfterMs: 5000,
      backend,
    };
  }

  /**
   * Consumes one unit from a bucket/scope.
   * Client-controlled headers (such as X-RateLimit-Remaining or RateLimit-Remaining)
   * are NEVER accepted or inspected here.
   */
  async consume(
    bucket: RateLimitBucket,
    subjectKey: string,
    opts?: {
      scope?: RateLimitScope;
      limit?: number;
      gatewaySecretHeaderValue?: string | string[];
    },
  ): Promise<RateLimitConsumeResult> {
    const scope: RateLimitScope = opts?.scope ?? (bucket === 'preauth_ip' ? 'ip' : 'user');
    const limit = Math.max(1, opts?.limit ?? this.getLimitForBucket(bucket, scope));
    const safeSubject = sanitizeRateLimitKeyPart(subjectKey);

    // Gateway mode: either back with authoritative Redis enforcement OR verify a trusted
    // upstream gateway shared secret. Never honor client-supplied remaining headers.
    if (this.backend === 'gateway') {
      if (this.gatewaySharedSecret) {
        const verifiedGateway = verifyGatewaySharedSecret(
          opts?.gatewaySecretHeaderValue,
          this.gatewaySharedSecret,
        );
        if (!verifiedGateway) {
          return this.buildUnavailableResult(
            bucket,
            scope,
            limit,
            'gateway',
            'GATEWAY_AUTH_REQUIRED',
            'Request did not present a valid trusted API gateway proof.',
          );
        }
      } else if (!this.redisClient && this.isProductionOrLive) {
        return this.buildUnavailableResult(
          bucket,
          scope,
          limit,
          'gateway',
          'RATE_LIMITER_UNAVAILABLE',
          'Gateway rate limiting in LIVE/production requires REDIS_URL or GATEWAY_SHARED_SECRET.',
        );
      }

      if (this.redisClient) {
        return this.consumeViaRedis(bucket, scope, safeSubject, limit);
      }

      const local = this.getMemoryLimiter(bucket, scope, limit).allow(`${scope}:${bucket}:${safeSubject}`);
      return {
        allowed: local.allowed,
        bucket,
        scope,
        limit,
        remaining: local.remaining,
        retryAfterMs: local.retryAfterMs,
        backend: 'gateway',
        ...(local.allowed ? {} : { code: 'RATE_LIMIT_EXCEEDED' as const, status: 429 }),
      };
    }

    if (this.backend === 'redis') {
      if (!this.redisClient) {
        if (this.allowMemoryFallbackInDemo && !this.failClosedOnRedisError) {
          const fallback = this.getMemoryLimiter(bucket, scope, limit).allow(`${scope}:${bucket}:${safeSubject}`);
          return {
            allowed: fallback.allowed,
            bucket,
            scope,
            limit,
            remaining: fallback.remaining,
            retryAfterMs: fallback.retryAfterMs,
            backend: 'memory',
            ...(fallback.allowed ? {} : { code: 'RATE_LIMIT_EXCEEDED' as const, status: 429 }),
          };
        }
        return this.buildUnavailableResult(
          bucket,
          scope,
          limit,
          'redis',
          'RATE_LIMITER_UNAVAILABLE',
          'Distributed Redis rate limiter is not configured (missing REDIS_URL).',
        );
      }
      return this.consumeViaRedis(bucket, scope, safeSubject, limit);
    }

    const local = this.getMemoryLimiter(bucket, scope, limit).allow(`${scope}:${bucket}:${safeSubject}`);
    return {
      allowed: local.allowed,
      bucket,
      scope,
      limit,
      remaining: local.remaining,
      retryAfterMs: local.retryAfterMs,
      backend: 'memory',
      ...(local.allowed ? {} : { code: 'RATE_LIMIT_EXCEEDED' as const, status: 429 }),
    };
  }

  private async consumeViaRedis(
    bucket: RateLimitBucket,
    scope: RateLimitScope,
    safeSubject: string,
    limit: number,
  ): Promise<RateLimitConsumeResult> {
    const redisKey = `nexusai:rl:${bucket}:${scope}:${safeSubject}`;
    try {
      const { count, ttlMs } = await this.redisClient!.incrementWindow(redisKey, this.windowMs);
      this.lastRedisError = null;
      this.lastRedisSuccessAt = Date.now();
      const allowed = count <= limit;
      return {
        allowed,
        bucket,
        scope,
        limit,
        remaining: Math.max(0, limit - count),
        retryAfterMs: allowed ? 0 : ttlMs,
        backend: this.backend === 'gateway' ? 'gateway' : 'redis',
        ...(allowed ? {} : { code: 'RATE_LIMIT_EXCEEDED' as const, status: 429 }),
      };
    } catch (err) {
      this.lastRedisError = err instanceof Error ? err.message : 'Redis rate limit check failed.';
      // Production / LIVE fail-closed policy (strictly mandatory for expensive AI/upload endpoints
      // and enabled for all Redis-backed checks outside DEMO fallback).
      if (this.failClosedOnRedisError || EXPENSIVE_RATE_LIMIT_BUCKETS.has(bucket) && !this.allowMemoryFallbackInDemo) {
        return this.buildUnavailableResult(
          bucket,
          scope,
          limit,
          this.backend === 'gateway' ? 'gateway' : 'redis',
          'RATE_LIMITER_UNAVAILABLE',
          'Rate limiting service is temporarily unavailable; request rejected fail-closed.',
        );
      }
      if (this.allowMemoryFallbackInDemo) {
        const fallback = this.getMemoryLimiter(bucket, scope, limit).allow(`${scope}:${bucket}:${safeSubject}`);
        return {
          allowed: fallback.allowed,
          bucket,
          scope,
          limit,
          remaining: fallback.remaining,
          retryAfterMs: fallback.retryAfterMs,
          backend: 'memory',
          ...(fallback.allowed ? {} : { code: 'RATE_LIMIT_EXCEEDED' as const, status: 429 }),
        };
      }
      return this.buildUnavailableResult(
        bucket,
        scope,
        limit,
        this.backend === 'gateway' ? 'gateway' : 'redis',
        'RATE_LIMITER_UNAVAILABLE',
        'Rate limiting service is temporarily unavailable.',
      );
    }
  }

  async consumeMulti(
    checks: RateLimitCheckSpec[],
    gatewaySecretHeaderValue?: string | string[],
  ): Promise<RateLimitConsumeResult> {
    let lastAllowed: RateLimitConsumeResult | null = null;
    for (const spec of checks) {
      const result = await this.consume(spec.bucket, spec.subjectKey, {
        scope: spec.scope,
        limit: spec.limit,
        gatewaySecretHeaderValue,
      });
      if (!result.allowed) {
        return result;
      }
      lastAllowed = result;
    }
    if (lastAllowed) return lastAllowed;
    return {
      allowed: true,
      bucket: 'general',
      scope: 'user',
      limit: this.quotas.general,
      remaining: this.quotas.general,
      retryAfterMs: 0,
      backend: this.backend,
    };
  }

  async checkHealth(): Promise<{ check: IntegrationCheck; issues: string[] }> {
    const quotaSummary = `preauth_ip=${this.quotas.preauth_ip}/min, user(general=${this.quotas.general}, chat=${this.quotas.chat}, embeddings=${this.quotas.embeddings}, upload=${this.quotas.upload}, agent=${this.quotas.agent}), tenant(general=${this.tenantQuotas.general}, chat=${this.tenantQuotas.chat}, embeddings=${this.tenantQuotas.embeddings}, upload=${this.tenantQuotas.upload}, agent=${this.tenantQuotas.agent})`;

    if (this.backend === 'gateway') {
      if (this.redisClient) {
        try {
          const ok = await this.redisClient.ping();
          if (ok) {
            this.lastRedisError = null;
            this.lastRedisSuccessAt = Date.now();
            return {
              check: {
                status: 'connected',
                label: 'Trusted Gateway + Redis Quotas',
                detail: `Gateway edge quotas backed by Redis enforcement (${quotaSummary}). Client remaining headers ignored.`,
              },
              issues: [],
            };
          }
        } catch (err) {
          this.lastRedisError = err instanceof Error ? err.message : 'Redis PING failed.';
        }
        const detail = `Gateway Redis backing store unreachable (${this.lastRedisError || 'PING failed'}).`;
        return {
          check: {
            status: 'unavailable',
            label: 'Gateway Redis Store Unreachable',
            detail,
          },
          issues: [detail],
        };
      }

      if (!this.gatewaySharedSecret && this.isProductionOrLive) {
        const msg =
          'RATE_LIMIT_BACKEND=gateway in LIVE/production requires either REDIS_URL for backend enforcement or GATEWAY_SHARED_SECRET to verify upstream gateway trust.';
        return {
          check: {
            status: 'unavailable',
            label: 'Gateway Trust Proof Unconfigured',
            detail: msg,
          },
          issues: [msg],
        };
      }

      return {
        check: {
          status: 'connected',
          label: 'Trusted API Gateway Quotas',
          detail: `Edge enforcement verified via shared gateway secret; client remaining headers ignored (${quotaSummary}).`,
        },
        issues: [],
      };
    }

    if (this.backend === 'redis') {
      if (!this.redisClient) {
        const msg = 'RATE_LIMIT_BACKEND=redis requires REDIS_URL to be configured.';
        return {
          check: {
            status: 'unavailable',
            label: 'Redis Rate Limiter Unconfigured',
            detail: msg,
          },
          issues: [msg],
        };
      }
      try {
        const ok = await this.redisClient.ping();
        if (ok) {
          this.lastRedisError = null;
          this.lastRedisSuccessAt = Date.now();
          return {
            check: {
              status: 'connected',
              label: 'Redis Distributed Quotas',
              detail: `Redis atomic window quotas active (${quotaSummary}). Fail-closed on expensive routes=${this.failClosedOnRedisError}.`,
            },
            issues: [],
          };
        }
      } catch (err) {
        this.lastRedisError = err instanceof Error ? err.message : 'Redis PING failed.';
      }
      const modeNote = this.failClosedOnRedisError
        ? 'failing closed (503) on expensive routes.'
        : 'DEMO memory fallback active.';
      const detail = `Redis rate limiter unreachable (${this.lastRedisError || 'PING failed'}); ${modeNote}`;
      return {
        check: {
          status: 'unavailable',
          label: 'Redis Rate Limiter Unreachable',
          detail,
        },
        issues: [detail],
      };
    }

    return {
      check: {
        status: 'demo-local',
        label: 'In-Memory Per-Route Quotas',
        detail: `Single-process sliding-window quotas active (${quotaSummary}). Configure REDIS_URL or RATE_LIMIT_BACKEND=gateway for multi-replica production.`,
      },
      issues: [],
    };
  }
}
