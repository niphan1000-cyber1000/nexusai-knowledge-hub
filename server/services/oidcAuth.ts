/**
 * Configurable OIDC / Microsoft Entra ID AuthProvider.
 * Performs real cryptographic JWT signature verification using Node crypto + JWKS,
 * validates issuer, audience, expiration, not-before, and algorithm allowlist,
 * and maps claims strictly through server-side trusted role rules.
 *
 * Fails closed: returns null on any verification failure and reports unconfigured
 * when issuer, audience, or JWKS URI is missing. Never trusts browser role names.
 */
import crypto from 'node:crypto';
import type { Request } from 'express';
import type { DataClassification, Department, IntegrationCheck, User, UserRole } from '../../shared/types';
import { DEPARTMENTS } from '../../shared/types';
import type { AuthProvider } from './auth';

export interface JwkKey {
  kid?: string;
  kty: string;
  alg?: string;
  use?: string;
  n?: string;
  e?: string;
  crv?: string;
  x?: string;
  y?: string;
}

export interface OidcRoleMappingRule {
  claimValue: string;
  role: UserRole;
  maxClassification: DataClassification;
  allowedDepartments?: Department[];
}

export interface OidcAuthProviderOptions {
  issuer?: string;
  audience?: string;
  clientId?: string;
  jwksUri?: string;
  roleClaim?: string;
  roleMappings?: OidcRoleMappingRule[];
  defaultDepartment?: Department;
  clockSkewSeconds?: number;
  /** Optional custom JWKS loader for isolated testing or custom caching */
  fetchJwks?: (uri: string) => Promise<{ keys: JwkKey[] }>;
  /** Minimum interval between forced JWKS refreshes triggered by unknown kid values (default 60s) */
  jwksRefreshCooldownMs?: number;
  /** Optional server-side identity resolver (e.g., PostgreSQL users table) */
  resolveUser?: (issuer: string, subject: string, claims: Record<string, unknown>) => Promise<User | null>;
  /** Optional server-side user upsert invoked after valid token verification so foreign keys always succeed */
  upsertUser?: (user: User, externalSubject: string, issuer: string) => Promise<User>;
}

const ALLOWED_ALGS: Record<string, string> = {
  RS256: 'RSA-SHA256',
  RS384: 'RSA-SHA384',
  RS512: 'RSA-SHA512',
  ES256: 'SHA256',
  ES384: 'SHA384',
  ES512: 'SHA512',
};

function base64UrlToBuffer(input: string): Buffer {
  const normalized = input.replace(/-/g, '+').replace(/_/g, '/');
  const pad = normalized.length % 4 === 0 ? '' : '='.repeat(4 - (normalized.length % 4));
  return Buffer.from(normalized + pad, 'base64');
}

function parseJsonSegment<T>(segment: string): T | null {
  try {
    return JSON.parse(base64UrlToBuffer(segment).toString('utf8')) as T;
  } catch {
    return null;
  }
}

export function isValidJwksUrl(raw: string): boolean {
  try {
    const u = new URL(raw);
    return u.protocol === 'https:';
  } catch {
    return false;
  }
}

export class OidcJwtAuthProvider implements AuthProvider {
  readonly name = 'oidc-jwt';

  private readonly issuer: string | undefined;
  private readonly audience: string | undefined;
  private readonly clientId: string | undefined;
  private readonly jwksUri: string | undefined;
  private readonly roleClaim: string;
  private readonly roleMappings: OidcRoleMappingRule[];
  private readonly defaultDepartment: Department;
  private readonly clockSkewSeconds: number;
  private readonly fetchJwks: (uri: string) => Promise<{ keys: JwkKey[] }>;
  private readonly resolveUser?: OidcAuthProviderOptions['resolveUser'];
  private readonly upsertUser?: OidcAuthProviderOptions['upsertUser'];

  private jwksCache: { keys: JwkKey[]; expiresAt: number } | null = null;
  private jwksInFlight: Promise<JwkKey[]> | null = null;
  private lastJwksForcedRefreshAt = 0;
  private readonly jwksRefreshCooldownMs: number;

