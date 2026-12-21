/**
 * Enterprise VPN Check & StrictProxy Bypass service.
 *
 * Unifies:
 *  - Operator-managed policy config (stored in `platform_settings` with
 *    external threat-intel API keys encrypted via AES-256-GCM).
 *  - Explicit allow/bypass/deny rules (`vpn_policy_rules`).
 *  - Per-site policy overrides (`vpn.site.<siteId>`).
 *  - Optional server-side threat intelligence provider queries (IPQualityScore,
 *    AbuseIPDB, ProxyCheck.io, IPHub, or custom HTTPS endpoint) with SSRF
 *    protection, strict timeouts, and TTL caching.
 *  - Ed25519 signing of policy bundles for offline SDK enforcement.
 *  - Enforcement telemetry recording (`vpn_check_events`).
 */
import { createPublicKey, randomUUID } from 'node:crypto';
import { desc, eq, inArray } from 'drizzle-orm';
import {
  VPN_POLICY_MODES,
  VPN_RULE_ACTIONS,
  VPN_TRAFFIC_CATEGORIES,
  defaultVpnPolicy,
  evaluateVpnPolicy,
  isPublicIpAddress,
  loadSigningPrivateKey,
  normalizeAsn,
  normalizeIpAddress,
  parseCidr,
  signJson,
  type SignedVpnPolicyPayload,
  type SignedVpnPolicyResponse,
  type VpnCheckEvaluation,
  type VpnCheckEventRecord,
  type VpnPolicyConfig,
  type VpnPolicyMode,
  type VpnPolicyRule,
  type VpnProviderIntelResult,
  type VpnRuleAction,
  type VpnRuleType,
  type VpnSitePolicyOverride,
  type VpnTrafficCategory,
} from '@strict-proxy/types';
import type { Db } from '../db/client.js';
import type { ControllerConfig } from '../env.js';
import { nodes, vpnCheckEvents, vpnPolicyRules } from '../db/schema.js';
import { getSetting, setSetting } from './settings.js';

export const VPN_POLICY_SETTING_KEY = 'vpn.policy.v1';
export const VPN_SITE_SETTING_PREFIX = 'vpn.site.';

export const VPN_SECRET_KEYS = {
  ipqs: 'vpn.provider.ipqs_api_key',
  abuseIpDb: 'vpn.provider.abuseipdb_api_key',
  proxyCheck: 'vpn.provider.proxycheck_api_key',
  ipHub: 'vpn.provider.iphub_api_key',
  customToken: 'vpn.provider.custom_intel_token',
} as const;

/** In-memory intel cache to protect provider quotas and keep p99 low. */
interface IntelCacheEntry {
  expiresAtMs: number;
  results: VpnProviderIntelResult[];
}
const intelCache = new Map<string, IntelCacheEntry>();
const INTEL_CACHE_MAX = 4096;

export interface VpnPolicyPatchInput {
  mode?: VpnPolicyMode;
  allowOwnVpnBypass?: boolean;
  requireEntitlementForOwnVpn?: boolean;
  riskThreshold?: number;
  categoryActions?: Partial<Record<VpnTrafficCategory, VpnRuleAction>>;
  headerInspection?: Partial<VpnPolicyConfig['headerInspection']>;
  failMode?: 'closed' | 'open';
  denyResponse?: Partial<VpnPolicyConfig['denyResponse']>;
  providers?: {
    enabled?: boolean;
    customIntelUrl?: string | null;
    timeoutMs?: number;
    cacheTtlSeconds?: number;
    ipqsApiKey?: string;
    abuseIpDbApiKey?: string;
    proxyCheckApiKey?: string;
    ipHubApiKey?: string;
    customIntelToken?: string;
  };
}

export interface VpnRuleCreateInput {
  type: VpnRuleType;
  value: string;
  action: 'bypass' | 'allow' | 'deny';
  label: string;
  enabled?: boolean;
}

export interface VpnProviderSecrets {
  ipqsApiKey: string | null;
  abuseIpDbApiKey: string | null;
  proxyCheckApiKey: string | null;
  ipHubApiKey: string | null;
  customIntelToken: string | null;
}

