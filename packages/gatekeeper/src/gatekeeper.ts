import { loadSigningPublicKey, normalizePem, validatePublicKeyPem, verifyJson } from './crypto.js';
import type {
  AuthDecision,
  AuthInput,
  DenialReason,
  DenyResponseConfig,
  EntitlementClaims,
  EntitlementIdentity,
  EntitlementTokenSource,
  EntitlementVerification,
  ExpressLikeMiddleware,
  ExpressLikeNext,
  ExpressLikeRequest,
  ExpressLikeResponse,
  GatekeeperAuthMode,
  GatekeeperBootstrapResponse,
  GatekeeperInitOptions,
  GatekeeperOptions,
  GatekeeperRouteOptions,
  GatekeeperStatus,
  PassHandoffOptions,
  PassHandoffResult,
  PublicIpsResponse,
  PublicKeyResponse,
  RefreshOptions,
  SubscriptionTier,
} from './types.js';
import {
  defaultSdkVpnPolicy,
  evaluateLocalVpnShield,
  type SignedVpnPolicyBundle,
  type VpnCheckInitOptions,
  type VpnCheckResult,
  type VpnPolicyConfig,
} from './vpn-shield.js';

/** Numeric ordering of StrictProxy plans (higher includes lower). */
export const TIER_RANK: Record<SubscriptionTier, number> = {
  free: 0,
  standard: 1,
  pro: 2,
};

const VALID_TIERS = new Set<string>(['free', 'standard', 'pro']);
const VALID_STATUSES = new Set<string>(['active', 'past_due', 'canceled', 'inactive']);
const COOKIE_NAME_RE = /^[A-Za-z0-9_.-]+$/;

/** True when `actual` satisfies a site's `required` minimum plan. */
export function tierSatisfies(actual: SubscriptionTier, required: SubscriptionTier): boolean {
  return TIER_RANK[actual] >= TIER_RANK[required];
}

/**
 * Sanitizes a relative return path for same-site pass handoff redirects.
 * Rejects protocol-relative (`//evil.com`), absolute URLs, backslashes, and CR/LF,
 * and strips any stale `sp_ticket` query parameter so redirects never loop.
 */
export function safeReturnPath(raw: unknown, queryParam = 'sp_ticket'): string {
  if (typeof raw !== 'string') return '/';
  const s = raw.trim();
  if (!s || s.length > 1024) return '/';
  if (!s.startsWith('/') || s.startsWith('//') || s.includes('\\') || /[\r\n\0]/.test(s)) {
    return '/';
  }
  try {
    const parsed = new URL(s, 'https://strict-proxy.invalid');
    if (parsed.origin !== 'https://strict-proxy.invalid') return '/';
    parsed.searchParams.delete(queryParam);
    const qs = parsed.searchParams.toString();
    return `${parsed.pathname}${qs ? `?${qs}` : ''}`;
  } catch {
    return '/';
  }
}

function normalizeIp(raw: string): string {
  let ip = raw.trim();
  if ((ip.startsWith('"') && ip.endsWith('"')) || (ip.startsWith("'") && ip.endsWith("'"))) {
    ip = ip.slice(1, -1).trim();
  }
  if (ip.startsWith('[')) {
    const close = ip.indexOf(']');
    if (close > 1) ip = ip.slice(1, close);
  }
  if (ip.toLowerCase().startsWith('::ffff:')) {
    ip = ip.slice(7);
  }
  const ipv4Port = /^(\d{1,3}(?:\.\d{1,3}){3}):\d+$/.exec(ip);
  if (ipv4Port) {
    ip = ipv4Port[1]!;
  }
  return ip.includes(':') ? ip.toLowerCase() : ip;
}

function isLoopbackHost(hostname: string): boolean {
  const h = hostname.replace(/^\[|\]$/g, '').toLowerCase();
  return h === 'localhost' || h === '127.0.0.1' || h === '::1' || h.startsWith('127.');
}

function isPrivateOrInternalHost(hostname: string): boolean {
  const h = hostname.replace(/^\[|\]$/g, '').toLowerCase();
  if (isLoopbackHost(h)) return true;
  if (!h.includes('.') && !h.includes(':')) return true;
  if (h.endsWith('.local') || h.endsWith('.internal')) return true;
  if (/^10\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(h)) return true;
  if (/^192\.168\.\d{1,3}\.\d{1,3}$/.test(h)) return true;
  const m172 = /^172\.(\d{1,3})\.\d{1,3}\.\d{1,3}$/.exec(h);
  if (m172) {
    const second = Number(m172[1]);
    if (second >= 16 && second <= 31) return true;
  }
  return false;
}

function describeCause(err: unknown, depth = 0): string {
  if (!err || depth > 4) return '';
  if (typeof err !== 'object') return String(err);
  const e = err as Record<string, unknown>;

  const parts: string[] = [];
  if (typeof e.code === 'string' && e.code) parts.push(e.code);
  const hostPort =
    typeof e.address === 'string'
      ? `${e.address}${e.port ? `:${e.port}` : ''}`
      : typeof e.hostname === 'string'
        ? `${e.hostname}${e.port ? `:${e.port}` : ''}`
        : '';
  if (hostPort) parts.push(hostPort);
  if (typeof e.message === 'string' && e.message && e.message !== 'fetch failed') {
    parts.push(e.message);
  }

  if (Array.isArray(e.errors) && e.errors.length > 0) {
    const sub = e.errors
      .slice(0, 3)
      .map((item) => describeCause(item, depth + 1))
      .filter(Boolean);
    if (sub.length > 0) parts.push(sub.join('; '));
  }

  if (e.cause) {
    const nested = describeCause(e.cause, depth + 1);
    if (nested && !parts.includes(nested)) parts.push(nested);
  }

  return parts.join(' - ');
}

/**
 * Formats an error thrown by `fetch()` or crypto verification so Node's generic
 * `"fetch failed"` always includes the underlying `err.cause` (`code`, TLS error,
 * `ECONNREFUSED`, `ENOTFOUND`, `AggregateError`, etc.) and target URL.
 */
export function formatFetchError(err: unknown, url?: string): string {
  const base = err instanceof Error ? err.message : String(err);
  const causeDetail =
    err && typeof err === 'object' && 'cause' in err
      ? describeCause((err as { cause?: unknown }).cause)
      : '';
  const target = url ? ` for ${url}` : '';
  if (causeDetail) {
    return `${base}${target} (${causeDetail})`;
  }
  return `${base}${target}`;
}

function readHeader(
  headers: Record<string, string | string[] | undefined> | Headers | undefined,
  name: string,
): string | undefined {
  if (!headers) return undefined;
  if (typeof (headers as Headers).get === 'function') {
    return (headers as Headers).get(name) ?? undefined;
  }
  const target = name.toLowerCase();
  for (const [k, v] of Object.entries(headers as Record<string, string | string[] | undefined>)) {
    if (k.toLowerCase() === target) {
      if (Array.isArray(v)) return v.join(', ');
      return v;
    }
  }
  return undefined;
}

function readQueryParam(
  query: Record<string, unknown> | URLSearchParams | undefined,
  name: string,
): string | undefined {
  if (!query) return undefined;
  if (typeof (query as URLSearchParams).get === 'function') {
    const v = (query as URLSearchParams).get(name);
    return v && v.length > 0 ? v : undefined;
  }
  const value = (query as Record<string, unknown>)[name];
  if (typeof value === 'string' && value.length > 0) return value;
  if (Array.isArray(value) && typeof value[0] === 'string' && value[0].length > 0) return value[0];
  return undefined;
}