  constructor(options: OidcAuthProviderOptions = {}) {
    this.issuer = options.issuer?.trim() || undefined;
    this.audience = options.audience?.trim() || undefined;
    this.clientId = options.clientId?.trim() || undefined;
    this.jwksUri = options.jwksUri?.trim() || undefined;
    this.roleClaim = options.roleClaim?.trim() || 'roles';
    this.roleMappings = options.roleMappings ?? [];
    this.defaultDepartment = options.defaultDepartment ?? 'Operations';
    this.clockSkewSeconds = options.clockSkewSeconds ?? 30;
    this.jwksRefreshCooldownMs = Math.max(0, options.jwksRefreshCooldownMs ?? 60_000);
    this.resolveUser = options.resolveUser;
    this.upsertUser = options.upsertUser;
    this.fetchJwks =
      options.fetchJwks ??
      (async (uri: string) => {
        if (!isValidJwksUrl(uri)) {
          throw new Error('OIDC JWKS URI must use HTTPS.');
        }
        const res = await fetch(uri, { signal: AbortSignal.timeout(5000) });
        if (!res.ok) {
          throw new Error(`JWKS fetch returned HTTP ${res.status}.`);
        }
        return (await res.json()) as { keys: JwkKey[] };
      });
  }

  isConfigured(): boolean {
    return Boolean(this.issuer && this.audience && this.jwksUri);
  }

  async checkHealth(): Promise<IntegrationCheck> {
    if (!this.isConfigured()) {
      return {
        status: 'unavailable',
        label: 'OIDC Not Configured',
        detail: 'Set OIDC_ISSUER, OIDC_AUDIENCE, and OIDC_JWKS_URI to enable verified LIVE authentication.',
      };
    }
    return {
      status: 'configured',
      label: 'OIDC JWKS Configured',
      detail: `Configured issuer ${this.issuer} with asymmetric JWT verification (no live IdP ping performed).`,
    };
  }

  private async refreshJwks(force: boolean): Promise<JwkKey[]> {
    if (!this.jwksUri) return [];
    if (this.jwksInFlight) {
      return this.jwksInFlight;
    }
    const now = Date.now();
    if (force && this.jwksCache && now - this.lastJwksForcedRefreshAt < this.jwksRefreshCooldownMs) {
      return this.jwksCache.keys;
    }
    if (force) {
      this.lastJwksForcedRefreshAt = now;
    }
    const uri = this.jwksUri;
    const promise = (async () => {
      try {
        const body = await this.fetchJwks(uri);
        const keys = Array.isArray(body.keys) ? body.keys : [];
        this.jwksCache = {
          keys,
          expiresAt: Date.now() + 10 * 60_000,
        };
        return keys;
      } finally {
        this.jwksInFlight = null;
      }
    })();
    this.jwksInFlight = promise;
    return promise;
  }

  private async getJwksKey(kid: string | undefined, alg: string): Promise<JwkKey | null> {
    if (!this.jwksUri) return null;
    const now = Date.now();
    let keys: JwkKey[];
    if (!this.jwksCache || this.jwksCache.expiresAt < now) {
      keys = await this.refreshJwks(false);
    } else {
      keys = this.jwksCache.keys;
    }
    let key = keys.find(
      (k) => (!kid || k.kid === kid) && (!k.use || k.use === 'sig') && (!k.alg || k.alg === alg),
    );
    if (!key && kid) {
      // Allow at most one forced cache refresh per cooldown window to support rotation without DoS.
      const refreshedKeys = await this.refreshJwks(true);
      key = refreshedKeys.find(
        (k) => k.kid === kid && (!k.use || k.use === 'sig') && (!k.alg || k.alg === alg),
      );
    }
    return key ?? null;
  }