/** Validates an external custom threat-intel URL to block SSRF targets. */
export function validateCustomIntelUrl(raw: string | null | undefined): string | null {
  if (raw === null || raw === undefined || raw.trim() === '') return null;
  let parsed: URL;
  try {
    parsed = new URL(raw.trim());
  } catch {
    throw new Error('customIntelUrl must be a valid URL');
  }
  if (parsed.protocol !== 'https:') {
    throw new Error('customIntelUrl must use https://');
  }
  const host = parsed.hostname.toLowerCase();
  if (host === 'localhost' || host === '::1' || host.endsWith('.local') || host.endsWith('.internal')) {
    throw new Error('customIntelUrl cannot target loopback or internal hosts');
  }
  const normalizedIp = normalizeIpAddress(host);
  if (normalizedIp && !isPublicIpAddress(normalizedIp)) {
    throw new Error('customIntelUrl cannot target private or metadata IP addresses');
  }
  return parsed.toString();
}

export function normalizeVpnRuleInput(body: unknown): VpnRuleCreateInput {
  const obj = body && typeof body === 'object' ? (body as Record<string, unknown>) : {};
  const type = String(obj.type ?? '').trim().toLowerCase() as VpnRuleType;
  if (!['ip', 'cidr', 'asn', 'country'].includes(type)) {
    throw new Error('type must be ip, cidr, asn, or country');
  }
  const action = String(obj.action ?? '').trim().toLowerCase() as 'bypass' | 'allow' | 'deny';
  if (!['bypass', 'allow', 'deny'].includes(action)) {
    throw new Error('action must be bypass, allow, or deny');
  }
  const rawValue = typeof obj.value === 'string' ? obj.value.trim() : '';
  if (!rawValue) throw new Error('value is required');
  let value = rawValue;
  if (type === 'ip') {
    const norm = normalizeIpAddress(rawValue);
    if (!norm) throw new Error('value must be a valid IPv4 or IPv6 address');
    value = norm;
  } else if (type === 'cidr') {
    const parsed = parseCidr(rawValue);
    if (!parsed) throw new Error('value must be a valid CIDR block (e.g. 203.0.113.0/24)');
    value = parsed.raw;
  } else if (type === 'asn') {
    const norm = normalizeAsn(rawValue);
    if (!norm) throw new Error('value must be a valid ASN (e.g. AS16509 or 16509)');
    value = norm;
  } else if (type === 'country') {
    const cc = rawValue.toUpperCase();
    if (!/^[A-Z]{2}$/.test(cc)) throw new Error('value must be a 2-letter ISO country code');
    value = cc;
  }
  const label = typeof obj.label === 'string' ? obj.label.trim().slice(0, 80) : '';
  const enabled = obj.enabled === undefined ? true : Boolean(obj.enabled);
  return { type, value, action, label, enabled };
}

