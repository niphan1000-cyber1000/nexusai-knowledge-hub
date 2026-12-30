/**
 * Distributed Rate Limiter supporting Redis (atomic Lua counter via RESP2 over TCP/TLS),
 * external API gateway delegation, and local in-memory fallback for single-node DEMO/dev.
 * Enforces separate per-workload quotas: general, chat, embeddings, upload, and agent.
 */
import net from 'node:net';
import tls from 'node:tls';
import type { IntegrationCheck } from '../../shared/types';
import { SlidingWindowRateLimiter } from '../core/security';
import type { RateLimitBackendMode } from './config';

export type RateLimitBucket = 'general' | 'chat' | 'embeddings' | 'upload' | 'agent';

export interface RateLimitConsumeResult {
  allowed: boolean;
  bucket: RateLimitBucket;
  limit: number;
  remaining: number;
  retryAfterMs: number;
  backend: RateLimitBackendMode;
}

export interface RateLimiterQuotaConfig {
  general: number;
  chat: number;
  embeddings: number;
  upload: number;
  agent: number;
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

interface ParsedRedisUrl {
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

export class RedisRateLimitClient {
  private readonly target: ParsedRedisUrl;
  private readonly timeoutMs: number;

  constructor(redisUrl: string, timeoutMs = 450) {
    this.target = parseRedisConnectionUrl(redisUrl);
    this.timeoutMs = Math.max(100, timeoutMs);
  }

  private async runCommands(commands: Array<Array<string | number>>): Promise<unknown[]> {
    return new Promise<unknown[]>((resolve, reject) => {
      const socket: net.Socket | tls.TLSSocket = this.target.useTls
        ? tls.connect({
            host: this.target.host,
            port: this.target.port,
            servername: net.isIP(this.target.host) ? undefined : this.target.host,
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
        if (err) reject(err);
        else resolve(values ?? []);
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

      socket.on('connect', () => {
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
  private readonly redisClient?: RedisRateLimitClient;
  private readonly memoryLimiters = new Map<RateLimitBucket, SlidingWindowRateLimiter>();
  private lastRedisError: string | null = null;
  private lastRedisSuccessAt: number | null = null;

  constructor(opts: {
    backend: RateLimitBackendMode;
    redisUrl?: string;
    windowMs: number;
    quotas: RateLimiterQuotaConfig;
  }) {
    this.backend = opts.backend;
    this.windowMs = Math.max(1000, opts.windowMs);
    this.quotas = opts.quotas;

    const buckets: RateLimitBucket[] = ['general', 'chat', 'embeddings', 'upload', 'agent'];
    for (const bucket of buckets) {
      this.memoryLimiters.set(
        bucket,
        new SlidingWindowRateLimiter(Math.max(1, this.quotas[bucket]), this.windowMs),
      );
    }

    if (opts.backend === 'redis' && opts.redisUrl) {
      this.redisClient = new RedisRateLimitClient(opts.redisUrl);
    }
  }

  getBackend(): RateLimitBackendMode {
    return this.backend;
  }

  getLimitForBucket(bucket: RateLimitBucket): number {
    return Math.max(1, this.quotas[bucket]);
  }

  async consume(
    bucket: RateLimitBucket,
    subjectKey: string,
    gatewayRemainingHeader?: string | string[],
  ): Promise<RateLimitConsumeResult> {
    const limit = this.getLimitForBucket(bucket);

    if (this.backend === 'gateway') {
      const rawRem = Array.isArray(gatewayRemainingHeader)
        ? gatewayRemainingHeader[0]
        : gatewayRemainingHeader;
      if (typeof rawRem === 'string' && /^\d+$/.test(rawRem.trim())) {
        const gatewayRemaining = Number(rawRem.trim());
        return {
          allowed: gatewayRemaining >= 0,
          bucket,
          limit,
          remaining: Math.max(0, gatewayRemaining),
          retryAfterMs: gatewayRemaining < 0 ? this.windowMs : 0,
          backend: 'gateway',
        };
      }
      // Gateway handles primary edge enforcement; keep local sliding window as safety backstop.
      const local = this.memoryLimiters.get(bucket)!.allow(`${bucket}:${subjectKey}`);
      return {
        allowed: local.allowed,
        bucket,
        limit,
        remaining: local.remaining,
        retryAfterMs: local.retryAfterMs,
        backend: 'gateway',
      };
    }

    if (this.backend === 'redis' && this.redisClient) {
      const redisKey = `nexusai:rl:${bucket}:${subjectKey}`;
      try {
        const { count, ttlMs } = await this.redisClient.incrementWindow(redisKey, this.windowMs);
        this.lastRedisError = null;
        this.lastRedisSuccessAt = Date.now();
        const allowed = count <= limit;
        return {
          allowed,
          bucket,
          limit,
          remaining: Math.max(0, limit - count),
          retryAfterMs: allowed ? 0 : ttlMs,
          backend: 'redis',
        };
      } catch (err) {
        this.lastRedisError = err instanceof Error ? err.message : 'Redis rate limit check failed.';
        // Graceful fallback to local sliding window if Redis glitches mid-flight so valid traffic is not blackholed,
        // while /api/health/ready surfaces degraded Redis connectivity.
        const fallback = this.memoryLimiters.get(bucket)!.allow(`${bucket}:${subjectKey}`);
        return {
          allowed: fallback.allowed,
          bucket,
          limit,
          remaining: fallback.remaining,
          retryAfterMs: fallback.retryAfterMs,
          backend: 'memory',
        };
      }
    }

    const local = this.memoryLimiters.get(bucket)!.allow(`${bucket}:${subjectKey}`);
    return {
      allowed: local.allowed,
      bucket,
      limit,
      remaining: local.remaining,
      retryAfterMs: local.retryAfterMs,
      backend: 'memory',
    };
  }

  async checkHealth(): Promise<{ check: IntegrationCheck; issues: string[] }> {
    const quotaSummary = `chat=${this.quotas.chat}/min, embeddings=${this.quotas.embeddings}/min, upload=${this.quotas.upload}/min, agent=${this.quotas.agent}/min, general=${this.quotas.general}/min`;
    if (this.backend === 'gateway') {
      return {
        check: {
          status: 'connected',
          label: 'External Gateway Quotas',
          detail: `Delegated to upstream API gateway with app-level safety limits (${quotaSummary}).`,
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
              detail: `Redis atomic window quotas active (${quotaSummary}).`,
            },
            issues: [],
          };
        }
      } catch (err) {
        this.lastRedisError = err instanceof Error ? err.message : 'Redis PING failed.';
      }
      const detail = `Redis rate limiter unreachable (${this.lastRedisError || 'PING failed'}); falling back locally.`;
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