function extractTokenWithSource(
  headers: Record<string, string | string[] | undefined> | Headers | undefined,
  query: Record<string, unknown> | URLSearchParams | undefined,
  headerName: string,
  queryParam: string,
  cookieName: string,
): { token: string; source: EntitlementTokenSource } | undefined {
  const fromHeader = readHeader(headers, headerName);
  if (fromHeader) return { token: fromHeader, source: 'header' };

  const fromQuery = readQueryParam(query, queryParam);
  if (fromQuery) return { token: fromQuery, source: 'query' };

  const cookie = readHeader(headers, 'cookie');
  if (!cookie) return undefined;
  for (const part of cookie.split(';')) {
    const eq = part.indexOf('=');
    if (eq < 0) continue;
    if (part.slice(0, eq).trim() !== cookieName) continue;
    const raw = part.slice(eq + 1).trim();
    if (!raw) continue;
    try {
      return { token: decodeURIComponent(raw), source: 'cookie' };
    } catch {
      return { token: raw, source: 'cookie' };
    }
  }
  return undefined;
}

function requestHeadersFromExpress(req: ExpressLikeRequest): Record<string, string | string[] | undefined> {
  if (req.headers) return req.headers;
  return {};
}

function getHeaderFromExpress(req: ExpressLikeRequest, name: string): string | undefined {
  if (typeof req.header === 'function') return req.header(name);
  return readHeader(req.headers, name);
}

/**
 * Pulls the entitlement token and its source from a request. Priority:
 * 1. Header (`x-strict-proxy-entitlement`)
 * 2. Query ticket (`sp_ticket`)
 * 3. Cookie (`sp_entitlement`)
 */
export function entitlementTokenWithSourceOf(
  req: ExpressLikeRequest,
  headerName = 'x-strict-proxy-entitlement',
  opts: { queryParam?: string; cookieName?: string } = {},
): { token: string; source: EntitlementTokenSource } | undefined {
  const fromHeader = getHeaderFromExpress(req, headerName);
  if (fromHeader) return { token: fromHeader, source: 'header' };

  const queryParam = opts.queryParam ?? 'sp_ticket';
  const fromQuery = readQueryParam(req.query, queryParam);
  if (fromQuery) return { token: fromQuery, source: 'query' };

  const cookieName = opts.cookieName ?? 'sp_entitlement';
  const cookie = getHeaderFromExpress(req, 'cookie');
  if (!cookie) return undefined;
  for (const part of cookie.split(';')) {
    const eq = part.indexOf('=');
    if (eq < 0) continue;
    if (part.slice(0, eq).trim() !== cookieName) continue;
    const raw = part.slice(eq + 1).trim();
    if (!raw) continue;
    try {
      return { token: decodeURIComponent(raw), source: 'cookie' };
    } catch {
      return { token: raw, source: 'cookie' };
    }
  }
  return undefined;
}

/** Pulls the entitlement token string from a request (header -> query -> cookie). */
export function entitlementTokenOf(
  req: ExpressLikeRequest,
  headerName = 'x-strict-proxy-entitlement',
  opts: { queryParam?: string; cookieName?: string } = {},
): string | undefined {
  return entitlementTokenWithSourceOf(req, headerName, opts)?.token;
}

function isClaims(value: unknown): value is EntitlementClaims {
  if (!value || typeof value !== 'object') return false;
  const c = value as Record<string, unknown>;
  return (
    c.version === 1 &&
    typeof c.keyId === 'string' &&
    typeof c.sub === 'string' &&
    typeof c.email === 'string' &&
    typeof c.tier === 'string' &&
    VALID_TIERS.has(c.tier) &&
    typeof c.status === 'string' &&
    VALID_STATUSES.has(c.status) &&
    (c.currentPeriodEnd === null || typeof c.currentPeriodEnd === 'string') &&
    typeof c.issuedAt === 'string' &&
    typeof c.expiresAt === 'string'
  );
}

/**
 * Verifies an entitlement token offline using the controller's Ed25519 public key(s).
 * Accepts either a key map (`{ [keyId]: pem }`) or a single PEM string.
 */
export function verifyEntitlementToken(
  token: string | undefined,
  publicKeys: Record<string, string> | string,
  opts: { nowMs?: number; leewaySeconds?: number } = {},
): EntitlementVerification {
  if (!token) return { ok: false, reason: 'malformed' };
  const parts = token.split('.');
  if (parts.length !== 3 || parts[0] !== 'sp1') return { ok: false, reason: 'malformed' };

  let claims: unknown;
  try {
    claims = JSON.parse(Buffer.from(parts[1]!, 'base64url').toString('utf8'));
  } catch {
    return { ok: false, reason: 'malformed' };
  }
  if (!isClaims(claims)) return { ok: false, reason: 'malformed' };

  const keyPem =
    typeof publicKeys === 'string' ? publicKeys : publicKeys[claims.keyId];
  if (!keyPem) return { ok: false, reason: 'unknown_key' };

  const signatureB64 = Buffer.from(parts[2]!, 'base64url').toString('base64');
  if (!verifyJson(loadSigningPublicKey(claims.keyId, keyPem), claims, signatureB64)) {
    return { ok: false, reason: 'bad_signature' };
  }

  const now = opts.nowMs ?? Date.now();
  const leewayMs = (opts.leewaySeconds ?? 30) * 1000;
  const expiresAt = Date.parse(claims.expiresAt);
  const issuedAt = Date.parse(claims.issuedAt);
  if (!Number.isFinite(expiresAt) || expiresAt + leewayMs < now) {
    return { ok: false, reason: 'expired' };
  }
  if (!Number.isFinite(issuedAt) || issuedAt - leewayMs > now) {
    return { ok: false, reason: 'inactive' };
  }

  return {
    ok: true,
    entitlement: {
      userId: claims.sub,
      email: claims.email,
      tier: claims.tier,
      expiresAt: claims.expiresAt,
      currentPeriodEnd: claims.currentPeriodEnd,
    },
  };
}

function extractClientIp(
  remoteAddress: string | null | undefined,
  xffHeader: string | undefined,
  trustForwardedFor: boolean,
  trustedProxyHops?: number,
): string | null {
  if (trustForwardedFor && xffHeader) {
    const entries = xffHeader.split(',').map((part) => part.trim());
    if (trustedProxyHops && trustedProxyHops >= 1) {
      const nonEmpty = entries.filter((part) => part.length > 0);
      if (nonEmpty.length > 0) {
        const idx = Math.max(0, nonEmpty.length - Math.trunc(trustedProxyHops));
        return normalizeIp(nonEmpty[idx]!);
      }
    } else {
      const first = entries[0];
      if (first) return normalizeIp(first);
    }
  }
  if (!remoteAddress) return null;
  return normalizeIp(remoteAddress);
}

/** Extracts the client IP from a request, honoring `X-Forwarded-For` when configured. */
export function clientIpOf(
  req: ExpressLikeRequest,
  trustForwardedFor: boolean,
  trustedProxyHops?: number,
): string | null {
  return extractClientIp(
    req.socket?.remoteAddress,
    getHeaderFromExpress(req, 'x-forwarded-for'),
    trustForwardedFor,
    trustedProxyHops,
  );
}

