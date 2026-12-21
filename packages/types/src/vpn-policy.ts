/**
 * Enterprise VPN Detection, StrictProxy Fleet Bypass & Policy Flow engine.
 *
 * Shared across the Central Controller, Gatekeeper SDKs, and Admin Console so
 * local SDK enforcement and server-side policy simulation produce identical,
 * deterministic decisions.
 */
import { isIP } from 'node:net';
import { normalizeIpAddress } from './ip.js';

// ---------------------------------------------------------------------------
// Core Policy Types
// ---------------------------------------------------------------------------

export const VPN_POLICY_MODES = ['off', 'monitor', 'enforce', 'strict_fleet_only'] as const;
export type VpnPolicyMode = (typeof VPN_POLICY_MODES)[number];

export const VPN_RULE_ACTIONS = ['allow', 'bypass', 'monitor', 'deny'] as const;
export type VpnRuleAction = (typeof VPN_RULE_ACTIONS)[number];

export const VPN_TRAFFIC_CATEGORIES = [
  'own_vpn',
  'commercial_vpn',
  'datacenter',
  'tor',
  'proxy',
  'suspicious_headers',
  'high_risk_asn',
  'unknown_error',
] as const;
export type VpnTrafficCategory = (typeof VPN_TRAFFIC_CATEGORIES)[number];

export const VPN_RISK_LEVELS = ['clean', 'low', 'medium', 'high', 'critical'] as const;
export type VpnRiskLevel = (typeof VPN_RISK_LEVELS)[number];

export const VPN_VERDICTS = [
  'allow',
  'bypass_own_vpn',
  'monitor_flagged',
  'deny_vpn_detected',
] as const;
export type VpnCheckVerdict = (typeof VPN_VERDICTS)[number];

export type VpnRuleType = 'ip' | 'cidr' | 'asn' | 'country';

export interface VpnPolicyRule {
  id: string;
  type: VpnRuleType;
  value: string;
  action: 'bypass' | 'allow' | 'deny';
  label: string;
  enabled: boolean;
  createdAt: string;
}

export interface VpnDenyResponseConfig {
  status: number;
  code: string;
  title: string;
  message: string;
  supportUrl: string | null;
  redirectUrl: string | null;
  renderHtml: boolean;
}

export interface VpnHeaderInspectionConfig {
  enabled: boolean;
  flagProxyHeaders: boolean;
  flagMultiHopXff: boolean;
  maxTrustedXffHops: number;
  flagGeoMismatch: boolean;
  flagTimezoneMismatch: boolean;
}

export interface VpnProviderFlags {
  ipqsConfigured: boolean;
  abuseIpDbConfigured: boolean;
  proxyCheckConfigured: boolean;
  ipHubConfigured: boolean;
  customIntelUrl: string | null;
  enabled: boolean;
  timeoutMs: number;
  cacheTtlSeconds: number;
}

export interface VpnPolicyConfig {
  version: number;
  mode: VpnPolicyMode;
  allowOwnVpnBypass: boolean;
  requireEntitlementForOwnVpn: boolean;
  /** Composite risk score (0–100) at or above which traffic is treated as VPN/anonymizer. */
  riskThreshold: number;
  categoryActions: Record<VpnTrafficCategory, VpnRuleAction>;
  rules: VpnPolicyRule[];
  headerInspection: VpnHeaderInspectionConfig;
  failMode: 'closed' | 'open';
  denyResponse: VpnDenyResponseConfig;
  providers: VpnProviderFlags;
  updatedAt: string;
  updatedBy: string | null;
}

export interface VpnSitePolicyOverride {
  siteId: string;
  enabled: boolean;
  mode?: VpnPolicyMode;
  allowOwnVpnBypass?: boolean;
  requireEntitlementForOwnVpn?: boolean;
  riskThreshold?: number;
  categoryActions?: Partial<Record<VpnTrafficCategory, VpnRuleAction>>;
  denyTitle?: string | null;
  denyMessage?: string | null;
  redirectUrl?: string | null;
  updatedAt: string;
}

export interface VpnSignal {
  code: string;
  category: VpnTrafficCategory | 'clean';
  label: string;
  detail: string;
  weight: number;
  source: 'fleet' | 'rule' | 'intel_db' | 'headers' | 'provider' | 'entitlement';
}

export interface VpnFlowStep {
  step: number;
  key: 'mode' | 'rules' | 'own_vpn' | 'intel' | 'headers' | 'provider' | 'threshold' | 'decision';
  title: string;
  status: 'passed' | 'matched' | 'bypassed' | 'blocked' | 'skipped' | 'flagged';
  detail: string;
}

export interface VpnProviderIntelResult {
  provider: string;
  isVpn: boolean;
  isProxy: boolean;
  isTor: boolean;
  isDatacenter: boolean;
  fraudScore: number;
  asn?: string | null;
  org?: string | null;
  country?: string | null;
  error?: string;
}

export interface VpnEvaluateInput {
  ip: string | null;
  headers?: Record<string, string | string[] | undefined>;
  fleetIps?: Iterable<string>;
  hasValidOwnEntitlement?: boolean;
  entitlementTier?: string | null;
  asn?: string | null;
  country?: string | null;
  provider?: string | null;
  clientTimezone?: string | null;
  geoCountry?: string | null;
  expectedCountry?: string | null;
  providerIntel?: VpnProviderIntelResult[];
  siteId?: string | null;
  siteOverride?: VpnSitePolicyOverride | null;
  nowIso?: string;
}

export interface VpnCheckEvaluation {
  ip: string | null;
  allowed: boolean;
  isVpn: boolean;
  isOwnVpn: boolean;
  bypassed: boolean;
  verdict: VpnCheckVerdict;
  riskScore: number;
  riskLevel: VpnRiskLevel;
  policyMode: VpnPolicyMode;
  category: VpnTrafficCategory | 'clean';
  matchedRule: VpnPolicyRule | null;
  asn: string | null;
  provider: string | null;
  country: string | null;
  signals: VpnSignal[];
  flowTrace: VpnFlowStep[];
  httpStatus: number;
  errorCode: string | null;
  errorTitle: string | null;
  errorMessage: string | null;
  redirectUrl: string | null;
  siteId: string | null;
  evaluatedAt: string;
}

export interface SignedVpnPolicyPayload {
  version: number;
  generatedAt: string;
  expiresAt: string;
  siteId: string | null;
  policy: VpnPolicyConfig;
  fleetIps: string[];
}

export interface SignedVpnPolicyResponse extends SignedVpnPolicyPayload {
  keyId: string;
  algorithm: 'Ed25519';
  signature: string;
}

export interface VpnCheckEventRecord {
  id: string;
  siteKeyId: string | null;
  siteName: string | null;
  clientIp: string | null;
  verdict: VpnCheckVerdict;
  allowed: boolean;
  isVpn: boolean;
  isOwnVpn: boolean;
  bypassed: boolean;
  riskScore: number;
  riskLevel: VpnRiskLevel;
  category: string;
  policyMode: VpnPolicyMode;
  asn: string | null;
  country: string | null;
  signals: VpnSignal[];
  requestPath: string | null;
  userAgent: string | null;
  createdAt: string;
}