  async verifyToken(
    token: string,
    opts?: {
      expectedNonce?: string;
      allowedAudiences?: string[];
      isIdToken?: boolean;
      expectedClientId?: string;
    },
  ): Promise<Record<string, unknown> | null> {
    if (!this.isConfigured() || !this.issuer || !this.audience) return null;
    const parts = token.split('.');
    if (parts.length !== 3) return null;

    const [headerB64, payloadB64, sigB64] = parts;
    const header = parseJsonSegment<{ alg?: string; kid?: string; typ?: string }>(headerB64);
    const payload = parseJsonSegment<Record<string, unknown>>(payloadB64);
    if (!header || !payload || !header.alg) return null;

    const nodeAlg = ALLOWED_ALGS[header.alg];
    if (!nodeAlg) return null; // Rejects alg=none, HS256, and any unexpected algorithm.

    const jwk = await this.getJwksKey(header.kid, header.alg);
    if (!jwk) return null;

    let publicKey: crypto.KeyObject;
    try {
      publicKey = crypto.createPublicKey({ key: jwk as crypto.JsonWebKey, format: 'jwk' });
    } catch {
      return null;
    }

    const signedData = Buffer.from(`${headerB64}.${payloadB64}`, 'utf8');
    const signature = base64UrlToBuffer(sigB64);
    const isEc = header.alg.startsWith('ES');

    const verified = isEc
      ? crypto.verify(nodeAlg, signedData, { key: publicKey, dsaEncoding: 'ieee-p1363' }, signature)
      : crypto.verify(nodeAlg, signedData, publicKey, signature);

    if (!verified) return null;

    const nowSec = Math.floor(Date.now() / 1000);
    if (typeof payload.iss !== 'string' || payload.iss !== this.issuer) return null;

    const aud = payload.aud;
    if (opts?.isIdToken) {
      const requiredClientId = (opts.expectedClientId ?? this.clientId)?.trim();
      if (!requiredClientId) return null;

      let audValues: string[];
      if (typeof aud === 'string' && aud.trim()) {
        audValues = [aud];
      } else if (Array.isArray(aud) && aud.length > 0 && aud.every((item) => typeof item === 'string' && item.trim())) {
        audValues = aud as string[];
      } else {
        return null;
      }

      // ID token aud MUST contain OIDC_CLIENT_ID (an API audience alone is insufficient).
      if (!audValues.includes(requiredClientId)) return null;

      // Reject any additional audience beyond OIDC_CLIENT_ID and configured OIDC_AUDIENCE.
      const allowedIdAudiences = new Set(
        opts.allowedAudiences?.length
          ? [...opts.allowedAudiences, requiredClientId]
          : [requiredClientId, this.audience],
      );
      if (audValues.some((value) => !allowedIdAudiences.has(value))) return null;

      // Per OIDC Core 3.1.3.7: multi-audience ID tokens MUST carry azp, and if azp is present it MUST equal client_id.
      const hasAzp = payload.azp !== undefined;
      if (audValues.length > 1 && !hasAzp) return null;
      if (hasAzp && (typeof payload.azp !== 'string' || payload.azp !== requiredClientId)) return null;

      // ID tokens MUST carry a finite numeric iat not in the future beyond configured clock skew.
      if (typeof payload.iat !== 'number' || !Number.isFinite(payload.iat)) return null;
      if (payload.iat > nowSec + this.clockSkewSeconds) return null;
    } else {
      const allowedAudiences = opts?.allowedAudiences?.length ? opts.allowedAudiences : [this.audience];
      const audOk =
        (typeof aud === 'string' && allowedAudiences.includes(aud)) ||
        (Array.isArray(aud) && aud.some((item) => typeof item === 'string' && allowedAudiences.includes(item)));
      if (!audOk) return null;
    }

    if (typeof payload.exp !== 'number' || payload.exp + this.clockSkewSeconds <= nowSec) return null;
    if (typeof payload.nbf === 'number' && payload.nbf - this.clockSkewSeconds > nowSec) return null;
    if (typeof payload.sub !== 'string' || !payload.sub.trim()) return null;
    if (opts?.expectedNonce && payload.nonce !== opts.expectedNonce) return null;

    return payload;
  }