function buildEntitlementCookie(
  cookieName: string,
  token: string,
  expiresAtIso: string,
  isHttps: boolean,
): string | undefined {
  if (!COOKIE_NAME_RE.test(cookieName)) return undefined;
  const remainingSec = Math.max(1, Math.floor((Date.parse(expiresAtIso) - Date.now()) / 1000));
  const parts = [
    `${cookieName}=${encodeURIComponent(token)}`,
    'Path=/',
    'HttpOnly',
    'SameSite=Lax',
    `Max-Age=${remainingSec}`,
  ];
  if (isHttps) parts.push('Secure');
  return parts.join('; ');
}

function appendSetCookie(res: ExpressLikeResponse, cookieValue: string): void {
  if (typeof res.append === 'function') {
    res.append('Set-Cookie', cookieValue);
    return;
  }
  if (typeof res.setHeader === 'function') {
    const existing = typeof res.getHeader === 'function' ? res.getHeader('Set-Cookie') : undefined;
    if (!existing) {
      res.setHeader('Set-Cookie', cookieValue);
    } else if (Array.isArray(existing)) {
      res.setHeader('Set-Cookie', [...existing.map(String), cookieValue]);
    } else {
      res.setHeader('Set-Cookie', [String(existing), cookieValue]);
    }
  }
}

interface FetchedIpPayload {
  ips: Set<string>;
  payloadExpiresAtMs: number;
}

interface CacheEntry {
  ips: Set<string>;
  fetchedAtMs: number;
  expiresAtMs: number;
  payloadExpiresAtMs: number;
  staleUntilMs: number;
}

interface ResolvedRouteOptions {
  requiredTier?: SubscriptionTier;
  denyResponse?: DenyResponseConfig;
  setCookieFromQuery: boolean;
}

function normalizeRouteOptions(
  arg: SubscriptionTier | GatekeeperRouteOptions | undefined,
  defaultTier: SubscriptionTier | undefined,
  defaultDeny: DenyResponseConfig | undefined,
  defaultSetCookie: boolean,
): ResolvedRouteOptions {
  if (typeof arg === 'string') {
    return {
      requiredTier: arg,
      denyResponse: defaultDeny,
      setCookieFromQuery: defaultSetCookie,
    };
  }
  if (arg && typeof arg === 'object') {
    const requiredTier =
      arg.requiredTier === null
        ? undefined
        : arg.requiredTier !== undefined
          ? arg.requiredTier
          : defaultTier;
    return {
      requiredTier,
      denyResponse: arg.denyResponse ?? defaultDeny,
      setCookieFromQuery: arg.setCookieFromQuery ?? defaultSetCookie,
    };
  }
  return {
    requiredTier: defaultTier,
    denyResponse: defaultDeny,
    setCookieFromQuery: defaultSetCookie,
  };
}

/**
 * StrictProxy Gatekeeper SDK client.
 *
 * Features JWKS-grade single-flight coalescing, cooldown refresh throttling,
 * stale-while-revalidate caching, failure backoff, and RFC 9126 browser plan-pass handoff.
 */
export class Gatekeeper {
  private readonly controllerBaseUrl: string;
  private readonly controllerParsedUrl: URL;
  private readonly apiKey?: string;
  private readonly pinnedKeys: Record<string, string>;
  private readonly pinnedSingleKey?: string;
  private readonly autoFetchPublicKey: boolean;
  private readonly allowInsecureHttp: boolean;
  private readonly defaultRequiredTier?: SubscriptionTier;
  private readonly ttlMs: number;
  private readonly minRefreshIntervalMs: number;
  private readonly failureBackoffMs: number;
  private readonly swrMs: number;
  private readonly refreshOnUnknownIp: boolean;
  private readonly fetchTimeoutMs: number;
  private readonly entitlementHeader: string;
  private readonly entitlementQueryParam: string;
  private readonly entitlementCookie: string;
  private readonly setCookieFromQuery: boolean;
  private readonly entitlementLeewaySeconds: number;
  private readonly denyResponse?: DenyResponseConfig;
  private readonly trustForwardedFor: boolean;
  private readonly trustedProxyHops?: number;
  private readonly failureClosed: boolean;
  private readonly vpnCheckOpts?: VpnCheckInitOptions;
  private readonly fetchFn?: typeof fetch;
  private readonly log: (msg: string, meta?: unknown) => void;

  private cache: CacheEntry | null = null;
  private cachedVpnPolicy: VpnPolicyConfig | null = null;
  private cachedVpnPolicyExpiresAtMs = 0;
  private inFlight: Promise<Set<string>> | null = null;
  private discoveredKeys: Record<string, string> | null = null;
  private discoveringKeys: Promise<Record<string, string>> | null = null;
  private lastError: string | null = null;
  private lastErrorAtMs = 0;
  private lastRefreshAtMs = 0;

  private constructor(options: GatekeeperInitOptions) {
    const rawUrl =
      options.controllerUrl ??
      options.controllerBaseUrl ??
      process.env.STRICT_PROXY_CONTROLLER_URL ??
      process.env.STRICT_PROXY_URL;
    if (!rawUrl) {
      throw new Error(
        'Gatekeeper.init() requires `controllerUrl` (or set STRICT_PROXY_CONTROLLER_URL).',
      );
    }
    let parsed: URL;
    try {
      parsed = new URL(rawUrl);
    } catch {
      throw new Error(`Gatekeeper.init() received an invalid controllerUrl: ${rawUrl}`);
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      throw new Error(`Gatekeeper.init() controllerUrl must use http:// or https://: ${rawUrl}`);
    }
    parsed.hash = '';
    parsed.search = '';
    this.controllerParsedUrl = parsed;
    this.controllerBaseUrl = parsed.toString().replace(/\/+$/, '');

    const rawApiKey =
      options.apiKey ??
      process.env.STRICT_PROXY_GATEKEEPER_KEY ??
      process.env.STRICT_PROXY_API_KEY;
    this.apiKey = rawApiKey?.trim() || undefined;

    this.pinnedKeys = {};
    if (options.publicKeys) {
      for (const [kid, pem] of Object.entries(options.publicKeys)) {
        if (pem) this.pinnedKeys[kid] = validatePublicKeyPem(pem);
      }
    }
    const envKey = process.env.STRICT_PROXY_PUBLIC_KEY_PEM;
    const envKeyId = process.env.STRICT_PROXY_SIGNING_KEY_ID;
    const hasExplicitPublicKeys =
      Boolean(options.publicKeys && Object.keys(options.publicKeys).length > 0);
    const rawSingleKey =
      options.publicKey ?? (!this.apiKey && !hasExplicitPublicKeys && envKey ? envKey : undefined);
    if (rawSingleKey) {
      const singleKey = validatePublicKeyPem(rawSingleKey);
      this.pinnedSingleKey = singleKey;
      const keyId = options.keyId ?? envKeyId;
      if (keyId) {
        this.pinnedKeys[keyId] = singleKey;
      }
    }

    this.autoFetchPublicKey = options.autoFetchPublicKey ?? true;
    this.allowInsecureHttp = options.allowInsecureHttp ?? false;
    this.defaultRequiredTier = options.requiredTier;
    this.ttlMs = Math.max(0, (options.cacheTtlSeconds ?? 300) * 1000);
    this.minRefreshIntervalMs =
      options.minRefreshIntervalMs !== undefined
        ? Math.max(0, options.minRefreshIntervalMs)
        : Math.min(30_000, this.ttlMs);
    this.failureBackoffMs =
      options.failureBackoffMs !== undefined
        ? Math.max(0, options.failureBackoffMs)
        : Math.min(5_000, this.ttlMs);
    this.swrMs =
      options.staleWhileRevalidateSeconds !== undefined
        ? Math.max(0, options.staleWhileRevalidateSeconds * 1000)
        : Math.min(60_000, Math.floor(this.ttlMs / 2));
    this.refreshOnUnknownIp = options.refreshOnUnknownIp ?? true;
    this.fetchTimeoutMs = options.fetchTimeoutMs ?? 5000;
    this.entitlementHeader = (options.entitlementHeader ?? 'x-strict-proxy-entitlement').toLowerCase();
    this.entitlementQueryParam = options.entitlementQueryParam ?? 'sp_ticket';
    this.entitlementCookie = options.entitlementCookie ?? 'sp_entitlement';
    this.setCookieFromQuery = options.setCookieFromQuery ?? true;
    this.entitlementLeewaySeconds = options.entitlementLeewaySeconds ?? 30;
    this.denyResponse = options.denyResponse;
    this.trustForwardedFor = options.trustForwardedFor ?? false;
    this.trustedProxyHops = options.trustedProxyHops;
    this.failureClosed = (options.failureMode ?? 'closed') === 'closed';
    this.vpnCheckOpts = options.vpnCheck;
    this.fetchFn = options.fetchImpl;
    this.log =
      options.logger === false
        ? () => undefined
        : (options.logger ??
            ((msg: string, meta?: unknown) => {
              const detail =
                meta instanceof Error
                  ? formatFetchError(meta)
                  : meta !== undefined
                    ? String(meta)
                    : '';
              console.warn(`[strict-proxy/gatekeeper] ${msg}${detail ? `: ${detail}` : ''}`);
            }));

    if (
      !this.apiKey &&
      !this.pinnedSingleKey &&
      Object.keys(this.pinnedKeys).length === 0 &&
      !this.autoFetchPublicKey
    ) {
      throw new Error(
        'Gatekeeper.init() requires `apiKey`, `publicKey`, or `publicKeys` when `autoFetchPublicKey` is false.',
      );
    }
  }