// ---------------------------------------------------------------------------
// Default Enterprise Policy
// ---------------------------------------------------------------------------

export function defaultVpnPolicy(nowIso = new Date().toISOString()): VpnPolicyConfig {
  return {
    version: 1,
    mode: 'enforce',
    allowOwnVpnBypass: true,
    requireEntitlementForOwnVpn: false,
    riskThreshold: 60,
    categoryActions: {
      own_vpn: 'bypass',
      commercial_vpn: 'deny',
      datacenter: 'deny',
      tor: 'deny',
      proxy: 'deny',
      suspicious_headers: 'monitor',
      high_risk_asn: 'deny',
      unknown_error: 'monitor',
    },
    rules: [],
    headerInspection: {
      enabled: true,
      flagProxyHeaders: true,
      flagMultiHopXff: true,
      maxTrustedXffHops: 2,
      flagGeoMismatch: true,
      flagTimezoneMismatch: true,
    },
    failMode: 'closed',
    denyResponse: {
      status: 403,
      code: 'VPN_DETECTED_ACCESS_DENIED',
      title: 'VPN Detected — Access Denied',
      message:
        'Access to this application is restricted while connected through an unauthorized VPN, proxy, or Tor exit node. Disconnect your VPN or connect through your authorized StrictProxy tunnel to continue.',
      supportUrl: null,
      redirectUrl: null,
      renderHtml: true,
    },
    providers: {
      ipqsConfigured: false,
      abuseIpDbConfigured: false,
      proxyCheckConfigured: false,
      ipHubConfigured: false,
      customIntelUrl: null,
      enabled: true,
      timeoutMs: 2500,
      cacheTtlSeconds: 300,
    },
    updatedAt: nowIso,
    updatedBy: null,
  };
}

// ---------------------------------------------------------------------------
// IPv4 / IPv6 CIDR Matching (zero dependencies, BigInt-safe)
// ---------------------------------------------------------------------------

function ipv4ToBigInt(ip: string): bigint | null {
  const parts = ip.split('.');
  if (parts.length !== 4) return null;
  let value = 0n;
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    const n = Number.parseInt(part, 10);
    if (n < 0 || n > 255) return null;
    value = (value << 8n) + BigInt(n);
  }
  return value;
}

function expandIpv6(ip: string): string[] | null {
  const lower = ip.toLowerCase();
  const halves = lower.split('::');
  if (halves.length > 2) return null;

  const left = halves[0] ? halves[0].split(':').filter(Boolean) : [];
  const right = halves.length === 2 && halves[1] ? halves[1].split(':').filter(Boolean) : [];

  // Handle embedded IPv4 tail (e.g. ::ffff:192.0.2.1).
  if (right.length > 0 && right[right.length - 1]!.includes('.')) {
    const v4 = ipv4ToBigInt(right.pop()!);
    if (v4 === null) return null;
    right.push(((v4 >> 16n) & 0xffffn).toString(16));
    right.push((v4 & 0xffffn).toString(16));
  } else if (halves.length === 1 && left.length > 0 && left[left.length - 1]!.includes('.')) {
    const v4 = ipv4ToBigInt(left.pop()!);
    if (v4 === null) return null;
    left.push(((v4 >> 16n) & 0xffffn).toString(16));
    left.push((v4 & 0xffffn).toString(16));
  }

  const missing = 8 - (left.length + right.length);
  if (halves.length === 1 && missing !== 0) return null;
  if (halves.length === 2 && missing < 0) return null;
  return [...left, ...Array<string>(Math.max(0, missing)).fill('0'), ...right];
}

function ipv6ToBigInt(ip: string): bigint | null {
  const groups = expandIpv6(ip);
  if (!groups || groups.length !== 8) return null;
  let value = 0n;
  for (const g of groups) {
    if (!/^[0-9a-f]{1,4}$/i.test(g)) return null;
    value = (value << 16n) + BigInt(Number.parseInt(g, 16));
  }
  return value;
}

export interface ParsedCidr {
  family: 4 | 6;
  network: bigint;
  mask: bigint;
  prefix: number;
  raw: string;
}

export function parseCidr(rawCidr: string): ParsedCidr | null {
  const trimmed = rawCidr.trim();
  if (!trimmed) return null;
  const slash = trimmed.indexOf('/');
  const ipPart = slash === -1 ? trimmed : trimmed.slice(0, slash);
  const prefixPart = slash === -1 ? null : trimmed.slice(slash + 1);
  const normalized = normalizeIpAddress(ipPart);
  if (!normalized) return null;
  const family = isIP(normalized);
  if (family !== 4 && family !== 6) return null;
  const maxBits = family === 4 ? 32 : 128;
  const prefix = prefixPart === null ? maxBits : Number.parseInt(prefixPart, 10);
  if (!/^\d+$/.test(String(prefixPart ?? maxBits)) || prefix < 0 || prefix > maxBits) return null;
  const addr = family === 4 ? ipv4ToBigInt(normalized) : ipv6ToBigInt(normalized);
  if (addr === null) return null;
  const shift = BigInt(maxBits - prefix);
  const fullMask = (1n << BigInt(maxBits)) - 1n;
  const mask = prefix === 0 ? 0n : (fullMask << shift) & fullMask;
  return {
    family,
    network: addr & mask,
    mask,
    prefix,
    raw: `${normalized}/${prefix}`,
  };
}

export function ipMatchesCidr(rawIp: string, rawCidr: string): boolean {
  const ip = normalizeIpAddress(rawIp);
  if (!ip) return false;
  const parsed = parseCidr(rawCidr);
  if (!parsed) return false;
  const family = isIP(ip);
  if (family !== parsed.family) return false;
  const addr = family === 4 ? ipv4ToBigInt(ip) : ipv6ToBigInt(ip);
  if (addr === null) return false;
  return (addr & parsed.mask) === parsed.network;
}

export function normalizeAsn(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const cleaned = raw.trim().toUpperCase().replace(/^ASN?\s*/, '');
  if (!/^\d{1,10}$/.test(cleaned)) return null;
  return `AS${cleaned}`;
}

// ---------------------------------------------------------------------------
// Built-in Enterprise VPN / Proxy / Tor / Datacenter Intelligence Database
// ---------------------------------------------------------------------------

export interface ThreatRangeEntry {
  cidr: string;
  category: Exclude<VpnTrafficCategory, 'own_vpn' | 'suspicious_headers' | 'unknown_error'>;
  provider: string;
  asn: string;
  weight: number;
}

export interface ThreatAsnEntry {
  asn: string;
  category: Exclude<VpnTrafficCategory, 'own_vpn' | 'suspicious_headers' | 'unknown_error'>;
  provider: string;
  weight: number;
}

/**
 * Representative curated CIDRs for commercial VPNs, Tor exit relays,
 * anonymizer networks, and major cloud/hosting egress blocks.
 * External threat-intel providers augment this in production.
 */