  private mapClaimsToUser(claims: Record<string, unknown>): User | null {
    const rawRoles = claims[this.roleClaim];
    const claimValues = Array.isArray(rawRoles)
      ? rawRoles.filter((v): v is string => typeof v === 'string')
      : typeof rawRoles === 'string'
        ? [rawRoles]
        : [];

    // Fail closed: reject tokens that do not match an explicit server-side role mapping.
    const matchedRule = this.roleMappings.find((rule) => claimValues.includes(rule.claimValue));
    if (!matchedRule) {
      return null;
    }

    const role: UserRole = matchedRule.role;
    const maxClassification: DataClassification = matchedRule.maxClassification;
    const allowedDepartments: Department[] =
      matchedRule.allowedDepartments ??
      (role === 'Platform Administrator' || role === 'Security Auditor'
        ? [...DEPARTMENTS]
        : [this.defaultDepartment]);

    const email =
      (typeof claims.email === 'string' && claims.email) ||
      (typeof claims.preferred_username === 'string' && claims.preferred_username) ||
      `${String(claims.sub)}@oidc.local`;

    const name =
      (typeof claims.name === 'string' && claims.name) ||
      email.split('@')[0] ||
      'Authenticated User';

    const rawTid = typeof claims.tid === 'string' ? claims.tid.trim().toLowerCase() : '';
    const tenantId =
      rawTid && /^[a-z0-9._-]{1,128}$/.test(rawTid) ? rawTid : undefined;

    return {
      id: `oidc-${String(claims.sub)}`,
      name,
      email,
      role,
      department: allowedDepartments[0] ?? this.defaultDepartment,
      allowedDepartments,
      maxClassification,
      isSimulatedIdentity: false,
      ...(tenantId ? { tenantId } : {}),
    };
  }

  async verifyBearerToken(
    token: string,
    opts?: {
      expectedNonce?: string;
      allowedAudiences?: string[];
      isIdToken?: boolean;
      expectedClientId?: string;
    },
  ): Promise<User | null> {
    const claims = await this.verifyToken(token, opts);
    if (!claims || !this.issuer) return null;

    // Always recompute role, maxClassification, and allowedDepartments from the token
    // on every request and fail closed if no mapping matches — even if a row already exists.
    const mapped = this.mapClaimsToUser(claims);
    if (!mapped) return null;

    const subject = String(claims.sub);
    let userToPersist: User = mapped;

    if (this.resolveUser) {
      const existing = await this.resolveUser(this.issuer, subject, claims);
      if (existing) {
        // Keep the stable database user ID for foreign keys while refreshing
        // all authorization fields strictly from the verified token claims.
        userToPersist = {
          ...mapped,
          id: existing.id,
          isSimulatedIdentity: false,
        };
      }
    }

    if (this.upsertUser) {
      const persisted = await this.upsertUser(userToPersist, subject, this.issuer);
      return {
        ...persisted,
        ...(mapped.tenantId ? { tenantId: mapped.tenantId } : {}),
        isSimulatedIdentity: false,
      };
    }
    return userToPersist;
  }

  async verifyRequest(req: Request): Promise<User | null> {
    const authHeader = req.headers.authorization;
    if (!authHeader || !authHeader.startsWith('Bearer ')) return null;
    const token = authHeader.slice('Bearer '.length).trim();
    if (!token) return null;
    return this.verifyBearerToken(token);
  }
}

const VALID_USER_ROLES: ReadonlySet<string> = new Set<UserRole>([
  'Platform Administrator',
  'Knowledge Manager',
  'Security Auditor',
  'AI Operator',
  'Department User',
]);

const VALID_CLASSIFICATIONS: ReadonlySet<string> = new Set<DataClassification>([
  'Public',
  'Internal',
  'Confidential',
  'Restricted',
]);

const VALID_DEPARTMENTS: ReadonlySet<string> = new Set<Department>(DEPARTMENTS);