  /** Creates and configures a Gatekeeper instance. Reads `STRICT_PROXY_*` env vars when options are omitted. */
  static init(options: GatekeeperInitOptions = {}): Gatekeeper {
    return new Gatekeeper(options);
  }

  private getFetch(): typeof fetch {
    return this.fetchFn ?? globalThis.fetch;
  }

  private assertSafeTransport(context: string): void {
    if (
      this.controllerParsedUrl.protocol !== 'https:' &&
      !isPrivateOrInternalHost(this.controllerParsedUrl.hostname) &&
      !this.allowInsecureHttp
    ) {
      throw new Error(
        `gatekeeper: ${context} requires https:// for non-local hosts (use https://, a local/Docker internal host, or set allowInsecureHttp: true for testing)`,
      );
    }
  }

  private async safeFetch(url: string, init?: RequestInit): Promise<Response> {
    try {
      return await this.getFetch()(url, {
        ...init,
        signal: AbortSignal.timeout(this.fetchTimeoutMs),
      });
    } catch (err) {
      throw new Error(formatFetchError(err, url));
    }
  }

  private async resolveKeys(): Promise<Record<string, string> | string> {
    if (Object.keys(this.pinnedKeys).length > 0 && !this.pinnedSingleKey) {
      return this.pinnedKeys;
    }
    if (this.pinnedSingleKey) {
      return this.pinnedSingleKey;
    }
    if (this.discoveredKeys) return this.discoveredKeys;

    if (this.apiKey) {
      await this.getIpSet();
      if (this.discoveredKeys) return this.discoveredKeys;
      throw new Error('gatekeeper: bootstrap did not return a controller signing key');
    }

    if (!this.autoFetchPublicKey) {
      throw new Error('gatekeeper: no public key configured');
    }
    if (
      this.controllerParsedUrl.protocol !== 'https:' &&
      !isLoopbackHost(this.controllerParsedUrl.hostname) &&
      !this.allowInsecureHttp
    ) {
      throw new Error(
        'gatekeeper: auto-fetching the public key requires https:// (use `apiKey`, pin `publicKey`, or set `allowInsecureHttp: true` for non-HTTPS local testing)',
      );
    }
    if (!this.discoveringKeys) {
      this.discoveringKeys = (async () => {
        const url = `${this.controllerBaseUrl}/api/v1/network/public-key`;
        const res = await this.safeFetch(url);
        if (!res.ok) throw new Error(`public-key fetch failed: ${res.status} (${url})`);
        const body = (await res.json()) as PublicKeyResponse;
        if (!body?.keyId || !body?.publicKeyPem) {
          throw new Error('public-key response missing keyId or publicKeyPem');
        }
        const map = { [body.keyId]: normalizePem(body.publicKeyPem) };
        this.discoveredKeys = map;
        return map;
      })()
        .finally(() => {
          this.discoveringKeys = null;
        })
        .catch((err) => {
          this.log('gatekeeper: public key discovery failed', err);
          throw err;
        });
    }
    return this.discoveringKeys;
  }

  private keyPemFor(keys: Record<string, string> | string, keyId: string): string | undefined {
    if (typeof keys === 'string') return keys;
    return keys[keyId];
  }

  private verifySignedIpPayload(
    body: PublicIpsResponse,
    keyPem: string,
  ): FetchedIpPayload {
    const payload = { generatedAt: body.generatedAt, expiresAt: body.expiresAt, ips: body.ips };
    if (!verifyJson(loadSigningPublicKey(body.keyId, keyPem), payload, body.signature)) {
      throw new Error('public-ips signature verification failed');
    }
    const payloadExpiresAtMs = new Date(body.expiresAt).getTime();
    if (!Number.isFinite(payloadExpiresAtMs) || payloadExpiresAtMs < Date.now()) {
      throw new Error('public-ips list expired');
    }
    return {
      ips: new Set(body.ips.map((ip) => normalizeIp(String(ip)))),
      payloadExpiresAtMs,
    };
  }

  private async fetchBootstrap(): Promise<FetchedIpPayload> {
    this.assertSafeTransport('apiKey bootstrap');
    const url = `${this.controllerBaseUrl}/api/v1/gatekeeper/bootstrap`;
    const res = await this.safeFetch(url, {
      headers: {
        authorization: `Bearer ${this.apiKey}`,
      },
    });
    if (!res.ok) {
      if (res.status === 401 || res.status === 403) {
        throw new Error(
          `gatekeeper bootstrap rejected (${res.status}): invalid, revoked, or expired apiKey`,
        );
      }
      if (res.status === 404) {
        throw new Error(
          `gatekeeper bootstrap failed (404): controller at ${this.controllerBaseUrl} does not expose /api/v1/gatekeeper/bootstrap yet (redeploy controller or omit apiKey)`,
        );
      }
      throw new Error(`gatekeeper bootstrap failed: ${res.status} (${url})`);
    }
    const body = (await res.json()) as GatekeeperBootstrapResponse;
    if (!body?.keyId || !body?.publicKeyPem || !Array.isArray(body?.ips)) {
      throw new Error('gatekeeper bootstrap response missing keyId, publicKeyPem, or ips');
    }
    const normalizedPem = normalizePem(body.publicKeyPem);
    this.discoveredKeys = { [body.keyId]: normalizedPem };

    const verifyKeyPem =
      this.pinnedSingleKey ??
      (Object.keys(this.pinnedKeys).length > 0 ? this.pinnedKeys[body.keyId] : normalizedPem);
    if (!verifyKeyPem) {
      throw new Error(`unknown signing key id: ${body.keyId}`);
    }
    if (body.vpnPolicy && body.vpnPolicy.signature && body.vpnPolicy.policy) {
      const vp: SignedVpnPolicyBundle = body.vpnPolicy;
      const vpPayload = {
        version: vp.version,
        generatedAt: vp.generatedAt,
        expiresAt: vp.expiresAt,
        siteId: vp.siteId,
        policy: vp.policy,
        fleetIps: vp.fleetIps,
      };
      const vpKey = this.pinnedSingleKey ?? (Object.keys(this.pinnedKeys).length > 0 ? this.pinnedKeys[vp.keyId] : normalizedPem);
      if (vpKey && verifyJson(loadSigningPublicKey(vp.keyId, vpKey), vpPayload, vp.signature)) {
        this.cachedVpnPolicy = vp.policy;
        this.cachedVpnPolicyExpiresAtMs = Date.parse(vp.expiresAt) || Date.now() + 300_000;
      }
    }
    return this.verifySignedIpPayload(body, verifyKeyPem);
  }