export const BUILTIN_THREAT_CIDRS: readonly ThreatRangeEntry[] = [
  // Well-known commercial VPN & anonymizer networks
  { cidr: '185.220.100.0/22', category: 'tor', provider: 'Tor Exit Relay Network', asn: 'AS205100', weight: 98 },
  { cidr: '185.220.101.0/24', category: 'tor', provider: 'Tor Exit Relay (Zwiebelfreunde)', asn: 'AS205100', weight: 98 },
  { cidr: '185.220.102.0/24', category: 'tor', provider: 'Tor Exit Relay (F3 Netze)', asn: 'AS205100', weight: 98 },
  { cidr: '199.249.230.0/24', category: 'tor', provider: 'Tor Exit Relay (Emerald Onion)', asn: 'AS396507', weight: 98 },
  { cidr: '104.244.72.0/21', category: 'tor', provider: 'Tor Exit Network (Frantech)', asn: 'AS53667', weight: 95 },
  { cidr: '193.218.118.0/24', category: 'commercial_vpn', provider: 'Mullvad VPN', asn: 'AS39351', weight: 92 },
  { cidr: '198.54.128.0/20', category: 'commercial_vpn', provider: 'Mullvad / Commercial VPN', asn: 'AS39351', weight: 90 },
  { cidr: '146.70.0.0/16', category: 'commercial_vpn', provider: 'M247 / Commercial VPN Exit', asn: 'AS9009', weight: 88 },
  { cidr: '212.102.32.0/19', category: 'commercial_vpn', provider: 'Datacamp / Commercial VPN Exit', asn: 'AS212238', weight: 88 },
  { cidr: '185.156.72.0/22', category: 'commercial_vpn', provider: 'NordVPN / PacketHub', asn: 'AS136787', weight: 90 },
  { cidr: '185.159.156.0/22', category: 'commercial_vpn', provider: 'ProtonVPN Exit Pool', asn: 'AS209103', weight: 90 },
  { cidr: '149.102.224.0/19', category: 'commercial_vpn', provider: 'ProtonVPN / Commercial VPN', asn: 'AS209103', weight: 88 },
  { cidr: '194.187.248.0/22', category: 'commercial_vpn', provider: 'Surfshark / VPN Pool', asn: 'AS206092', weight: 88 },
  { cidr: '162.159.192.0/22', category: 'commercial_vpn', provider: 'Cloudflare WARP', asn: 'AS13335', weight: 72 },
  { cidr: '104.28.0.0/16', category: 'commercial_vpn', provider: 'Cloudflare iCloud Private Relay / WARP', asn: 'AS13335', weight: 70 },
  { cidr: '198.51.100.0/24', category: 'commercial_vpn', provider: 'Documentation VPN Test Range', asn: 'AS64512', weight: 85 },
  // Open / Residential proxy test & known ranges
  { cidr: '203.0.113.0/24', category: 'proxy', provider: 'Documentation Proxy Test Range', asn: 'AS64513', weight: 80 },
  { cidr: '45.155.204.0/22', category: 'proxy', provider: 'High-Risk Proxy/VPN Pool', asn: 'AS209588', weight: 84 },
  // Hyperscale cloud & datacenter egress
  { cidr: '3.0.0.0/8', category: 'datacenter', provider: 'Amazon AWS EC2', asn: 'AS16509', weight: 68 },
  { cidr: '18.128.0.0/9', category: 'datacenter', provider: 'Amazon AWS Cloud', asn: 'AS16509', weight: 68 },
  { cidr: '52.0.0.0/10', category: 'datacenter', provider: 'Amazon AWS Cloud', asn: 'AS16509', weight: 68 },
  { cidr: '54.144.0.0/12', category: 'datacenter', provider: 'Amazon AWS Cloud', asn: 'AS16509', weight: 68 },
  { cidr: '34.64.0.0/10', category: 'datacenter', provider: 'Google Cloud Platform', asn: 'AS15169', weight: 68 },
  { cidr: '35.184.0.0/13', category: 'datacenter', provider: 'Google Cloud Platform', asn: 'AS15169', weight: 68 },
  { cidr: '20.0.0.0/11', category: 'datacenter', provider: 'Microsoft Azure', asn: 'AS8075', weight: 68 },
  { cidr: '40.64.0.0/10', category: 'datacenter', provider: 'Microsoft Azure', asn: 'AS8075', weight: 68 },
  { cidr: '104.131.0.0/16', category: 'datacenter', provider: 'DigitalOcean Droplet', asn: 'AS14061', weight: 74 },
  { cidr: '159.65.0.0/16', category: 'datacenter', provider: 'DigitalOcean Droplet', asn: 'AS14061', weight: 74 },
  { cidr: '164.90.0.0/15', category: 'datacenter', provider: 'DigitalOcean Droplet', asn: 'AS14061', weight: 74 },
  { cidr: '95.216.0.0/15', category: 'datacenter', provider: 'Hetzner Online', asn: 'AS24940', weight: 74 },
  { cidr: '116.202.0.0/15', category: 'datacenter', provider: 'Hetzner Online', asn: 'AS24940', weight: 74 },
  { cidr: '51.38.0.0/16', category: 'datacenter', provider: 'OVHcloud', asn: 'AS16276', weight: 74 },
  { cidr: '149.28.0.0/16', category: 'datacenter', provider: 'Vultr / Choopa', asn: 'AS20473', weight: 76 },
  { cidr: '45.32.0.0/16', category: 'datacenter', provider: 'Vultr / Choopa', asn: 'AS20473', weight: 76 },
  { cidr: '139.144.0.0/16', category: 'datacenter', provider: 'Linode / Akamai Cloud', asn: 'AS63949', weight: 74 },
  { cidr: '192.0.2.0/24', category: 'datacenter', provider: 'Documentation Datacenter Test Range', asn: 'AS64514', weight: 72 },
];