export function parseOidcRoleMappingsJson(raw?: string): OidcRoleMappingRule[] {
  const trimmed = raw?.trim();
  if (!trimmed) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch (err) {
    throw new Error(
      `Invalid OIDC_ROLE_MAPPINGS_JSON: failed to parse JSON (${err instanceof Error ? err.message : 'syntax error'}).`,
    );
  }
  if (!Array.isArray(parsed)) {
    throw new Error('Invalid OIDC_ROLE_MAPPINGS_JSON: expected a JSON array of role mapping rules.');
  }
  return parsed.map((entry, idx) => {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      throw new Error(`Invalid OIDC_ROLE_MAPPINGS_JSON[${idx}]: expected an object.`);
    }
    const obj = entry as Record<string, unknown>;
    if (typeof obj.claimValue !== 'string' || !obj.claimValue.trim()) {
      throw new Error(`Invalid OIDC_ROLE_MAPPINGS_JSON[${idx}].claimValue: expected a non-empty string.`);
    }
    if (typeof obj.role !== 'string' || !VALID_USER_ROLES.has(obj.role)) {
      throw new Error(
        `Invalid OIDC_ROLE_MAPPINGS_JSON[${idx}].role: expected one of ${Array.from(VALID_USER_ROLES).join(', ')}.`,
      );
    }
    if (typeof obj.maxClassification !== 'string' || !VALID_CLASSIFICATIONS.has(obj.maxClassification)) {
      throw new Error(
        `Invalid OIDC_ROLE_MAPPINGS_JSON[${idx}].maxClassification: expected one of ${Array.from(VALID_CLASSIFICATIONS).join(', ')}.`,
      );
    }
    let allowedDepartments: Department[] | undefined;
    if (obj.allowedDepartments !== undefined) {
      if (!Array.isArray(obj.allowedDepartments)) {
        throw new Error(`Invalid OIDC_ROLE_MAPPINGS_JSON[${idx}].allowedDepartments: expected an array of departments.`);
      }
      for (let dIdx = 0; dIdx < obj.allowedDepartments.length; dIdx += 1) {
        const dept = obj.allowedDepartments[dIdx];
        if (typeof dept !== 'string' || !VALID_DEPARTMENTS.has(dept)) {
          throw new Error(
            `Invalid OIDC_ROLE_MAPPINGS_JSON[${idx}].allowedDepartments[${dIdx}]: unknown department "${String(dept)}".`,
          );
        }
      }
      allowedDepartments = obj.allowedDepartments as Department[];
    }
    return {
      claimValue: obj.claimValue.trim(),
      role: obj.role as UserRole,
      maxClassification: obj.maxClassification as DataClassification,
      ...(allowedDepartments ? { allowedDepartments } : {}),
    };
  });
}

export function createOidcProviderFromEnv(
  resolveUser?: OidcAuthProviderOptions['resolveUser'],
  upsertUser?: OidcAuthProviderOptions['upsertUser'],
  opts?: { strictRoleMappings?: boolean },
): OidcAuthProviderOptions & { provider: OidcJwtAuthProvider } {
  const issuer = process.env.OIDC_ISSUER?.trim() || undefined;
  const audience = process.env.OIDC_AUDIENCE?.trim() || undefined;
  const clientId = process.env.OIDC_CLIENT_ID?.trim() || undefined;
  const jwksUri = process.env.OIDC_JWKS_URI?.trim() || undefined;
  const roleClaim = process.env.OIDC_ROLE_CLAIM?.trim() || 'roles';

  let roleMappings: OidcRoleMappingRule[] = [];
  if (process.env.OIDC_ROLE_MAPPINGS_JSON?.trim()) {
    if (opts?.strictRoleMappings) {
      roleMappings = parseOidcRoleMappingsJson(process.env.OIDC_ROLE_MAPPINGS_JSON);
    } else {
      try {
        roleMappings = parseOidcRoleMappingsJson(process.env.OIDC_ROLE_MAPPINGS_JSON);
      } catch (err) {
        console.warn('[OIDC]', err instanceof Error ? err.message : 'Invalid OIDC_ROLE_MAPPINGS_JSON');
        roleMappings = [];
      }
    }
  }

  const options: OidcAuthProviderOptions = {
    issuer,
    audience,
    clientId,
    jwksUri,
    roleClaim,
    roleMappings,
    resolveUser,
    upsertUser,
  };

  return {
    ...options,
    provider: new OidcJwtAuthProvider(options),
  };
}