  private async fetchIpSet(): Promise<FetchedIpPayload> {
    if (this.apiKey) {
      return this.fetchBootstrap();
    }
    const keys = await this.resolveKeys();
    const url = `${this.controllerBaseUrl}/api/v1/network/nodes/public-ips`;
    const res = await this.safeFetch(url);
    if (!res.ok) throw new Error(`public-ips fetch failed: ${res.status} (${url})`);
    const body = (await res.json()) as PublicIpsResponse;

    const keyPem = this.keyPemFor(keys, body.keyId);
    if (!keyPem) {
      throw new Error(`unknown signing key id: ${body.keyId}`);
    }
    return this.verifySignedIpPayload(body, keyPem);
  }

  private startRefresh(): Promise<Set<string>> {
    if (!this.inFlight) {
      this.inFlight = this.fetchIpSet()
        .then(({ ips, payloadExpiresAtMs }) => {
          const fetchedAtMs = Date.now();
          const effectiveTtl = ips.size === 0 ? Math.min(this.ttlMs, 15_000) : this.ttlMs;
          const expiresAtMs = Math.min(fetchedAtMs + effectiveTtl, payloadExpiresAtMs);
          const staleUntilMs = Math.min(expiresAtMs + this.swrMs, payloadExpiresAtMs);
          this.cache = { ips, fetchedAtMs, expiresAtMs, payloadExpiresAtMs, staleUntilMs };
          this.lastRefreshAtMs = fetchedAtMs;
          this.lastError = null;
          this.lastErrorAtMs = 0;
          return ips;
        })
        .finally(() => {
          this.inFlight = null;
        })
        .catch((err) => {
          this.lastError = err instanceof Error ? formatFetchError(err) : String(err);
          this.lastErrorAtMs = Date.now();
          this.log('ip list refresh failed', err);
          throw err;
        });
    }
    return this.inFlight;
  }

  private async getIpSet(opts: { force?: boolean; allowStale?: boolean } = {}): Promise<Set<string>> {
    const now = Date.now();
    const force = Boolean(opts.force);
    const allowStale = opts.allowStale ?? true;

    if (!force && this.cache) {
      // 1. Fresh cache hit.
      if (this.cache.expiresAtMs > now) {
        return this.cache.ips;
      }
      // 2. Stale-while-revalidate hit (still within controller's cryptographic expiresAt).
      if (allowStale && this.cache.staleUntilMs > now && this.cache.payloadExpiresAtMs > now) {
        if (!this.inFlight && now - this.lastErrorAtMs >= this.failureBackoffMs) {
          void this.startRefresh().catch(() => undefined);
        }
        return this.cache.ips;
      }
    }

    // 3. Failure backoff — avoid hammering an unreachable controller on every visitor request.
    if (
      !force &&
      !this.inFlight &&
      this.lastError &&
      this.failureBackoffMs > 0 &&
      now - this.lastErrorAtMs < this.failureBackoffMs
    ) {
      throw new Error(this.lastError);
    }

    return this.startRefresh();
  }

  /**
   * Refreshes the signed exit-IP allowlist with built-in anti-stampede throttling.
   *
   * - By default (`force: false`), if the cache was refreshed within `minRefreshIntervalMs`
   *   (default 30s), returns the cached IPs without hitting the controller.
   * - Pass `{ force: true }` for explicit operator actions (e.g. an admin "Force refresh" button).
   */
  async refresh(options: RefreshOptions = {}): Promise<string[]> {
    const force = Boolean(options.force);
    const now = Date.now();
    if (
      !force &&
      this.cache &&
      this.cache.payloadExpiresAtMs > now &&
      now - this.lastRefreshAtMs < this.minRefreshIntervalMs
    ) {
      return [...this.cache.ips];
    }
    const ips = await this.getIpSet({ force: true, allowStale: false });
    return [...ips];
  }