export const BUILTIN_THREAT_ASNS: readonly ThreatAsnEntry[] = [
  { asn: 'AS9009', category: 'commercial_vpn', provider: 'M247 Europe SRL (VPN/Hosting)', weight: 88 },
  { asn: 'AS212238', category: 'commercial_vpn', provider: 'Datacamp Limited (VPN Exit)', weight: 88 },
  { asn: 'AS136787', category: 'commercial_vpn', provider: 'PacketHub / NordVPN', weight: 90 },
  { asn: 'AS209103', category: 'commercial_vpn', provider: 'Proton AG / ProtonVPN', weight: 90 },
  { asn: 'AS39351', category: 'commercial_vpn', provider: '31173 Services AB / Mullvad', weight: 92 },
  { asn: 'AS206092', category: 'commercial_vpn', provider: 'Surfshark / VPN Infrastructure', weight: 88 },
  { asn: 'AS205100', category: 'tor', provider: 'Tor Exit Relay Operator', weight: 98 },
  { asn: 'AS53667', category: 'tor', provider: 'FranTech Solutions (Tor/VPN)', weight: 92 },
  { asn: 'AS396507', category: 'tor', provider: 'Emerald Onion (Tor)', weight: 98 },
  { asn: 'AS16509', category: 'datacenter', provider: 'Amazon AWS', weight: 68 },
  { asn: 'AS14618', category: 'datacenter', provider: 'Amazon AWS US-East', weight: 68 },
  { asn: 'AS15169', category: 'datacenter', provider: 'Google Cloud Platform', weight: 68 },
  { asn: 'AS396982', category: 'datacenter', provider: 'Google Cloud', weight: 68 },
  { asn: 'AS8075', category: 'datacenter', provider: 'Microsoft Azure', weight: 68 },
  { asn: 'AS14061', category: 'datacenter', provider: 'DigitalOcean', weight: 74 },
  { asn: 'AS24940', category: 'datacenter', provider: 'Hetzner Online', weight: 74 },
  { asn: 'AS16276', category: 'datacenter', provider: 'OVHcloud', weight: 74 },
  { asn: 'AS20473', category: 'datacenter', provider: 'The Constant Company / Vultr', weight: 76 },
  { asn: 'AS63949', category: 'datacenter', provider: 'Linode / Akamai Cloud', weight: 74 },
  { asn: 'AS60068', category: 'high_risk_asn', provider: 'Datacamp / CDN77 Anonymizer', weight: 86 },
  { asn: 'AS49981', category: 'datacenter', provider: 'WorldStream B.V.', weight: 75 },
  { asn: 'AS13335', category: 'commercial_vpn', provider: 'Cloudflare WARP / Private Relay', weight: 65 },
  { asn: 'AS64512', category: 'commercial_vpn', provider: 'Test Commercial VPN ASN', weight: 85 },
];

// ---------------------------------------------------------------------------
// Header Inspection & Risk Helpers
// ---------------------------------------------------------------------------

function readHeaderValue(
  headers: Record<string, string | string[] | undefined> | undefined,
  name: string,
): string | undefined {
  if (!headers) return undefined;
  const target = name.toLowerCase();
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === target) {
      if (Array.isArray(v)) return v.join(', ');
      return v;
    }
  }
  return undefined;
}

export function riskLevelFromScore(score: number): VpnRiskLevel {
  if (score >= 90) return 'critical';
  if (score >= 70) return 'high';
  if (score >= 45) return 'medium';
  if (score >= 20) return 'low';
  return 'clean';
}

export function effectivePolicyForSite(
  global: VpnPolicyConfig,
  override?: VpnSitePolicyOverride | null,
): VpnPolicyConfig {
  if (!override || !override.enabled) return global;
  return {
    ...global,
    mode: override.mode ?? global.mode,
    allowOwnVpnBypass: override.allowOwnVpnBypass ?? global.allowOwnVpnBypass,
    requireEntitlementForOwnVpn:
      override.requireEntitlementForOwnVpn ?? global.requireEntitlementForOwnVpn,
    riskThreshold: override.riskThreshold ?? global.riskThreshold,
    categoryActions: {
      ...global.categoryActions,
      ...(override.categoryActions ?? {}),
    },
    denyResponse: {
      ...global.denyResponse,
      ...(override.denyTitle ? { title: override.denyTitle } : {}),
      ...(override.denyMessage ? { message: override.denyMessage } : {}),
      ...(override.redirectUrl !== undefined ? { redirectUrl: override.redirectUrl } : {}),
    },
  };
}

function matchRule(
  rules: VpnPolicyRule[],
  ip: string | null,
  asn: string | null,
  country: string | null,
): VpnPolicyRule | null {
  // Precedence: explicit deny/bypass IP -> CIDR -> ASN -> Country (within enabled rules order)
  for (const rule of rules) {
    if (!rule.enabled) continue;
    if (rule.type === 'ip' && ip) {
      const target = normalizeIpAddress(rule.value);
      if (target && target === ip) return rule;
    } else if (rule.type === 'cidr' && ip) {
      if (ipMatchesCidr(ip, rule.value)) return rule;
    } else if (rule.type === 'asn' && asn) {
      const target = normalizeAsn(rule.value);
      if (target && target === asn) return rule;
    } else if (rule.type === 'country' && country) {
      if (rule.value.trim().toUpperCase() === country.trim().toUpperCase()) return rule;
    }
  }
  return null;
}

const PROXY_HEADER_NAMES = [
  'via',
  'forwarded',
  'proxy-connection',
  'x-proxy-id',
  'x-bluecoat-via',
  'x-squid-error',
  'x-tor-exit',
] as const;

/**
 * Evaluates a request against the admin-configured VPN Check policy flow.
 *
 * Flow order:
 * 1. Global / Site policy mode check (`off` immediately allows).
 * 2. Explicit admin allow/bypass/deny rules (IP, CIDR, ASN, Country).
 * 3. Own StrictProxy VPN fleet check (allows bypass when enabled).
 * 4. Strict fleet-only gate (when mode === 'strict_fleet_only').
 * 5. Built-in enterprise CIDR & ASN intelligence database.
 * 6. Header anomaly inspection (`Via`, `Forwarded`, multi-hop XFF, geo mismatch).
 * 7. External enterprise threat-intelligence provider results (when supplied).
 * 8. Composite risk threshold + category action resolution.
 */