export function applyPolicyPatch(
  current: VpnPolicyConfig,
  rawBody: unknown,
  updatedBy: string | null,
): VpnPolicyConfig {
  const body = (rawBody && typeof rawBody === 'object' ? rawBody : {}) as VpnPolicyPatchInput;
  const next: VpnPolicyConfig = {
    ...current,
    categoryActions: { ...current.categoryActions },
    headerInspection: { ...current.headerInspection },
    denyResponse: { ...current.denyResponse },
    providers: { ...current.providers },
    rules: [...current.rules],
    version: current.version + 1,
    updatedAt: new Date().toISOString(),
    updatedBy,
  };

  if (body.mode !== undefined) {
    if (!VPN_POLICY_MODES.includes(body.mode)) {
      throw new Error(`mode must be one of: ${VPN_POLICY_MODES.join(', ')}`);
    }
    next.mode = body.mode;
  }
  if (body.allowOwnVpnBypass !== undefined) {
    next.allowOwnVpnBypass = Boolean(body.allowOwnVpnBypass);
  }
  if (body.requireEntitlementForOwnVpn !== undefined) {
    next.requireEntitlementForOwnVpn = Boolean(body.requireEntitlementForOwnVpn);
  }
  if (body.riskThreshold !== undefined) {
    const t = Number(body.riskThreshold);
    if (!Number.isFinite(t) || t < 0 || t > 100) {
      throw new Error('riskThreshold must be between 0 and 100');
    }
    next.riskThreshold = Math.round(t);
  }
  if (body.failMode !== undefined) {
    if (body.failMode !== 'closed' && body.failMode !== 'open') {
      throw new Error('failMode must be closed or open');
    }
    next.failMode = body.failMode;
  }
  if (body.categoryActions && typeof body.categoryActions === 'object') {
    for (const cat of VPN_TRAFFIC_CATEGORIES) {
      const action = body.categoryActions[cat];
      if (action === undefined) continue;
      if (!VPN_RULE_ACTIONS.includes(action)) {
        throw new Error(`invalid action "${action}" for category "${cat}"`);
      }
      next.categoryActions[cat] = action;
    }
  }
  if (body.headerInspection && typeof body.headerInspection === 'object') {
    const hi = body.headerInspection;
    if (hi.enabled !== undefined) next.headerInspection.enabled = Boolean(hi.enabled);
    if (hi.flagProxyHeaders !== undefined) next.headerInspection.flagProxyHeaders = Boolean(hi.flagProxyHeaders);
    if (hi.flagMultiHopXff !== undefined) next.headerInspection.flagMultiHopXff = Boolean(hi.flagMultiHopXff);
    if (hi.maxTrustedXffHops !== undefined) {
      const h = Number(hi.maxTrustedXffHops);
      if (!Number.isFinite(h) || h < 1 || h > 10) {
        throw new Error('maxTrustedXffHops must be between 1 and 10');
      }
      next.headerInspection.maxTrustedXffHops = Math.round(h);
    }
    if (hi.flagGeoMismatch !== undefined) next.headerInspection.flagGeoMismatch = Boolean(hi.flagGeoMismatch);
    if (hi.flagTimezoneMismatch !== undefined) next.headerInspection.flagTimezoneMismatch = Boolean(hi.flagTimezoneMismatch);
  }
  if (body.denyResponse && typeof body.denyResponse === 'object') {
    const dr = body.denyResponse;
    if (dr.status !== undefined) {
      const s = Number(dr.status);
      if (!Number.isInteger(s) || s < 400 || s > 451) {
        throw new Error('denyResponse.status must be an HTTP 4xx status code');
      }
      next.denyResponse.status = s;
    }
    if (dr.code !== undefined) {
      const c = String(dr.code).trim().toUpperCase();
      if (!/^[A-Z0-9_]{3,64}$/.test(c)) {
        throw new Error('denyResponse.code must be 3-64 uppercase letters, numbers, or underscores');
      }
      next.denyResponse.code = c;
    }
    if (dr.title !== undefined) {
      const title = String(dr.title).trim();
      if (!title || title.length > 120) throw new Error('denyResponse.title must be 1-120 characters');
      next.denyResponse.title = title;
    }
    if (dr.message !== undefined) {
      const msg = String(dr.message).trim();
      if (!msg || msg.length > 600) throw new Error('denyResponse.message must be 1-600 characters');
      next.denyResponse.message = msg;
    }
    if (dr.supportUrl !== undefined) {
      if (dr.supportUrl === null || dr.supportUrl === '') {
        next.denyResponse.supportUrl = null;
      } else {
        const u = new URL(String(dr.supportUrl));
        if (u.protocol !== 'https:' && u.protocol !== 'http:') {
          throw new Error('denyResponse.supportUrl must use http(s)');
        }
        next.denyResponse.supportUrl = u.toString();
      }
    }
    if (dr.redirectUrl !== undefined) {
      if (dr.redirectUrl === null || dr.redirectUrl === '') {
        next.denyResponse.redirectUrl = null;
      } else {
        const raw = String(dr.redirectUrl).trim();
        if (raw.startsWith('/')) {
          if (raw.startsWith('//')) throw new Error('redirectUrl cannot be protocol-relative');
          next.denyResponse.redirectUrl = raw;
        } else {
          const u = new URL(raw);
          if (u.protocol !== 'https:' && u.protocol !== 'http:') {
            throw new Error('denyResponse.redirectUrl must use http(s) or a relative path');
          }
          next.denyResponse.redirectUrl = u.toString();
        }
      }
    }
    if (dr.renderHtml !== undefined) {
      next.denyResponse.renderHtml = Boolean(dr.renderHtml);
    }
  }
  if (body.providers && typeof body.providers === 'object') {
    const p = body.providers;
    if (p.enabled !== undefined) next.providers.enabled = Boolean(p.enabled);
    if (p.customIntelUrl !== undefined) {
      next.providers.customIntelUrl = validateCustomIntelUrl(p.customIntelUrl);
    }
    if (p.timeoutMs !== undefined) {
      const ms = Number(p.timeoutMs);
      if (!Number.isFinite(ms) || ms < 500 || ms > 10000) {
        throw new Error('providers.timeoutMs must be between 500 and 10000');
      }
      next.providers.timeoutMs = Math.round(ms);
    }
    if (p.cacheTtlSeconds !== undefined) {
      const ttl = Number(p.cacheTtlSeconds);
      if (!Number.isFinite(ttl) || ttl < 30 || ttl > 86400) {
        throw new Error('providers.cacheTtlSeconds must be between 30 and 86400');
      }
      next.providers.cacheTtlSeconds = Math.round(ttl);
    }
  }
  return next;
}