  /**
   * Creates a short-lived, single-use browser plan-pass handoff session via
   * `POST /api/v1/gatekeeper/pass-session` (RFC 9126 PAR pattern).
   *
   * Redirect the visitor's browser `302` to the returned `handoffUrl`. After
   * verifying their StrictProxy account (zero-click if already signed in), the
   * controller sends them back to your site with `?sp_ticket=sp1...`.
   */
  async createPassHandoff(options: PassHandoffOptions): Promise<PassHandoffResult> {
    if (!this.apiKey) {
      throw new Error(
        'Gatekeeper.createPassHandoff() requires `apiKey` (created in Admin -> Links -> Gatekeeper Key Factory).',
      );
    }
    this.assertSafeTransport('pass-session handoff');

    const requiredTier =
      options.requiredTier ??
      (this.defaultRequiredTier === 'standard' || this.defaultRequiredTier === 'pro'
        ? this.defaultRequiredTier
        : undefined);

    const payload: Record<string, unknown> = {};
    if (options.returnUrl) {
      payload.returnUrl = options.returnUrl;
    } else {
      payload.returnPath = safeReturnPath(options.returnPath, this.entitlementQueryParam);
    }
    if (requiredTier) {
      payload.requiredTier = requiredTier;
    }

    const url = `${this.controllerBaseUrl}/api/v1/gatekeeper/pass-session`;
    const res = await this.safeFetch(url, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${this.apiKey}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify(payload),
    });
    if (!res.ok) {
      let detail = `HTTP ${res.status}`;
      try {
        const errBody = (await res.json()) as { error?: string };
        if (errBody?.error) detail = `${detail}: ${errBody.error}`;
      } catch {
        // ignore non-JSON error body
      }
      throw new Error(`gatekeeper pass-session failed (${detail})`);
    }
    const body = (await res.json()) as PassHandoffResult;
    if (!body?.sessionId || !body?.handoffUrl) {
      throw new Error('gatekeeper pass-session response missing sessionId or handoffUrl');
    }
    return body;
  }

  /**
   * Builds a static registered-origin pass redirect URL
   * (`https://<controller>/pass?site=sp_gk_<prefix>&return=/path`).
   *
   * Requires `siteUrl` to be configured on the site key in Admin -> Links -> Key Factory.
   */
  buildPassRedirectUrl(
    returnPath: string,
    opts: { baseUrl?: string; siteKeyPrefix?: string; requiredTier?: 'standard' | 'pro' } = {},
  ): string {
    const base = (opts.baseUrl ?? this.controllerBaseUrl).replace(/\/+$/, '');
    const prefix =
      opts.siteKeyPrefix ??
      (this.apiKey ? /^(sp_gk_[a-f0-9]{8})_/.exec(this.apiKey)?.[1] : undefined);
    if (!prefix) {
      throw new Error(
        'Gatekeeper.buildPassRedirectUrl() requires `apiKey` (sp_gk_...) or explicit `siteKeyPrefix`.',
      );
    }
    const url = new URL(`${base}/pass`);
    url.searchParams.set('site', prefix);
    url.searchParams.set('return', safeReturnPath(returnPath, this.entitlementQueryParam));
    const tier =
      opts.requiredTier ??
      (this.defaultRequiredTier === 'standard' || this.defaultRequiredTier === 'pro'
        ? this.defaultRequiredTier
        : undefined);
    if (tier) {
      url.searchParams.set('tier', tier);
    }
    return url.toString();
  }

  /** Returns current cache, throttle, and diagnostic status. */
  status(): GatekeeperStatus {
    const hasPinnedKey = Boolean(this.pinnedSingleKey) || Object.keys(this.pinnedKeys).length > 0;
    const authMode: GatekeeperAuthMode = this.apiKey
      ? 'api-key'
      : hasPinnedKey
        ? 'pinned-key'
        : 'auto-public-key';
    const nextAllowedMs =
      this.lastRefreshAtMs > 0 ? this.lastRefreshAtMs + this.minRefreshIntervalMs : 0;
    return {
      controllerUrl: this.controllerBaseUrl,
      authMode,
      hasApiKey: Boolean(this.apiKey),
      hasPinnedKey,
      cachedIps: this.cache ? [...this.cache.ips] : [],
      cacheExpiresAt: this.cache ? new Date(this.cache.expiresAtMs).toISOString() : null,
      lastRefreshAt: this.lastRefreshAtMs > 0 ? new Date(this.lastRefreshAtMs).toISOString() : null,
      nextRefreshAllowedAt: nextAllowedMs > 0 ? new Date(nextAllowedMs).toISOString() : null,
      lastError: this.lastError,
    };
  }

  /** Verifies an entitlement token offline against the configured (or bootstrapped) public key(s). */
  verifyToken(
    token: string | undefined,
    opts: { nowMs?: number; leewaySeconds?: number } = {},
  ): EntitlementVerification {
    const keys: Record<string, string> | string =
      this.pinnedSingleKey ??
      (Object.keys(this.pinnedKeys).length > 0 ? this.pinnedKeys : (this.discoveredKeys ?? {}));
    return verifyEntitlementToken(token, keys, {
      nowMs: opts.nowMs,
      leewaySeconds: opts.leewaySeconds ?? this.entitlementLeewaySeconds,
    });
  }

  private buildDenial(
    reason: DenialReason,
    ip: string | null,
    requiredTier?: SubscriptionTier,
    actualTier?: SubscriptionTier,
    denyResponse?: DenyResponseConfig,
    fetchError?: string,
    hadTicket?: boolean,
  ): AuthDecision {
    const extra: { fetchError?: string; hadTicket?: boolean } = {};
    if (fetchError) extra.fetchError = fetchError;
    if (hadTicket !== undefined) extra.hadTicket = hadTicket;

    const base = (
      status: number,
      code:
        | 'GATEKEEPER_DENIED'
        | 'GATEKEEPER_ENTITLEMENT_REQUIRED'
        | 'GATEKEEPER_ENTITLEMENT_INVALID'
        | 'GATEKEEPER_TIER_INSUFFICIENT',
      body: Record<string, unknown>,
    ): AuthDecision => {
      if (denyResponse && 'redirectUrl' in denyResponse) {
        return { allowed: false, reason, ip, ...extra, status: 302, code, body, redirectUrl: denyResponse.redirectUrl };
      }
      if (denyResponse && 'status' in denyResponse) {
        return {
          allowed: false,
          reason,
          ip,
          ...extra,
          status: denyResponse.status,
          code,
          body:
            denyResponse.body && typeof denyResponse.body === 'object'
              ? (denyResponse.body as Record<string, unknown>)
              : { error: denyResponse.body },
        };
      }
      return { allowed: false, reason, ip, ...extra, status, code, body };
    };

    if (reason === 'ip') {
      return base(403, 'GATEKEEPER_DENIED', {
        error: 'Access denied: you must be connected through the strict-proxy network.',
        code: 'GATEKEEPER_DENIED',
        hint: 'Connect your VPN client and retry.',
      });
    }
    if (reason === 'entitlement_missing') {
      return base(401, 'GATEKEEPER_ENTITLEMENT_REQUIRED', {
        error: 'This site requires a StrictProxy plan.',
        code: 'GATEKEEPER_ENTITLEMENT_REQUIRED',
        requiredTier: requiredTier ?? null,
        hint: 'Sign in to the StrictProxy app, fetch /api/v1/entitlement, and send it in the entitlement header.',
      });
    }
    if (reason === 'entitlement_invalid') {
      return base(401, 'GATEKEEPER_ENTITLEMENT_INVALID', {
        error: 'Your StrictProxy entitlement token is invalid or has expired.',
        code: 'GATEKEEPER_ENTITLEMENT_INVALID',
        requiredTier: requiredTier ?? null,
        hint: 'Refresh your entitlement token and retry.',
      });
    }
    return base(403, 'GATEKEEPER_TIER_INSUFFICIENT', {
      error: `This site requires the ${requiredTier} plan.`,
      code: 'GATEKEEPER_TIER_INSUFFICIENT',
      requiredTier: requiredTier ?? null,
      actualTier: actualTier ?? null,
      hint: `Upgrade to ${requiredTier} to access this site.`,
    });
  }

  /**
   * Framework-agnostic authorization check. Works with Express, Fastify, Koa,
   * Next.js, Hono, Deno, Bun, or plain `node:http`.
   */
  async authorize(
    input: AuthInput,
    tierOrOptions?: SubscriptionTier | GatekeeperRouteOptions,
  ): Promise<AuthDecision> {
    const route = normalizeRouteOptions(
      tierOrOptions,
      this.defaultRequiredTier,
      this.denyResponse,
      this.setCookieFromQuery,
    );

    const xff = readHeader(input.headers, 'x-forwarded-for');
    const ip = extractClientIp(input.ip, xff, this.trustForwardedFor, this.trustedProxyHops);

    let ips: Set<string> | null = null;
    let fetchError: string | undefined;
    try {
      ips = await this.getIpSet();
    } catch (err) {
      ips = null;
      fetchError = err instanceof Error ? formatFetchError(err) : String(err);
    }

    // Cooldown-throttled refresh on unknown IP (in case a newly enrolled node just came online).
    if (
      ips &&
      ip &&
      !ips.has(ip) &&
      this.refreshOnUnknownIp &&
      Date.now() - this.lastRefreshAtMs >= this.minRefreshIntervalMs
    ) {
      try {
        ips = await this.getIpSet({ force: true, allowStale: false });
      } catch {
        // Keep the existing verified IP set when a speculative refresh fails.
      }
    }

    if (!ips) {
      if (this.failureClosed) {
        return this.buildDenial('ip', ip, route.requiredTier, undefined, route.denyResponse, fetchError);
      }
      this.log('fleet IP check unavailable; failureMode=open allows the IP through');
    } else if (!ip || !ips.has(ip)) {
      return this.buildDenial('ip', ip, route.requiredTier, undefined, route.denyResponse);
    }

    let user: EntitlementIdentity | null = null;
    let setCookie: string | undefined;

    if (route.requiredTier) {
      const hadTicket = readQueryParam(input.query, this.entitlementQueryParam) !== undefined;
      let keys: Record<string, string> | string;
      try {
        keys = await this.resolveKeys();
      } catch (err) {
        const keyErr = err instanceof Error ? formatFetchError(err) : String(err);
        return this.buildDenial(
          'entitlement_invalid',
          ip,
          route.requiredTier,
          undefined,
          route.denyResponse,
          keyErr,
          hadTicket,
        );
      }
      const found = extractTokenWithSource(
        input.headers,
        input.query,
        this.entitlementHeader,
        this.entitlementQueryParam,
        this.entitlementCookie,
      );
      const token = found?.token;
      const verified = verifyEntitlementToken(token, keys, {
        leewaySeconds: this.entitlementLeewaySeconds,
      });
      if (!verified.ok) {
        const reason: DenialReason =
          verified.reason === 'malformed' && !token ? 'entitlement_missing' : 'entitlement_invalid';
        return this.buildDenial(
          reason,
          ip,
          route.requiredTier,
          undefined,
          route.denyResponse,
          undefined,
          hadTicket,
        );
      }
      if (!tierSatisfies(verified.entitlement!.tier, route.requiredTier)) {
        return this.buildDenial(
          'tier_insufficient',
          ip,
          route.requiredTier,
          verified.entitlement!.tier,
          route.denyResponse,
          undefined,
          hadTicket,
        );
      }
      user = verified.entitlement!;
      if (found?.source === 'query' && route.setCookieFromQuery) {
        const proto = readHeader(input.headers, 'x-forwarded-proto')
          ?.split(',')[0]
          ?.trim()
          .toLowerCase();
        const isHttps = Boolean(input.secure) || proto === 'https';
        setCookie = buildEntitlementCookie(
          this.entitlementCookie,
          found.token,
          user.expiresAt,
          isHttps,
        );
      }
    }

    return { allowed: true, ip, user, ...(setCookie ? { setCookie } : {}) };
  }

  /** Verifies an Express, Fastify, Koa, or Node `IncomingMessage`-like request object. */
  async verify(
    req: ExpressLikeRequest,
    tierOrOptions?: SubscriptionTier | GatekeeperRouteOptions,
  ): Promise<AuthDecision> {
    const headers: Record<string, string | string[] | undefined> = {
      ...requestHeadersFromExpress(req),
    };
    const ensure = (name: string) => {
      if (readHeader(headers, name) === undefined) {
        const v = getHeaderFromExpress(req, name);
        if (v !== undefined) headers[name] = v;
      }
    };
    ensure('x-forwarded-for');
    ensure('x-forwarded-proto');
    ensure('cookie');
    ensure(this.entitlementHeader);

    return this.authorize(
      {
        ip: req.socket?.remoteAddress ?? null,
        headers,
        query: req.query,
        secure: req.secure,
      },
      tierOrOptions,
    );
  }

  /** Verifies a Web Standard `Request` (Next.js App Router, Hono, Deno, Bun, Remix). */
  async verifyRequest(
    request: Request,
    tierOrOptions?: SubscriptionTier | GatekeeperRouteOptions,
    remoteIp?: string | null,
  ): Promise<AuthDecision> {
    const url = new URL(request.url);
    return this.authorize(
      {
        ip: remoteIp ?? null,
        headers: request.headers,
        query: url.searchParams,
        secure: url.protocol === 'https:',
      },
      tierOrOptions,
    );
  }

  /** Fetches and verifies the controller's signed VPN policy bundle (with cache fallback). */
  async getVpnPolicy(opts: { force?: boolean } = {}): Promise<VpnPolicyConfig> {
    if (!opts.force && this.cachedVpnPolicy && this.cachedVpnPolicyExpiresAtMs > Date.now()) {
      return this.cachedVpnPolicy;
    }
    try {
      const url = `${this.controllerBaseUrl}/api/v1/network/vpn-policy`;
      const res = await this.safeFetch(url);
      if (res.ok) {
        const bundle = (await res.json()) as SignedVpnPolicyBundle;
        const keys = await this.resolveKeys();
        const keyPem = this.keyPemFor(keys, bundle.keyId);
        if (keyPem) {
          const payload = {
            version: bundle.version,
            generatedAt: bundle.generatedAt,
            expiresAt: bundle.expiresAt,
            siteId: bundle.siteId,
            policy: bundle.policy,
            fleetIps: bundle.fleetIps,
          };
          if (verifyJson(loadSigningPublicKey(bundle.keyId, keyPem), payload, bundle.signature)) {
            this.cachedVpnPolicy = bundle.policy;
            this.cachedVpnPolicyExpiresAtMs = Date.parse(bundle.expiresAt) || Date.now() + 60_000;
            return bundle.policy;
          }
        }
      }
    } catch (err) {
      this.log('vpn policy fetch failed; using cached/default policy', err);
    }
    return this.cachedVpnPolicy ?? defaultSdkVpnPolicy();
  }

  /**
   * Evaluates an incoming request against the Enterprise VPN Shield policy.
   *
   * Automatically allows verified StrictProxy fleet exit nodes to bypass
   * (when enabled by admin policy) and blocks unauthorized VPNs, Tor, proxies,
   * and datacenter egress with a structured `VPN_DETECTED_ACCESS_DENIED` result
   * (including a branded HTML error page for browser requests).
   */
  async checkVpn(
    input: AuthInput & { asn?: string | null; path?: string; userAgent?: string },
    overrideOpts?: VpnCheckInitOptions,
  ): Promise<VpnCheckResult> {
    const opts = { ...(this.vpnCheckOpts ?? {}), ...(overrideOpts ?? {}) };
    const xff = readHeader(input.headers, 'x-forwarded-for');
    const ip = extractClientIp(input.ip, xff, this.trustForwardedFor, this.trustedProxyHops);

    let fleetIps = new Set<string>();
    try {
      fleetIps = await this.getIpSet();
    } catch (err) {
      this.log('fleet IP list unavailable during VPN check', err);
    }

    const tokenFound = extractTokenWithSource(
      input.headers,
      input.query,
      this.entitlementHeader,
      this.entitlementQueryParam,
      this.entitlementCookie,
    );
    let hasValidOwnEntitlement = false;
    let entitlementTier: string | null = null;
    if (tokenFound?.token) {
      const verified = this.verifyToken(tokenFound.token);
      if (verified.ok && verified.entitlement) {
        hasValidOwnEntitlement = true;
        entitlementTier = verified.entitlement.tier;
      }
    }

    const checkMode = opts.checkMode ?? (this.apiKey ? 'hybrid' : 'local');
    if ((checkMode === 'remote' || checkMode === 'hybrid') && this.apiKey) {
      try {
        this.assertSafeTransport('gatekeeper vpn-check');
        const url = `${this.controllerBaseUrl}/api/v1/gatekeeper/vpn-check`;
        const plainHeaders: Record<string, string | string[] | undefined> = {};
        if (input.headers) {
          if (typeof (input.headers as Headers).forEach === 'function') {
            (input.headers as Headers).forEach((v, k) => {
              plainHeaders[k] = v;
            });
          } else {
            Object.assign(plainHeaders, input.headers);
          }
        }
        const res = await this.safeFetch(url, {
          method: 'POST',
          headers: {
            authorization: `Bearer ${this.apiKey}`,
            'content-type': 'application/json',
          },
          body: JSON.stringify({
            ip,
            headers: plainHeaders,
            hasValidOwnEntitlement,
            entitlementTier,
            asn: input.asn ?? null,
            path: input.path ?? null,
            userAgent: input.userAgent ?? readHeader(input.headers, 'user-agent') ?? null,
          }),
        });
        if (res.ok) {
          const remote = (await res.json()) as Record<string, unknown>;
          const allowed = Boolean(remote.allowed);
          const result: VpnCheckResult = {
            allowed,
            ip: typeof remote.ip === 'string' ? remote.ip : ip,
            isVpn: Boolean(remote.isVpn),
            isOwnVpn: Boolean(remote.isOwnVpn),
            bypassed: Boolean(remote.bypassed),
            verdict: (remote.verdict as VpnCheckResult['verdict']) ?? (allowed ? 'allow' : 'deny_vpn_detected'),
            riskScore: Number(remote.riskScore ?? 0),
            riskLevel: (remote.riskLevel as VpnCheckResult['riskLevel']) ?? 'clean',
            policyMode: (remote.policyMode as VpnCheckResult['policyMode']) ?? 'enforce',
            category: (remote.category as VpnCheckResult['category']) ?? 'clean',
            matchedRule: (remote.matchedRule as VpnCheckResult['matchedRule']) ?? null,
            asn: typeof remote.asn === 'string' ? remote.asn : null,
            provider: typeof remote.provider === 'string' ? remote.provider : null,
            country: typeof remote.country === 'string' ? remote.country : null,
            signals: Array.isArray(remote.signals) ? (remote.signals as VpnCheckResult['signals']) : [],
            status: Number(remote.httpStatus ?? (allowed ? 200 : 403)),
            code: typeof remote.errorCode === 'string' ? remote.errorCode : null,
            title: typeof remote.errorTitle === 'string' ? remote.errorTitle : null,
            message: typeof remote.errorMessage === 'string' ? remote.errorMessage : null,
            redirectUrl: typeof remote.redirectUrl === 'string' ? remote.redirectUrl : null,
            body: !allowed
              ? {
                  error: remote.errorMessage ?? 'VPN Detected — Access Denied',
                  title: remote.errorTitle ?? 'VPN Detected — Access Denied',
                  code: remote.errorCode ?? 'VPN_DETECTED_ACCESS_DENIED',
                  ip: remote.ip ?? ip,
                  riskScore: Number(remote.riskScore ?? 0),
                  riskLevel: remote.riskLevel ?? 'high',
                  category: remote.category ?? 'commercial_vpn',
                }
              : null,
            html: typeof remote.html === 'string' ? remote.html : null,
            source: 'remote',
            evaluatedAt: typeof remote.evaluatedAt === 'string' ? remote.evaluatedAt : new Date().toISOString(),
          };
          if (!result.allowed) opts.onDeny?.(result);
          else if (result.bypassed) opts.onBypass?.(result);
          return result;
        }
      } catch (err) {
        if (checkMode === 'remote') {
          this.log('remote vpn-check failed', err);
          if (this.failureClosed) {
            const policy = await this.getVpnPolicy();
            const failed = evaluateLocalVpnShield({ ip, headers: input.headers, fleetIps, policy, opts, hasValidOwnEntitlement, asn: input.asn });
            return failed;
          }
        }
      }
    }

    const policy = await this.getVpnPolicy();
    const localResult = evaluateLocalVpnShield({
      ip,
      headers: input.headers,
      fleetIps,
      policy,
      opts,
      hasValidOwnEntitlement,
      asn: input.asn,
    });
    const finalResult: VpnCheckResult = {
      ...localResult,
      source: checkMode === 'hybrid' && this.apiKey ? 'hybrid' : 'local',
    };
    if (!finalResult.allowed) opts.onDeny?.(finalResult);
    else if (finalResult.bypassed) opts.onBypass?.(finalResult);
    return finalResult;
  }

  /**
   * Express / Connect middleware that enforces the Enterprise VPN Shield check.
   *
   * - Allows normal residential users and verified StrictProxy VPN exit nodes.
   * - Routes unauthorized VPN/proxy/Tor traffic to a branded HTML error page
   *   (`VPN Detected — Access Denied`) for browser requests, structured `403`
   *   JSON for API requests, or a 302 redirect when configured by admin.
   */
  enforceVpn(overrideOpts?: VpnCheckInitOptions): ExpressLikeMiddleware {
    return (req: ExpressLikeRequest, res: ExpressLikeResponse, next: ExpressLikeNext): void => {
      const headers: Record<string, string | string[] | undefined> = {
        ...requestHeadersFromExpress(req),
      };
      const reqAny = req as ExpressLikeRequest & { path?: string; url?: string };
      void this.checkVpn(
        {
          ip: req.socket?.remoteAddress ?? null,
          headers,
          query: req.query,
          secure: req.secure,
          path: reqAny.path ?? reqAny.url,
          userAgent: readHeader(headers, 'user-agent'),
        },
        overrideOpts,
      )
        .then((result) => {
          res.setHeader?.('X-StrictProxy-VPN-Verdict', result.verdict);
          res.setHeader?.('X-StrictProxy-VPN-Risk', String(result.riskScore));
          if (result.allowed) {
            (req as ExpressLikeRequest & { strictProxyVpn?: VpnCheckResult }).strictProxyVpn = result;
            next();
            return;
          }
          if (result.redirectUrl) {
            res.redirect(302, result.redirectUrl);
            return;
          }
          const accept = (readHeader(headers, 'accept') ?? '').toLowerCase();
          const wantsHtml = accept.includes('text/html') && Boolean(result.html);
          if (wantsHtml && result.html) {
            if (typeof res.setHeader === 'function') {
              res.setHeader('Content-Type', 'text/html; charset=utf-8');
            }
            const statusResp = res.status(result.status);
            if (typeof statusResp.type === 'function') {
              statusResp.type('html').send(result.html);
              return;
            }
            if (typeof statusResp.send === 'function') {
              statusResp.send(result.html);
              return;
            }
          }
          res.status(result.status).json(result.body);
        })
        .catch(next);
    };
  }

  /**
   * Express / Connect middleware.
   *
   * Usage:
   * - `app.use(gk.auth())` — protect all routes with the default tier from `init()`.
   * - `app.get('/pro', gk.auth('pro'), handler)` — require a specific tier on one route.
   */
  auth(tierOrOptions?: SubscriptionTier | GatekeeperRouteOptions): ExpressLikeMiddleware {
    return (req: ExpressLikeRequest, res: ExpressLikeResponse, next: ExpressLikeNext): void => {
      const runAuth = () => {
        void this.verify(req, tierOrOptions)
          .then((decision) => {
            if (!decision.allowed) {
              if (decision.redirectUrl) {
                res.redirect(302, decision.redirectUrl);
                return;
              }
              const custom =
                typeof tierOrOptions === 'object' && tierOrOptions?.denyResponse && 'status' in tierOrOptions.denyResponse
                  ? tierOrOptions.denyResponse
                  : this.denyResponse && 'status' in this.denyResponse
                    ? this.denyResponse
                    : undefined;
              res.status(decision.status).json(custom ? custom.body : decision.body);
              return;
            }
            if (decision.setCookie) {
              appendSetCookie(res, decision.setCookie);
            }
            if (decision.user) {
              req.strictProxy = decision.user;
            }
            next();
          })
          .catch(next);
      };

      if (this.vpnCheckOpts?.enforceInAuth) {
        this.enforceVpn(this.vpnCheckOpts)(req, res, (err) => {
          if (err) {
            next(err);
            return;
          }
          runAuth();
        });
        return;
      }
      runAuth();
    };
  }
}

/**
 * Legacy helper kept for full backwards compatibility. Equivalent to:
 * `Gatekeeper.init(options).auth()`.
 */
export function createGatekeeperMiddleware(options: GatekeeperOptions): ExpressLikeMiddleware {
  return Gatekeeper.init(options).auth();
}