export function evaluateVpnPolicy(
  globalPolicy: VpnPolicyConfig,
  input: VpnEvaluateInput,
): VpnCheckEvaluation {
  const evaluatedAt = input.nowIso ?? new Date().toISOString();
  const policy = effectivePolicyForSite(globalPolicy, input.siteOverride);
  const ip = input.ip ? normalizeIpAddress(input.ip) : null;
  const normalizedAsn = normalizeAsn(input.asn);
  const country = (input.country ?? input.geoCountry ?? readHeaderValue(input.headers, 'cf-ipcountry'))?.trim().toUpperCase() || null;

  const signals: VpnSignal[] = [];
  const flowTrace: VpnFlowStep[] = [];
  let matchedRule: VpnPolicyRule | null = null;
  let detectedAsn: string | null = normalizedAsn;
  let detectedProvider: string | null = input.provider ?? null;
  let primaryCategory: VpnTrafficCategory | 'clean' = 'clean';
  let riskScore = 0;

  const buildResult = (params: {
    allowed: boolean;
    isVpn: boolean;
    isOwnVpn: boolean;
    bypassed: boolean;
    verdict: VpnCheckVerdict;
    category: VpnTrafficCategory | 'clean';
    decisionDetail: string;
  }): VpnCheckEvaluation => {
    const finalScore = Math.max(0, Math.min(100, Math.round(riskScore)));
    const denied = !params.allowed;
    flowTrace.push({
      step: 8,
      key: 'decision',
      title: 'Policy Decision',
      status: denied ? 'blocked' : params.bypassed ? 'bypassed' : params.verdict === 'monitor_flagged' ? 'flagged' : 'passed',
      detail: params.decisionDetail,
    });
    return {
      ip,
      allowed: params.allowed,
      isVpn: params.isVpn,
      isOwnVpn: params.isOwnVpn,
      bypassed: params.bypassed,
      verdict: params.verdict,
      riskScore: finalScore,
      riskLevel: params.isOwnVpn && params.bypassed ? 'clean' : riskLevelFromScore(finalScore),
      policyMode: policy.mode,
      category: params.category,
      matchedRule,
      asn: detectedAsn,
      provider: detectedProvider,
      country,
      signals,
      flowTrace,
      httpStatus: denied ? policy.denyResponse.status : 200,
      errorCode: denied ? policy.denyResponse.code : null,
      errorTitle: denied ? policy.denyResponse.title : null,
      errorMessage: denied ? policy.denyResponse.message : null,
      redirectUrl: denied ? policy.denyResponse.redirectUrl : null,
      siteId: input.siteId ?? null,
      evaluatedAt,
    };
  };

  // Step 1: Policy Mode Gate
  if (policy.mode === 'off') {
    flowTrace.push({
      step: 1,
      key: 'mode',
      title: 'Policy Mode Gate',
      status: 'skipped',
      detail: 'VPN Shield is disabled (mode: off). All requests pass through.',
    });
    return buildResult({
      allowed: true,
      isVpn: false,
      isOwnVpn: false,
      bypassed: false,
      verdict: 'allow',
      category: 'clean',
      decisionDetail: 'Allowed — VPN check policy mode is set to Off.',
    });
  }
  flowTrace.push({
    step: 1,
    key: 'mode',
    title: 'Policy Mode Gate',
    status: 'passed',
    detail: `Active policy mode: ${policy.mode} (risk threshold: ${policy.riskThreshold}/100).`,
  });

  // Step 2: Explicit Admin Rules (IP / CIDR / ASN / Country)
  matchedRule = matchRule(policy.rules, ip, detectedAsn, country);
  if (matchedRule) {
    const isAllowOrBypass = matchedRule.action === 'allow' || matchedRule.action === 'bypass';
    signals.push({
      code: `RULE_${matchedRule.action.toUpperCase()}`,
      category: isAllowOrBypass ? 'own_vpn' : 'commercial_vpn',
      label: `Admin Rule: ${matchedRule.label || matchedRule.value}`,
      detail: `Matched ${matchedRule.type.toUpperCase()} rule "${matchedRule.value}" → ${matchedRule.action}`,
      weight: isAllowOrBypass ? 0 : 100,
      source: 'rule',
    });
    flowTrace.push({
      step: 2,
      key: 'rules',
      title: 'Admin Allow/Block Rules',
      status: isAllowOrBypass ? 'bypassed' : 'blocked',
      detail: `Matched ${matchedRule.type.toUpperCase()} rule "${matchedRule.value}" (${matchedRule.label}) → ${matchedRule.action.toUpperCase()}.`,
    });
    if (isAllowOrBypass) {
      return buildResult({
        allowed: true,
        isVpn: matchedRule.action === 'bypass',
        isOwnVpn: matchedRule.action === 'bypass',
        bypassed: matchedRule.action === 'bypass',
        verdict: matchedRule.action === 'bypass' ? 'bypass_own_vpn' : 'allow',
        category: matchedRule.action === 'bypass' ? 'own_vpn' : 'clean',
        decisionDetail: `Bypassed by admin ${matchedRule.type.toUpperCase()} rule "${matchedRule.label || matchedRule.value}".`,
      });
    }
    riskScore = 100;
    if (policy.mode === 'monitor') {
      return buildResult({
        allowed: true,
        isVpn: true,
        isOwnVpn: false,
        bypassed: false,
        verdict: 'monitor_flagged',
        category: 'commercial_vpn',
        decisionDetail: `Monitor mode: would deny due to admin block rule "${matchedRule.label || matchedRule.value}".`,
      });
    }
    return buildResult({
      allowed: false,
      isVpn: true,
      isOwnVpn: false,
      bypassed: false,
      verdict: 'deny_vpn_detected',
      category: 'commercial_vpn',
      decisionDetail: `Denied by admin ${matchedRule.type.toUpperCase()} deny rule "${matchedRule.label || matchedRule.value}".`,
    });
  }
  flowTrace.push({
    step: 2,
    key: 'rules',
    title: 'Admin Allow/Block Rules',
    status: 'passed',
    detail: policy.rules.length > 0 ? `Evaluated ${policy.rules.filter((r) => r.enabled).length} enabled rule(s); no match.` : 'No custom rules configured.',
  });

  // Step 3: Own StrictProxy VPN Fleet Verification & Bypass
  const fleetSet = new Set<string>();
  if (input.fleetIps) {
    for (const fip of input.fleetIps) {
      const n = normalizeIpAddress(fip);
      if (n) fleetSet.add(n);
    }
  }
  const isOwnVpn = Boolean(ip && fleetSet.has(ip));
  if (isOwnVpn) {
    signals.push({
      code: 'OWN_STRICT_PROXY_FLEET',
      category: 'own_vpn',
      label: 'StrictProxy Fleet Exit Node',
      detail: `Verified egress IP ${ip} belongs to your own StrictProxy node fleet.`,
      weight: 0,
      source: 'fleet',
    });

    const ownAction = policy.categoryActions.own_vpn;
    const entitlementOk = !policy.requireEntitlementForOwnVpn || Boolean(input.hasValidOwnEntitlement);

    if (policy.allowOwnVpnBypass && (ownAction === 'bypass' || ownAction === 'allow')) {
      if (entitlementOk) {
        flowTrace.push({
          step: 3,
          key: 'own_vpn',
          title: 'Own StrictProxy VPN Check',
          status: 'bypassed',
          detail: policy.requireEntitlementForOwnVpn
            ? `Verified StrictProxy fleet IP + valid entitlement (${input.entitlementTier ?? 'active'}). Bypass granted.`
            : `Verified StrictProxy fleet IP (${ip}). Bypass granted by admin policy.`,
        });
        return buildResult({
          allowed: true,
          isVpn: true,
          isOwnVpn: true,
          bypassed: true,
          verdict: 'bypass_own_vpn',
          category: 'own_vpn',
          decisionDetail: 'Allowed — Authorized StrictProxy VPN exit node bypassed VPN block.',
        });
      }
      signals.push({
        code: 'OWN_VPN_ENTITLEMENT_MISSING',
        category: 'own_vpn',
        label: 'Missing Entitlement Token',
        detail: 'IP matches StrictProxy fleet, but admin policy requires a valid entitlement token to bypass.',
        weight: 85,
        source: 'entitlement',
      });
      riskScore = Math.max(riskScore, 85);
      flowTrace.push({
        step: 3,
        key: 'own_vpn',
        title: 'Own StrictProxy VPN Check',
        status: 'blocked',
        detail: 'StrictProxy IP matched, but required entitlement token is missing or invalid.',
      });
      if (policy.mode === 'monitor') {
        return buildResult({
          allowed: true,
          isVpn: true,
          isOwnVpn: true,
          bypassed: false,
          verdict: 'monitor_flagged',
          category: 'own_vpn',
          decisionDetail: 'Monitor mode: StrictProxy IP without required entitlement token.',
        });
      }
      return buildResult({
        allowed: false,
        isVpn: true,
        isOwnVpn: true,
        bypassed: false,
        verdict: 'deny_vpn_detected',
        category: 'own_vpn',
        decisionDetail: 'Denied — Own VPN bypass requires a valid StrictProxy entitlement token.',
      });
    }

    if (ownAction === 'deny' || !policy.allowOwnVpnBypass) {
      riskScore = 90;
      flowTrace.push({
        step: 3,
        key: 'own_vpn',
        title: 'Own StrictProxy VPN Check',
        status: 'blocked',
        detail: 'Admin disabled own-VPN bypass — StrictProxy exit traffic is denied.',
      });
      if (policy.mode === 'monitor') {
        return buildResult({
          allowed: true,
          isVpn: true,
          isOwnVpn: true,
          bypassed: false,
          verdict: 'monitor_flagged',
          category: 'own_vpn',
          decisionDetail: 'Monitor mode: own-VPN bypass is disabled; request would be denied.',
        });
      }
      return buildResult({
        allowed: false,
        isVpn: true,
        isOwnVpn: true,
        bypassed: false,
        verdict: 'deny_vpn_detected',
        category: 'own_vpn',
        decisionDetail: 'Denied — Admin policy currently blocks own VPN bypass.',
      });
    }
  } else {
    flowTrace.push({
      step: 3,
      key: 'own_vpn',
      title: 'Own StrictProxy VPN Check',
      status: 'passed',
      detail: fleetSet.size > 0
        ? `IP ${ip ?? 'unknown'} is not in the ${fleetSet.size}-node StrictProxy fleet.`
        : 'No active StrictProxy fleet exit IPs loaded.',
    });
  }

  // Strict Fleet-Only mode immediately blocks anything not matched above
  if (policy.mode === 'strict_fleet_only') {
    riskScore = 100;
    signals.push({
      code: 'NOT_IN_STRICT_FLEET',
      category: 'commercial_vpn',
      label: 'Strict Fleet-Only Enforcement',
      detail: 'Only verified StrictProxy exit IPs and explicit bypass rules are allowed in strict_fleet_only mode.',
      weight: 100,
      source: 'fleet',
    });
    return buildResult({
      allowed: false,
      isVpn: false,
      isOwnVpn: false,
      bypassed: false,
      verdict: 'deny_vpn_detected',
      category: 'commercial_vpn',
      decisionDetail: 'Denied — Strict Fleet-Only mode requires connection through StrictProxy.',
    });
  }

  // Step 4: Built-in Enterprise CIDR & ASN Intelligence
  let intelHits = 0;
  if (ip) {
    for (const entry of BUILTIN_THREAT_CIDRS) {
      if (ipMatchesCidr(ip, entry.cidr)) {
        intelHits += 1;
        detectedAsn = detectedAsn ?? entry.asn;
        detectedProvider = detectedProvider ?? entry.provider;
        if (entry.weight > riskScore) {
          riskScore = entry.weight;
          primaryCategory = entry.category;
        }
        signals.push({
          code: `CIDR_${entry.category.toUpperCase()}`,
          category: entry.category,
          label: `${entry.provider}`,
          detail: `IP ${ip} falls inside ${entry.cidr} (${entry.asn}, ${entry.category}).`,
          weight: entry.weight,
          source: 'intel_db',
        });
        break;
      }
    }
  }
  if (detectedAsn) {
    const asnEntry = BUILTIN_THREAT_ASNS.find((a) => a.asn === detectedAsn);
    if (asnEntry && !signals.some((s) => s.detail.includes(asnEntry.asn))) {
      intelHits += 1;
      detectedProvider = detectedProvider ?? asnEntry.provider;
      if (asnEntry.weight > riskScore) {
        riskScore = asnEntry.weight;
        primaryCategory = asnEntry.category;
      }
      signals.push({
        code: `ASN_${asnEntry.category.toUpperCase()}`,
        category: asnEntry.category,
        label: `Risky ASN: ${asnEntry.asn}`,
        detail: `${asnEntry.provider} (${asnEntry.asn}) classified as ${asnEntry.category}.`,
        weight: asnEntry.weight,
        source: 'intel_db',
      });
    }
  }
  flowTrace.push({
    step: 4,
    key: 'intel',
    title: 'Enterprise CIDR & ASN Intel',
    status: intelHits > 0 ? 'flagged' : 'passed',
    detail: intelHits > 0
      ? `Matched ${intelHits} threat intelligence signature(s): ${detectedProvider ?? detectedAsn}.`
      : 'No match in built-in VPN, Tor, proxy, or cloud hosting database.',
  });

  // Step 5: HTTP Proxy & Leak Header Inspection
  let headerHits = 0;
  if (policy.headerInspection.enabled) {
    if (policy.headerInspection.flagProxyHeaders) {
      for (const hName of PROXY_HEADER_NAMES) {
        const val = readHeaderValue(input.headers, hName);
        if (val) {
          headerHits += 1;
          const weight = hName === 'x-tor-exit' ? 95 : 42;
          riskScore = Math.max(riskScore, Math.min(100, riskScore + (riskScore === 0 ? weight : 15)));
          if (primaryCategory === 'clean') {
            primaryCategory = hName === 'x-tor-exit' ? 'tor' : 'suspicious_headers';
          }
          signals.push({
            code: `HDR_${hName.toUpperCase().replace(/[^A-Z0-9]/g, '_')}`,
            category: hName === 'x-tor-exit' ? 'tor' : 'suspicious_headers',
            label: `Proxy Header: ${hName}`,
            detail: `Request carried proxy indicator header "${hName}: ${val.slice(0, 64)}".`,
            weight,
            source: 'headers',
          });
        }
      }
    }

    if (policy.headerInspection.flagMultiHopXff) {
      const xff = readHeaderValue(input.headers, 'x-forwarded-for');
      if (xff) {
        const hops = xff.split(',').map((s) => s.trim()).filter(Boolean);
        if (hops.length > policy.headerInspection.maxTrustedXffHops) {
          headerHits += 1;
          const weight = 35;
          riskScore = Math.max(riskScore, riskScore === 0 ? weight : Math.min(100, riskScore + 15));
          if (primaryCategory === 'clean') primaryCategory = 'suspicious_headers';
          signals.push({
            code: 'HDR_MULTI_HOP_XFF',
            category: 'suspicious_headers',
            label: 'Suspicious Multi-Hop Forwarding',
            detail: `X-Forwarded-For contains ${hops.length} hops (max trusted: ${policy.headerInspection.maxTrustedXffHops}).`,
            weight,
            source: 'headers',
          });
        }
      }
    }

    if (policy.headerInspection.flagGeoMismatch && input.expectedCountry && country) {
      if (input.expectedCountry.trim().toUpperCase() !== country) {
        headerHits += 1;
        const weight = 45;
        riskScore = Math.max(riskScore, riskScore === 0 ? weight : Math.min(100, riskScore + 15));
        if (primaryCategory === 'clean') primaryCategory = 'suspicious_headers';
        signals.push({
          code: 'HDR_GEO_MISMATCH',
          category: 'suspicious_headers',
          label: 'Country / Geo Mismatch',
          detail: `IP geo country (${country}) differs from expected region (${input.expectedCountry.toUpperCase()}).`,
          weight,
          source: 'headers',
        });
      }
    }

    if (policy.headerInspection.flagTimezoneMismatch && input.clientTimezone && country === 'US' && /Europe\/|Asia\/|Africa\//.test(input.clientTimezone)) {
      headerHits += 1;
      const weight = 30;
      riskScore = Math.max(riskScore, riskScore === 0 ? weight : Math.min(100, riskScore + 10));
      if (primaryCategory === 'clean') primaryCategory = 'suspicious_headers';
      signals.push({
        code: 'HDR_TZ_MISMATCH',
        category: 'suspicious_headers',
        label: 'Browser Timezone / IP Mismatch',
        detail: `Client timezone "${input.clientTimezone}" conflicts with IP country "${country}".`,
        weight,
        source: 'headers',
      });
    }

    flowTrace.push({
      step: 5,
      key: 'headers',
      title: 'Proxy & Leak Header Inspection',
      status: headerHits > 0 ? 'flagged' : 'passed',
      detail: headerHits > 0 ? `Detected ${headerHits} proxy/anomaly header signal(s).` : 'Clean headers — no proxy or spoofing anomalies detected.',
    });
  } else {
    flowTrace.push({
      step: 5,
      key: 'headers',
      title: 'Proxy & Leak Header Inspection',
      status: 'skipped',
      detail: 'Header inspection disabled by admin policy.',
    });
  }

  // Step 6: External Enterprise Threat Intelligence Provider Signals
  const providerResults = input.providerIntel ?? [];
  let providerErrors = 0;
  let providerFlagged = 0;
  for (const res of providerResults) {
    if (res.error) {
      providerErrors += 1;
      continue;
    }
    if (res.asn && !detectedAsn) detectedAsn = normalizeAsn(res.asn);
    if (res.org && !detectedProvider) detectedProvider = res.org;
    const cat: VpnTrafficCategory | null = res.isTor
      ? 'tor'
      : res.isVpn
        ? 'commercial_vpn'
        : res.isProxy
          ? 'proxy'
          : res.isDatacenter
            ? 'datacenter'
            : null;
    if (cat || res.fraudScore >= policy.riskThreshold) {
      providerFlagged += 1;
      const effectiveCat = cat ?? 'proxy';
      const weight = Math.max(res.fraudScore, cat === 'tor' ? 98 : cat === 'commercial_vpn' ? 90 : 75);
      if (weight >= riskScore) {
        riskScore = weight;
        primaryCategory = effectiveCat;
      }
      signals.push({
        code: `PROV_${res.provider.toUpperCase()}_${effectiveCat.toUpperCase()}`,
        category: effectiveCat,
        label: `${res.provider}: ${effectiveCat.replace('_', ' ')}`,
        detail: `${res.provider} scored ${res.fraudScore}/100 (vpn=${res.isVpn}, proxy=${res.isProxy}, tor=${res.isTor}).`,
        weight,
        source: 'provider',
      });
    }
  }
  flowTrace.push({
    step: 6,
    key: 'provider',
    title: 'External Threat Providers',
    status: providerResults.length === 0
      ? 'skipped'
      : providerFlagged > 0
        ? 'flagged'
        : providerErrors > 0
          ? 'flagged'
          : 'passed',
    detail: providerResults.length === 0
      ? 'No external provider calls used for this evaluation.'
      : providerFlagged > 0
        ? `${providerFlagged} external provider(s) flagged VPN/anonymizer activity.`
        : providerErrors > 0
          ? `${providerErrors} provider error(s); fallback action: ${policy.categoryActions.unknown_error}.`
          : `Checked ${providerResults.length} external provider(s); all clean.`,
  });

  // Step 7: Risk Threshold & Category Action Resolution
  const isUnknownError = providerResults.length > 0 && providerErrors === providerResults.length;
  const resolvedCategory: VpnTrafficCategory | 'clean' = isUnknownError && primaryCategory === 'clean'
    ? 'unknown_error'
    : primaryCategory;

  const isVpn = resolvedCategory === 'commercial_vpn'
    || resolvedCategory === 'tor'
    || resolvedCategory === 'proxy'
    || resolvedCategory === 'datacenter'
    || resolvedCategory === 'high_risk_asn'
    || riskScore >= policy.riskThreshold;

  const categoryAction: VpnRuleAction = resolvedCategory === 'clean'
    ? 'allow'
    : policy.categoryActions[resolvedCategory];

  flowTrace.push({
    step: 7,
    key: 'threshold',
    title: 'Risk Threshold & Action Matrix',
    status: categoryAction === 'deny' && (riskScore >= policy.riskThreshold || resolvedCategory === 'unknown_error')
      ? 'blocked'
      : isVpn || signals.length > 0
        ? 'flagged'
        : 'passed',
    detail: `Score ${Math.round(riskScore)}/100 vs threshold ${policy.riskThreshold}/100 · Category "${resolvedCategory}" → action "${categoryAction}".`,
  });

  // Handle provider failure closed/open
  if (resolvedCategory === 'unknown_error') {
    if (policy.mode === 'enforce' && (categoryAction === 'deny' || policy.failMode === 'closed')) {
      return buildResult({
        allowed: false,
        isVpn: false,
        isOwnVpn: false,
        bypassed: false,
        verdict: 'deny_vpn_detected',
        category: 'unknown_error',
        decisionDetail: 'Denied — Threat intel lookup failed under fail-closed policy.',
      });
    }
    return buildResult({
      allowed: true,
      isVpn: false,
      isOwnVpn: false,
      bypassed: false,
      verdict: 'monitor_flagged',
      category: 'unknown_error',
      decisionDetail: 'Allowed (flagged) — Threat intel lookup failed; policy permits fallback.',
    });
  }

  const meetsDenyCriteria =
    categoryAction === 'deny' &&
    (riskScore >= policy.riskThreshold || resolvedCategory === 'tor' || resolvedCategory === 'commercial_vpn');

  if (meetsDenyCriteria) {
    if (policy.mode === 'monitor') {
      return buildResult({
        allowed: true,
        isVpn: true,
        isOwnVpn: false,
        bypassed: false,
        verdict: 'monitor_flagged',
        category: resolvedCategory,
        decisionDetail: `Monitor mode: would deny (${resolvedCategory}, score ${Math.round(riskScore)}/100).`,
      });
    }
    return buildResult({
      allowed: false,
      isVpn: true,
      isOwnVpn: false,
      bypassed: false,
      verdict: 'deny_vpn_detected',
      category: resolvedCategory,
      decisionDetail: `Denied — ${resolvedCategory.replace(/_/g, ' ')} detected (risk score ${Math.round(riskScore)}/100 ≥ ${policy.riskThreshold}).`,
    });
  }

  if (categoryAction === 'monitor' && (isVpn || signals.length > 0)) {
    return buildResult({
      allowed: true,
      isVpn,
      isOwnVpn: false,
      bypassed: false,
      verdict: 'monitor_flagged',
      category: resolvedCategory,
      decisionDetail: `Allowed with telemetry flag (${resolvedCategory}, score ${Math.round(riskScore)}/100).`,
    });
  }

  return buildResult({
    allowed: true,
    isVpn: false,
    isOwnVpn: false,
    bypassed: false,
    verdict: 'allow',
    category: 'clean',
    decisionDetail: `Allowed — Clean traffic (risk score ${Math.round(riskScore)}/100 < ${policy.riskThreshold}).`,
  });
}