export function normalizeSiteOverride(siteId: string, body: unknown): VpnSitePolicyOverride {
  const obj = body && typeof body === 'object' ? (body as Record<string, unknown>) : {};
  const override: VpnSitePolicyOverride = {
    siteId,
    enabled: Boolean(obj.enabled),
    updatedAt: new Date().toISOString(),
  };
  if (obj.mode !== undefined && obj.mode !== null && obj.mode !== '') {
    if (!VPN_POLICY_MODES.includes(obj.mode as VpnPolicyMode)) {
      throw new Error(`mode must be one of: ${VPN_POLICY_MODES.join(', ')}`);
    }
    override.mode = obj.mode as VpnPolicyMode;
  }
  if (typeof obj.allowOwnVpnBypass === 'boolean') {
    override.allowOwnVpnBypass = obj.allowOwnVpnBypass;
  }
  if (typeof obj.requireEntitlementForOwnVpn === 'boolean') {
    override.requireEntitlementForOwnVpn = obj.requireEntitlementForOwnVpn;
  }
  if (obj.riskThreshold !== undefined && obj.riskThreshold !== null && obj.riskThreshold !== '') {
    const t = Number(obj.riskThreshold);
    if (!Number.isFinite(t) || t < 0 || t > 100) {
      throw new Error('riskThreshold must be between 0 and 100');
    }
    override.riskThreshold = Math.round(t);
  }
  if (obj.categoryActions && typeof obj.categoryActions === 'object') {
    const ca: Partial<Record<VpnTrafficCategory, VpnRuleAction>> = {};
    for (const cat of VPN_TRAFFIC_CATEGORIES) {
      const v = (obj.categoryActions as Record<string, unknown>)[cat];
      if (v === undefined || v === null || v === '') continue;
      if (!VPN_RULE_ACTIONS.includes(v as VpnRuleAction)) {
        throw new Error(`invalid action "${String(v)}" for "${cat}"`);
      }
      ca[cat] = v as VpnRuleAction;
    }
    if (Object.keys(ca).length > 0) override.categoryActions = ca;
  }
  if (typeof obj.denyTitle === 'string') override.denyTitle = obj.denyTitle.trim().slice(0, 120) || null;
  if (typeof obj.denyMessage === 'string') override.denyMessage = obj.denyMessage.trim().slice(0, 600) || null;
  if (obj.redirectUrl === null || obj.redirectUrl === '') {
    override.redirectUrl = null;
  } else if (typeof obj.redirectUrl === 'string') {
    const raw = obj.redirectUrl.trim();
    if (raw.startsWith('/')) {
      if (raw.startsWith('//')) throw new Error('redirectUrl cannot be protocol-relative');
      override.redirectUrl = raw;
    } else {
      const u = new URL(raw);
      if (u.protocol !== 'https:' && u.protocol !== 'http:') {
        throw new Error('redirectUrl must use http(s) or relative path');
      }
      override.redirectUrl = u.toString();
    }
  }
  return override;
}

/**
 * Calls configured external threat-intelligence providers in parallel (bounded
 * by timeout and cached by IP) to augment the built-in enterprise database.
 */