// ---------------------------------------------------------------------------
// Branded In-App "VPN Detected — Access Denied" HTML Renderer
// ---------------------------------------------------------------------------

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function safeHref(raw: string | null | undefined): string | null {
  if (!raw) return null;
  try {
    const parsed = new URL(raw);
    if (parsed.protocol === 'https:' || parsed.protocol === 'http:') return parsed.toString();
    return null;
  } catch {
    return null;
  }
}

export function renderVpnDeniedHtml(evaluation: {
  errorTitle?: string | null;
  errorMessage?: string | null;
  errorCode?: string | null;
  ip?: string | null;
  riskScore?: number;
  category?: string | null;
  asn?: string | null;
  provider?: string | null;
  evaluatedAt?: string;
  supportUrl?: string | null;
}): string {
  const title = escapeHtml(evaluation.errorTitle || 'VPN Detected — Access Denied');
  const message = escapeHtml(
    evaluation.errorMessage ||
      'Access to this application is restricted while connected through an unauthorized VPN, proxy, or Tor exit node. Disconnect your VPN or connect through your authorized StrictProxy tunnel to continue.',
  );
  const code = escapeHtml(evaluation.errorCode || 'VPN_DETECTED_ACCESS_DENIED');
  const ip = escapeHtml(evaluation.ip || 'unavailable');
  const score = Number.isFinite(evaluation.riskScore) ? Math.round(evaluation.riskScore!) : 0;
  const category = escapeHtml((evaluation.category || 'vpn').replace(/_/g, ' '));
  const detail = escapeHtml(evaluation.provider || evaluation.asn || 'Enterprise VPN Shield');
  const timestamp = escapeHtml(evaluation.evaluatedAt || new Date().toISOString());
  const supportHref = safeHref(evaluation.supportUrl);

  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover" />
  <meta name="theme-color" content="#0b0d10" />
  <meta name="robots" content="noindex, nofollow" />
  <title>${title}</title>
  <style>
    :root {
      color-scheme: dark;
      --bg: #0b0d10;
      --surface: #14181d;
      --border: #262d36;
      --text: #e6edf3;
      --muted: #8b97a6;
      --danger: #f87171;
      --danger-soft: rgba(248, 113, 113, 0.14);
      --accent: #4ade80;
    }
    * { box-sizing: border-box; }
    body {
      margin: 0;
      min-height: 100dvh;
      display: grid;
      place-items: center;
      padding: max(20px, env(safe-area-inset-top)) max(16px, env(safe-area-inset-right)) max(24px, env(safe-area-inset-bottom)) max(16px, env(safe-area-inset-left));
      background: radial-gradient(900px 460px at 50% -10%, rgba(248, 113, 113, 0.14), transparent 60%), var(--bg);
      color: var(--text);
      font: 15px/1.55 system-ui, -apple-system, "Segoe UI", Roboto, sans-serif;
    }
    .card {
      width: min(560px, 100%);
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: 16px;
      padding: clamp(20px, 5vw, 32px) clamp(18px, 5vw, 28px);
      box-shadow: 0 24px 64px -32px rgba(0, 0, 0, 0.85);
    }
    .shield {
      width: 56px;
      height: 56px;
      display: grid;
      place-items: center;
      border-radius: 14px;
      background: var(--danger-soft);
      border: 1px solid rgba(248, 113, 113, 0.35);
      color: var(--danger);
      margin-bottom: 18px;
    }
    .code {
      display: inline-block;
      font: 600 11.5px/1 ui-monospace, SFMono-Regular, Menlo, monospace;
      letter-spacing: 0.06em;
      color: var(--danger);
      background: var(--danger-soft);
      border: 1px solid rgba(248, 113, 113, 0.3);
      padding: 6px 10px;
      border-radius: 6px;
      margin-bottom: 12px;
    }
    h1 {
      margin: 0 0 10px;
      font-size: clamp(22px, 4vw, 28px);
      letter-spacing: -0.02em;
      line-height: 1.2;
    }
    p.msg { margin: 0 0 22px; color: var(--muted); }
    .meta {
      display: grid;
      grid-template-columns: repeat(auto-fit, minmax(min(140px, 100%), 1fr));
      gap: 10px;
      padding: 14px;
      border-radius: 10px;
      background: #0e1216;
      border: 1px solid var(--border);
      margin-bottom: 20px;
      font-size: 13px;
    }
    .meta span { display: block; color: var(--muted); font-size: 11px; text-transform: uppercase; letter-spacing: 0.08em; }
    .meta strong { display: block; margin-top: 2px; font-family: ui-monospace, SFMono-Regular, Menlo, monospace; word-break: break-word; }
    .hint {
      padding: 12px 14px;
      border-radius: 10px;
      background: rgba(74, 222, 128, 0.08);
      border: 1px solid rgba(74, 222, 128, 0.25);
      color: #d7fbe5;
      font-size: 13.5px;
      margin-bottom: 22px;
    }
    .actions { display: flex; flex-wrap: wrap; gap: 10px; }
    a.btn, button.btn {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      gap: 8px;
      padding: 10px 16px;
      border-radius: 9px;
      font: 600 14px/1 system-ui, sans-serif;
      border: 1px solid var(--border);
      background: #1b2027;
      color: var(--text);
      text-decoration: none;
      cursor: pointer;
    }
    a.btn.primary, button.btn.primary {
      background: var(--accent);
      border-color: var(--accent);
      color: #05230f;
    }
    .foot { margin-top: 18px; color: var(--muted); font-size: 12px; font-family: ui-monospace, SFMono-Regular, Menlo, monospace; }
  </style>
</head>
<body>
  <main class="card" role="alert">
    <div class="shield" aria-hidden="true">
      <svg width="28" height="28" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
        <path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z"/>
        <path d="M9.5 9.5l5 5"/>
        <path d="M14.5 9.5l-5 5"/>
      </svg>
    </div>
    <div class="code">${code}</div>
    <h1>${title}</h1>
    <p class="msg">${message}</p>
    <div class="meta">
      <div><span>Client IP</span><strong>${ip}</strong></div>
      <div><span>Risk Score</span><strong>${score}/100</strong></div>
      <div><span>Classification</span><strong>${category}</strong></div>
      <div><span>Network Signal</span><strong>${detail}</strong></div>
    </div>
    <div class="hint">
      Using your authorized <strong>StrictProxy VPN</strong>? Ensure your tunnel is connected so your exit node is automatically verified and allowed to bypass this check.
    </div>
    <div class="actions">
      <button class="btn primary" type="button" onclick="window.location.reload()">Retry Check</button>
      ${supportHref ? `<a class="btn" href="${escapeHtml(supportHref)}" rel="noopener noreferrer">Contact Support</a>` : ''}
    </div>
    <div class="foot">Checked at ${timestamp}</div>
  </main>
</body>
</html>`;
}