export async function lookupExternalVpnIntel(
  ip: string,
  policy: VpnPolicyConfig,
  secrets: VpnProviderSecrets,
  fetchImpl: typeof fetch = fetch,
): Promise<VpnProviderIntelResult[]> {
  if (!policy.providers.enabled || !isPublicIpAddress(ip)) return [];

  const cached = intelCache.get(ip);
  if (cached && cached.expiresAtMs > Date.now()) {
    return cached.results;
  }

  const tasks: Array<Promise<VpnProviderIntelResult>> = [];
  const timeoutMs = Math.max(500, Math.min(10000, policy.providers.timeoutMs || 2500));

  const fetchJson = async (url: string, headers: Record<string, string> = {}) => {
    const res = await fetchImpl(url, {
      headers: { Accept: 'application/json', ...headers },
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return (await res.json()) as Record<string, unknown>;
  };

  if (secrets.ipqsApiKey) {
    tasks.push(
      (async () => {
        try {
          const url = `https://ipqualityscore.com/api/json/ip/${encodeURIComponent(secrets.ipqsApiKey!)}/${encodeURIComponent(ip)}?strictness=1&allow_public_access_points=true`;
          const d = await fetchJson(url);
          return {
            provider: 'IPQualityScore',
            isVpn: Boolean(d.vpn || d.active_vpn),
            isProxy: Boolean(d.proxy),
            isTor: Boolean(d.tor || d.active_tor),
            isDatacenter: Boolean(d.is_crawler || d.bot_status),
            fraudScore: Number(d.fraud_score ?? 0),
            asn: d.ASN ? `AS${String(d.ASN)}` : null,
            org: typeof d.organization === 'string' ? d.organization : null,
            country: typeof d.country_code === 'string' ? d.country_code : null,
          };
        } catch (err) {
          return {
            provider: 'IPQualityScore',
            isVpn: false,
            isProxy: false,
            isTor: false,
            isDatacenter: false,
            fraudScore: 0,
            error: err instanceof Error ? err.message : String(err),
          };
        }
      })(),
    );
  }

  if (secrets.proxyCheckApiKey) {
    tasks.push(
      (async () => {
        try {
          const url = `https://proxycheck.io/v2/${encodeURIComponent(ip)}?key=${encodeURIComponent(secrets.proxyCheckApiKey!)}&vpn=1&asn=1&risk=1`;
          const d = await fetchJson(url);
          const entry = (d[ip] ?? {}) as Record<string, unknown>;
          const type = String(entry.type ?? '').toLowerCase();
          return {
            provider: 'ProxyCheck',
            isVpn: type === 'vpn' || entry.proxy === 'yes',
            isProxy: entry.proxy === 'yes',
            isTor: type === 'tor',
            isDatacenter: type === 'hosting',
            fraudScore: Number(entry.risk ?? 0),
            asn: typeof entry.asn === 'string' ? entry.asn : null,
            org: typeof entry.provider === 'string' ? entry.provider : null,
            country: typeof entry.isocode === 'string' ? entry.isocode : null,
          };
        } catch (err) {
          return {
            provider: 'ProxyCheck',
            isVpn: false,
            isProxy: false,
            isTor: false,
            isDatacenter: false,
            fraudScore: 0,
            error: err instanceof Error ? err.message : String(err),
          };
        }
      })(),
    );
  }

  if (secrets.abuseIpDbApiKey) {
    tasks.push(
      (async () => {
        try {
          const url = `https://api.abuseipdb.com/api/v2/check?ipAddress=${encodeURIComponent(ip)}&maxAgeInDays=90`;
          const d = await fetchJson(url, { Key: secrets.abuseIpDbApiKey! });
          const data = (d.data ?? {}) as Record<string, unknown>;
          const score = Number(data.abuseConfidenceScore ?? 0);
          const usage = String(data.usageType ?? '').toLowerCase();
          return {
            provider: 'AbuseIPDB',
            isVpn: usage.includes('vpn') || Boolean(data.isTor),
            isProxy: usage.includes('proxy') || score >= 60,
            isTor: Boolean(data.isTor),
            isDatacenter: usage.includes('data center') || usage.includes('web hosting'),
            fraudScore: score,
            org: typeof data.isp === 'string' ? data.isp : null,
            country: typeof data.countryCode === 'string' ? data.countryCode : null,
          };
        } catch (err) {
          return {
            provider: 'AbuseIPDB',
            isVpn: false,
            isProxy: false,
            isTor: false,
            isDatacenter: false,
            fraudScore: 0,
            error: err instanceof Error ? err.message : String(err),
          };
        }
      })(),
    );
  }

  if (secrets.ipHubApiKey) {
    tasks.push(
      (async () => {
        try {
          const url = `https://v2.api.iphub.info/ip/${encodeURIComponent(ip)}`;
          const d = await fetchJson(url, { 'X-Key': secrets.ipHubApiKey! });
          const block = Number(d.block ?? 0);
          return {
            provider: 'IPHub',
            isVpn: block === 1,
            isProxy: block === 1,
            isTor: false,
            isDatacenter: block === 1 || block === 2,
            fraudScore: block === 1 ? 88 : block === 2 ? 55 : 0,
            asn: d.asn ? `AS${String(d.asn)}` : null,
            org: typeof d.isp === 'string' ? d.isp : null,
            country: typeof d.countryCode === 'string' ? d.countryCode : null,
          };
        } catch (err) {
          return {
            provider: 'IPHub',
            isVpn: false,
            isProxy: false,
            isTor: false,
            isDatacenter: false,
            fraudScore: 0,
            error: err instanceof Error ? err.message : String(err),
          };
        }
      })(),
    );
  }

  if (policy.providers.customIntelUrl) {
    tasks.push(
      (async () => {
        try {
          const safeBase = validateCustomIntelUrl(policy.providers.customIntelUrl);
          if (!safeBase) throw new Error('invalid customIntelUrl');
          const url = new URL(safeBase);
          url.searchParams.set('ip', ip);
          const headers: Record<string, string> = {};
          if (secrets.customIntelToken) headers.Authorization = `Bearer ${secrets.customIntelToken}`;
          const d = await fetchJson(url.toString(), headers);
          return {
            provider: 'CustomIntel',
            isVpn: Boolean(d.isVpn ?? d.vpn),
            isProxy: Boolean(d.isProxy ?? d.proxy),
            isTor: Boolean(d.isTor ?? d.tor),
            isDatacenter: Boolean(d.isDatacenter ?? d.hosting),
            fraudScore: Number(d.riskScore ?? d.fraudScore ?? 0),
            asn: typeof d.asn === 'string' ? d.asn : null,
            org: typeof d.org === 'string' ? d.org : null,
            country: typeof d.country === 'string' ? d.country : null,
          };
        } catch (err) {
          return {
            provider: 'CustomIntel',
            isVpn: false,
            isProxy: false,
            isTor: false,
            isDatacenter: false,
            fraudScore: 0,
            error: err instanceof Error ? err.message : String(err),
          };
        }
      })(),
    );
  }

  if (tasks.length === 0) return [];
  const results = await Promise.all(tasks);
  if (intelCache.size >= INTEL_CACHE_MAX) {
    const oldestKey = intelCache.keys().next().value;
    if (oldestKey) intelCache.delete(oldestKey);
  }
  intelCache.set(ip, {
    expiresAtMs: Date.now() + (policy.providers.cacheTtlSeconds || 300) * 1000,
    results,
  });
  return results;
}

/** Signs a policy bundle using the controller's Ed25519 private key. */
export function signVpnPolicyBundle(
  cfg: ControllerConfig,
  policy: VpnPolicyConfig,
  fleetIps: string[],
  siteId: string | null = null,
  ttlSeconds = 300,
): SignedVpnPolicyResponse {
  const generatedAt = new Date().toISOString();
  const expiresAt = new Date(Date.now() + ttlSeconds * 1000).toISOString();
  const payload: SignedVpnPolicyPayload = {
    version: policy.version,
    generatedAt,
    expiresAt,
    siteId,
    policy,
    fleetIps: [...fleetIps].sort(),
  };
  const signature = signJson(loadSigningPrivateKey(cfg.signingPrivateKeyPem), payload);
  return {
    ...payload,
    keyId: cfg.signingKeyId,
    algorithm: 'Ed25519',
    signature,
  };
}

export function signingPublicKeyPemOf(cfg: ControllerConfig): string {
  return createPublicKey(loadSigningPrivateKey(cfg.signingPrivateKeyPem))
    .export({ type: 'spki', format: 'pem' })
    .toString();
}

/** Storage abstraction so preview mode and Postgres production share identical route logic. */
export interface VpnCheckStore {
  getFleetIps(): Promise<string[]>;
  getPolicy(): Promise<VpnPolicyConfig>;
  savePolicy(policy: VpnPolicyConfig, updatedBy: string | null): Promise<VpnPolicyConfig>;
  listRules(): Promise<VpnPolicyRule[]>;
  addRule(input: VpnRuleCreateInput, createdBy: string | null): Promise<VpnPolicyRule>;
  deleteRule(id: string): Promise<boolean>;
  getSiteOverride(siteId: string): Promise<VpnSitePolicyOverride | null>;
  saveSiteOverride(override: VpnSitePolicyOverride, updatedBy: string | null): Promise<VpnSitePolicyOverride>;
  getProviderSecrets(): Promise<VpnProviderSecrets>;
  setProviderSecret(provider: keyof typeof VPN_SECRET_KEYS, value: string, updatedBy: string | null): Promise<void>;
  recordEvent(event: Omit<VpnCheckEventRecord, 'id' | 'createdAt'>): Promise<VpnCheckEventRecord>;
  listEvents(opts?: { verdict?: string; siteKeyId?: string; ip?: string; limit?: number }): Promise<VpnCheckEventRecord[]>;
  getStats(): Promise<{
    totalChecks: number;
    blockedCount: number;
    ownVpnBypassCount: number;
    monitorFlaggedCount: number;
    allowedCleanCount: number;
    avgRiskScore: number;
  }>;
}

export function summarizeEvents(events: VpnCheckEventRecord[]) {
  const totalChecks = events.length;
  let blockedCount = 0;
  let ownVpnBypassCount = 0;
  let monitorFlaggedCount = 0;
  let allowedCleanCount = 0;
  let riskSum = 0;
  for (const ev of events) {
    riskSum += ev.riskScore;
    if (ev.verdict === 'deny_vpn_detected') blockedCount += 1;
    else if (ev.verdict === 'bypass_own_vpn') ownVpnBypassCount += 1;
    else if (ev.verdict === 'monitor_flagged') monitorFlaggedCount += 1;
    else allowedCleanCount += 1;
  }
  return {
    totalChecks,
    blockedCount,
    ownVpnBypassCount,
    monitorFlaggedCount,
    allowedCleanCount,
    avgRiskScore: totalChecks > 0 ? Math.round(riskSum / totalChecks) : 0,
  };
}

/** Real PostgreSQL / Drizzle implementation of `VpnCheckStore`. */
export function createDbVpnCheckStore(db: Db, cfg: ControllerConfig): VpnCheckStore {
  const loadSecrets = async (): Promise<VpnProviderSecrets> => {
    const safeGet = async (key: string) => {
      try {
        return await getSetting(db, cfg, key, { revealSecrets: true });
      } catch {
        return null;
      }
    };
    const [ipqsApiKey, abuseIpDbApiKey, proxyCheckApiKey, ipHubApiKey, customIntelToken] =
      await Promise.all([
        safeGet(VPN_SECRET_KEYS.ipqs),
        safeGet(VPN_SECRET_KEYS.abuseIpDb),
        safeGet(VPN_SECRET_KEYS.proxyCheck),
        safeGet(VPN_SECRET_KEYS.ipHub),
        safeGet(VPN_SECRET_KEYS.customToken),
      ]);
    return {
      ipqsApiKey: ipqsApiKey || process.env.IPQS_API_KEY || null,
      abuseIpDbApiKey: abuseIpDbApiKey || process.env.ABUSEIPDB_API_KEY || null,
      proxyCheckApiKey: proxyCheckApiKey || process.env.PROXYCHECK_API_KEY || null,
      ipHubApiKey: ipHubApiKey || process.env.IPHUB_API_KEY || null,
      customIntelToken: customIntelToken || process.env.VPN_CUSTOM_INTEL_TOKEN || null,
    };
  };

  const listRules = async (): Promise<VpnPolicyRule[]> => {
    const rows = await db.select().from(vpnPolicyRules).orderBy(desc(vpnPolicyRules.createdAt));
    return rows.map((r) => ({
      id: r.id,
      type: r.type as VpnRuleType,
      value: r.value,
      action: r.action as 'bypass' | 'allow' | 'deny',
      label: r.label,
      enabled: r.enabled,
      createdAt: r.createdAt.toISOString(),
    }));
  };

  const listEvents = async (opts: { verdict?: string; siteKeyId?: string; ip?: string; limit?: number } = {}) => {
    const limit = Math.max(1, Math.min(200, opts.limit ?? 50));
    const rows = await db
      .select()
      .from(vpnCheckEvents)
      .orderBy(desc(vpnCheckEvents.createdAt))
      .limit(limit * 2);
    return rows
      .filter((r) => {
        if (opts.verdict && r.verdict !== opts.verdict) return false;
        if (opts.siteKeyId && r.siteKeyId !== opts.siteKeyId) return false;
        if (opts.ip && (!r.clientIp || !r.clientIp.includes(opts.ip))) return false;
        return true;
      })
      .slice(0, limit)
      .map((r) => ({
        id: r.id,
        siteKeyId: r.siteKeyId,
        siteName: r.siteName,
        clientIp: r.clientIp,
        verdict: r.verdict as VpnCheckEvaluation['verdict'],
        allowed: r.allowed,
        isVpn: r.isVpn,
        isOwnVpn: r.isOwnVpn,
        bypassed: r.bypassed,
        riskScore: r.riskScore,
        riskLevel: r.riskLevel as VpnCheckEvaluation['riskLevel'],
        category: r.category,
        policyMode: r.policyMode as VpnPolicyMode,
        asn: r.asn,
        country: r.country,
        signals: (r.signals ?? []) as unknown as VpnCheckEventRecord['signals'],
        requestPath: r.requestPath,
        userAgent: r.userAgent,
        createdAt: r.createdAt.toISOString(),
      }));
  };

  return {
    async getFleetIps() {
      const rows = await db
        .select({ publicIp: nodes.publicIp })
        .from(nodes)
        .where(inArray(nodes.status, ['online', 'degraded']));
      return rows.map((r) => r.publicIp).sort();
    },

    async getPolicy() {
      const raw = await getSetting(db, cfg, VPN_POLICY_SETTING_KEY);
      const base = defaultVpnPolicy();
      let merged: VpnPolicyConfig = base;
      if (raw) {
        try {
          const parsed = JSON.parse(raw) as Partial<VpnPolicyConfig>;
          merged = {
            ...base,
            ...parsed,
            categoryActions: { ...base.categoryActions, ...(parsed.categoryActions ?? {}) },
            headerInspection: { ...base.headerInspection, ...(parsed.headerInspection ?? {}) },
            denyResponse: { ...base.denyResponse, ...(parsed.denyResponse ?? {}) },
            providers: { ...base.providers, ...(parsed.providers ?? {}) },
          };
        } catch {
          merged = base;
        }
      }
      const [rules, secrets] = await Promise.all([listRules(), loadSecrets()]);
      merged.rules = rules;
      merged.providers = {
        ...merged.providers,
        ipqsConfigured: Boolean(secrets.ipqsApiKey),
        abuseIpDbConfigured: Boolean(secrets.abuseIpDbApiKey),
        proxyCheckConfigured: Boolean(secrets.proxyCheckApiKey),
        ipHubConfigured: Boolean(secrets.ipHubApiKey),
      };
      return merged;
    },

    async savePolicy(policy, updatedBy) {
      const toStore = { ...policy, rules: [] };
      await setSetting(
        db,
        cfg,
        { key: VPN_POLICY_SETTING_KEY, value: JSON.stringify(toStore), secret: false },
        updatedBy ?? undefined,
      );
      return this.getPolicy();
    },

    listRules,

    async addRule(input, createdBy) {
      const [row] = await db
        .insert(vpnPolicyRules)
        .values({
          type: input.type,
          value: input.value,
          action: input.action,
          label: input.label,
          enabled: input.enabled ?? true,
          createdBy,
        })
        .returning();
      return {
        id: row!.id,
        type: row!.type as VpnRuleType,
        value: row!.value,
        action: row!.action as 'bypass' | 'allow' | 'deny',
        label: row!.label,
        enabled: row!.enabled,
        createdAt: row!.createdAt.toISOString(),
      };
    },

    async deleteRule(id) {
      if (!/^[0-9a-f-]{36}$/i.test(id)) return false;
      const deleted = await db
        .delete(vpnPolicyRules)
        .where(eq(vpnPolicyRules.id, id))
        .returning({ id: vpnPolicyRules.id });
      return deleted.length > 0;
    },

    async getSiteOverride(siteId) {
      const raw = await getSetting(db, cfg, `${VPN_SITE_SETTING_PREFIX}${siteId}`);
      if (!raw) return null;
      try {
        return JSON.parse(raw) as VpnSitePolicyOverride;
      } catch {
        return null;
      }
    },

    async saveSiteOverride(override, updatedBy) {
      await setSetting(
        db,
        cfg,
        {
          key: `${VPN_SITE_SETTING_PREFIX}${override.siteId}`,
          value: JSON.stringify(override),
          secret: false,
        },
        updatedBy ?? undefined,
      );
      return override;
    },

    getProviderSecrets: loadSecrets,

    async setProviderSecret(provider, value, updatedBy) {
      await setSetting(
        db,
        cfg,
        { key: VPN_SECRET_KEYS[provider], value, secret: true },
        updatedBy ?? undefined,
      );
    },

    async recordEvent(event) {
      const [row] = await db
        .insert(vpnCheckEvents)
        .values({
          siteKeyId: event.siteKeyId,
          siteName: event.siteName,
          clientIp: event.clientIp,
          verdict: event.verdict,
          allowed: event.allowed,
          isVpn: event.isVpn,
          isOwnVpn: event.isOwnVpn,
          bypassed: event.bypassed,
          riskScore: event.riskScore,
          riskLevel: event.riskLevel,
          category: event.category,
          policyMode: event.policyMode,
          asn: event.asn,
          country: event.country,
          signals: event.signals as unknown as Array<Record<string, unknown>>,
          requestPath: event.requestPath,
          userAgent: event.userAgent,
        })
        .returning();
      return {
        ...event,
        id: row?.id ?? randomUUID(),
        createdAt: row?.createdAt.toISOString() ?? new Date().toISOString(),
      };
    },

    listEvents,

    async getStats() {
      const recent = await listEvents({ limit: 200 });
      return summarizeEvents(recent);
    },
  };
}

export { evaluateVpnPolicy };
