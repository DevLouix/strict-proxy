/**
 * Standalone VPN Shield module for `@strict-proxy/gatekeeper`.
 *
 * Keeps the published Gatekeeper SDK zero-dependency while matching the
 * Central Controller's enterprise VPN policy flow:
 *  - Own StrictProxy fleet bypass (with optional entitlement token requirement)
 *  - Admin policy modes (`off`, `monitor`, `enforce`, `strict_fleet_only`)
 *  - Explicit IP/CIDR/ASN/Country bypass & deny rules
 *  - Built-in VPN, Tor, Proxy, and cloud/datacenter egress intelligence
 *  - Proxy & forwarding header anomaly inspection
 *  - Content-negotiated error routing (JSON `403` for APIs, branded HTML page
 *    `"VPN Detected — Access Denied"` for browsers, or configured redirect URL)
 */
import { isIP } from 'node:net';

export type VpnPolicyMode = 'off' | 'monitor' | 'enforce' | 'strict_fleet_only';
export type VpnRuleAction = 'allow' | 'bypass' | 'monitor' | 'deny';
export type VpnTrafficCategory =
  | 'own_vpn'
  | 'commercial_vpn'
  | 'datacenter'
  | 'tor'
  | 'proxy'
  | 'suspicious_headers'
  | 'high_risk_asn'
  | 'unknown_error';
export type VpnRiskLevel = 'clean' | 'low' | 'medium' | 'high' | 'critical';
export type VpnCheckVerdict =
  | 'allow'
  | 'bypass_own_vpn'
  | 'monitor_flagged'
  | 'deny_vpn_detected';

export interface VpnPolicyRule {
  id: string;
  type: 'ip' | 'cidr' | 'asn' | 'country';
  value: string;
  action: 'bypass' | 'allow' | 'deny';
  label: string;
  enabled: boolean;
  createdAt?: string;
}

export interface VpnPolicyConfig {
  version: number;
  mode: VpnPolicyMode;
  allowOwnVpnBypass: boolean;
  requireEntitlementForOwnVpn: boolean;
  riskThreshold: number;
  categoryActions: Record<VpnTrafficCategory, VpnRuleAction>;
  rules: VpnPolicyRule[];
  headerInspection: {
    enabled: boolean;
    flagProxyHeaders: boolean;
    flagMultiHopXff: boolean;
    maxTrustedXffHops: number;
    flagGeoMismatch: boolean;
    flagTimezoneMismatch: boolean;
  };
  failMode: 'closed' | 'open';
  denyResponse: {
    status: number;
    code: string;
    title: string;
    message: string;
    supportUrl: string | null;
    redirectUrl: string | null;
    renderHtml: boolean;
  };
}

export interface SignedVpnPolicyBundle {
  version: number;
  generatedAt: string;
  expiresAt: string;
  siteId: string | null;
  policy: VpnPolicyConfig;
  fleetIps: string[];
  keyId: string;
  algorithm: 'Ed25519';
  signature: string;
}

export interface VpnSignal {
  code: string;
  category: VpnTrafficCategory | 'clean';
  label: string;
  detail: string;
  weight: number;
  source: 'fleet' | 'rule' | 'intel_db' | 'headers' | 'provider' | 'entitlement';
}

export interface VpnCheckResult {
  allowed: boolean;
  ip: string | null;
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
  status: number;
  code: string | null;
  title: string | null;
  message: string | null;
  redirectUrl: string | null;
  body: Record<string, unknown> | null;
  html: string | null;
  source: 'local' | 'remote' | 'hybrid';
  evaluatedAt: string;
}

export interface VpnCheckInitOptions {
  /** Enable VPN check enforcement on `gk.auth()` as well as `gk.enforceVpn()`. Defaults to `false`. */
  enforceInAuth?: boolean;
  /** Policy mode override (`'policy'` follows the admin controller policy). Defaults to `'policy'`. */
  mode?: 'policy' | VpnPolicyMode;
  /** `'hybrid'` runs local fleet/CIDR checks + remote `/api/v1/gatekeeper/vpn-check` when apiKey is set. */
  checkMode?: 'local' | 'remote' | 'hybrid';
  /** Allow own StrictProxy exit IPs to bypass the VPN block (follows controller policy unless overridden). */
  allowOwnVpnBypass?: boolean;
  /** Override risk score threshold (0-100). */
  riskThreshold?: number;
  /** Additional local bypass CIDRs/IPs (e.g. corporate egress or staging office). */
  bypassCidrs?: string[];
  /** Additional local blocked CIDRs/IPs. */
  blockedCidrs?: string[];
  /** Additional local blocked ASNs (e.g. `['AS9009']`). */
  blockedAsns?: string[];
  /** Additional local bypass ASNs. */
  bypassAsns?: string[];
  /** Custom title for the in-app error screen. */
  denyTitle?: string;
  /** Custom message for the in-app error screen. */
  denyMessage?: string;
  /** Automatically return branded HTML error page when request `Accept` includes `text/html`. Defaults to `true`. */
  renderHtmlError?: boolean;
  /** Optional redirect URL when denied instead of inline HTML/JSON. */
  redirectUrl?: string | null;
  /** Optional callback triggered when a VPN request is denied. */
  onDeny?: (result: VpnCheckResult) => void;
  /** Optional callback triggered when own StrictProxy VPN bypasses the check. */
  onBypass?: (result: VpnCheckResult) => void;
}

export function defaultSdkVpnPolicy(): VpnPolicyConfig {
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
  };
}

function normIp(raw: string): string | null {
  let s = raw.trim();
  if (s.startsWith('[') && s.includes(']')) s = s.slice(1, s.indexOf(']'));
  if (s.toLowerCase().startsWith('::ffff:')) s = s.slice(7);
  const m = /^(\d{1,3}(?:\.\d{1,3}){3}):\d+$/.exec(s);
  if (m) s = m[1]!;
  return isIP(s) ? (s.includes(':') ? s.toLowerCase() : s) : null;
}

function v4Big(ip: string): bigint | null {
  const parts = ip.split('.');
  if (parts.length !== 4) return null;
  let v = 0n;
  for (const p of parts) {
    if (!/^\d{1,3}$/.test(p)) return null;
    const n = Number(p);
    if (n < 0 || n > 255) return null;
    v = (v << 8n) + BigInt(n);
  }
  return v;
}

function v6Big(ip: string): bigint | null {
  const halves = ip.toLowerCase().split('::');
  if (halves.length > 2) return null;
  const left = halves[0] ? halves[0].split(':').filter(Boolean) : [];
  const right = halves.length === 2 && halves[1] ? halves[1].split(':').filter(Boolean) : [];
  const missing = 8 - (left.length + right.length);
  if ((halves.length === 1 && missing !== 0) || (halves.length === 2 && missing < 0)) return null;
  const groups = [...left, ...Array<string>(Math.max(0, missing)).fill('0'), ...right];
  if (groups.length !== 8) return null;
  let v = 0n;
  for (const g of groups) {
    if (!/^[0-9a-f]{1,4}$/i.test(g)) return null;
    v = (v << 16n) + BigInt(Number.parseInt(g, 16));
  }
  return v;
}

export function matchCidr(rawIp: string, rawCidr: string): boolean {
  const ip = normIp(rawIp);
  if (!ip) return false;
  const slash = rawCidr.indexOf('/');
  const netIp = normIp(slash === -1 ? rawCidr : rawCidr.slice(0, slash));
  if (!netIp) return false;
  const family = isIP(ip);
  if (family !== isIP(netIp)) return false;
  const maxBits = family === 4 ? 32 : 128;
  const prefix = slash === -1 ? maxBits : Number.parseInt(rawCidr.slice(slash + 1), 10);
  if (!Number.isInteger(prefix) || prefix < 0 || prefix > maxBits) return false;
  const a = family === 4 ? v4Big(ip) : v6Big(ip);
  const b = family === 4 ? v4Big(netIp) : v6Big(netIp);
  if (a === null || b === null) return false;
  const shift = BigInt(maxBits - prefix);
  const full = (1n << BigInt(maxBits)) - 1n;
  const mask = prefix === 0 ? 0n : (full << shift) & full;
  return (a & mask) === (b & mask);
}

const SDK_THREAT_CIDRS: ReadonlyArray<{
  cidr: string;
  category: Exclude<VpnTrafficCategory, 'own_vpn' | 'suspicious_headers' | 'unknown_error'>;
  provider: string;
  asn: string;
  weight: number;
}> = [
  { cidr: '185.220.100.0/22', category: 'tor', provider: 'Tor Exit Relay Network', asn: 'AS205100', weight: 98 },
  { cidr: '199.249.230.0/24', category: 'tor', provider: 'Tor Exit Relay', asn: 'AS396507', weight: 98 },
  { cidr: '104.244.72.0/21', category: 'tor', provider: 'Tor Exit Network', asn: 'AS53667', weight: 95 },
  { cidr: '193.218.118.0/24', category: 'commercial_vpn', provider: 'Mullvad VPN', asn: 'AS39351', weight: 92 },
  { cidr: '146.70.0.0/16', category: 'commercial_vpn', provider: 'M247 / Commercial VPN', asn: 'AS9009', weight: 88 },
  { cidr: '212.102.32.0/19', category: 'commercial_vpn', provider: 'Datacamp / Commercial VPN', asn: 'AS212238', weight: 88 },
  { cidr: '185.156.72.0/22', category: 'commercial_vpn', provider: 'NordVPN / PacketHub', asn: 'AS136787', weight: 90 },
  { cidr: '185.159.156.0/22', category: 'commercial_vpn', provider: 'ProtonVPN Exit Pool', asn: 'AS209103', weight: 90 },
  { cidr: '194.187.248.0/22', category: 'commercial_vpn', provider: 'Surfshark / VPN Pool', asn: 'AS206092', weight: 88 },
  { cidr: '162.159.192.0/22', category: 'commercial_vpn', provider: 'Cloudflare WARP', asn: 'AS13335', weight: 72 },
  { cidr: '198.51.100.0/24', category: 'commercial_vpn', provider: 'Documentation VPN Test Range', asn: 'AS64512', weight: 85 },
  { cidr: '203.0.113.0/24', category: 'proxy', provider: 'Documentation Proxy Test Range', asn: 'AS64513', weight: 80 },
  { cidr: '3.0.0.0/8', category: 'datacenter', provider: 'Amazon AWS EC2', asn: 'AS16509', weight: 68 },
  { cidr: '52.0.0.0/10', category: 'datacenter', provider: 'Amazon AWS Cloud', asn: 'AS16509', weight: 68 },
  { cidr: '34.64.0.0/10', category: 'datacenter', provider: 'Google Cloud Platform', asn: 'AS15169', weight: 68 },
  { cidr: '20.0.0.0/11', category: 'datacenter', provider: 'Microsoft Azure', asn: 'AS8075', weight: 68 },
  { cidr: '104.131.0.0/16', category: 'datacenter', provider: 'DigitalOcean Droplet', asn: 'AS14061', weight: 74 },
  { cidr: '95.216.0.0/15', category: 'datacenter', provider: 'Hetzner Online', asn: 'AS24940', weight: 74 },
  { cidr: '51.38.0.0/16', category: 'datacenter', provider: 'OVHcloud', asn: 'AS16276', weight: 74 },
  { cidr: '149.28.0.0/16', category: 'datacenter', provider: 'Vultr / Choopa', asn: 'AS20473', weight: 76 },
  { cidr: '192.0.2.0/24', category: 'datacenter', provider: 'Documentation Datacenter Test Range', asn: 'AS64514', weight: 72 },
];

const PROXY_HEADERS = ['via', 'forwarded', 'proxy-connection', 'x-proxy-id', 'x-tor-exit'];

function escapeHtml(v: string): string {
  return v.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

export function renderVpnDeniedHtml(result: {
  title?: string | null;
  message?: string | null;
  code?: string | null;
  ip?: string | null;
  riskScore?: number;
  category?: string | null;
  provider?: string | null;
  asn?: string | null;
  evaluatedAt?: string;
}): string {
  const title = escapeHtml(result.title || 'VPN Detected — Access Denied');
  const message = escapeHtml(
    result.message ||
      'Access to this application is restricted while connected through an unauthorized VPN, proxy, or Tor exit node. Disconnect your VPN or connect through your authorized StrictProxy tunnel to continue.',
  );
  const code = escapeHtml(result.code || 'VPN_DETECTED_ACCESS_DENIED');
  const ip = escapeHtml(result.ip || 'unavailable');
  const score = Math.round(result.riskScore ?? 0);
  const category = escapeHtml((result.category || 'vpn').replace(/_/g, ' '));
  const detail = escapeHtml(result.provider || result.asn || 'StrictProxy VPN Shield');
  const ts = escapeHtml(result.evaluatedAt || new Date().toISOString());

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover" />
<meta name="theme-color" content="#0b0d10" />
<meta name="robots" content="noindex, nofollow" />
<title>${title}</title>
<style>
  :root { color-scheme: dark; --bg:#0b0d10; --surface:#14181d; --border:#262d36; --text:#e6edf3; --muted:#8b97a6; --danger:#f87171; --accent:#4ade80; }
  *{box-sizing:border-box}
  body{margin:0;min-height:100dvh;display:grid;place-items:center;padding:max(20px,env(safe-area-inset-top)) max(16px,env(safe-area-inset-right)) max(24px,env(safe-area-inset-bottom)) max(16px,env(safe-area-inset-left));background:radial-gradient(900px 460px at 50% -10%,rgba(248,113,113,.14),transparent 60%),var(--bg);color:var(--text);font:15px/1.55 system-ui,-apple-system,"Segoe UI",Roboto,sans-serif}
  .card{width:min(540px,100%);background:var(--surface);border:1px solid var(--border);border-radius:16px;padding:clamp(20px,5vw,32px) clamp(18px,5vw,28px)}
  .code{display:inline-block;font:600 11px/1 ui-monospace,monospace;letter-spacing:.06em;color:var(--danger);background:rgba(248,113,113,.14);border:1px solid rgba(248,113,113,.3);padding:6px 10px;border-radius:6px;margin-bottom:12px;overflow-wrap:anywhere}
  h1{margin:0 0 10px;font-size:clamp(20px,5vw,24px);letter-spacing:-.02em}
  p{margin:0 0 18px;color:var(--muted)}
  .meta{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(132px,100%),1fr));gap:10px;padding:12px;border-radius:10px;background:#0e1216;border:1px solid var(--border);margin-bottom:18px;font-size:12.5px}
  .meta span{display:block;color:var(--muted);font-size:10.5px;text-transform:uppercase;letter-spacing:.08em}
  .meta strong{display:block;margin-top:2px;font-family:ui-monospace,monospace;overflow-wrap:anywhere}
  .hint{padding:11px 13px;border-radius:10px;background:rgba(74,222,128,.08);border:1px solid rgba(74,222,128,.25);color:#d7fbe5;font-size:13px;margin-bottom:18px}
  button{min-height:44px;padding:10px 18px;border-radius:9px;font:600 14px/1 system-ui,sans-serif;border:0;background:var(--accent);color:#05230f;cursor:pointer;touch-action:manipulation}
  .foot{margin-top:14px;color:var(--muted);font-size:11.5px;font-family:ui-monospace,monospace;overflow-wrap:anywhere}
</style>
</head>
<body>
  <main class="card" role="alert">
    <div class="code">${code}</div>
    <h1>${title}</h1>
    <p>${message}</p>
    <div class="meta">
      <div><span>Client IP</span><strong>${ip}</strong></div>
      <div><span>Risk Score</span><strong>${score}/100</strong></div>
      <div><span>Classification</span><strong>${category}</strong></div>
      <div><span>Network Signal</span><strong>${detail}</strong></div>
    </div>
    <div class="hint">Connected via your authorized <strong>StrictProxy VPN</strong>? Your exit node is automatically allowed to bypass this check.</div>
    <button type="button" onclick="window.location.reload()">Retry Check</button>
    <div class="foot">Evaluated ${ts}</div>
  </main>
</body>
</html>`;
}

function readHdr(headers: Record<string, string | string[] | undefined> | Headers | undefined, name: string): string | undefined {
  if (!headers) return undefined;
  if (typeof (headers as Headers).get === 'function') {
    const v = (headers as Headers).get(name);
    return v === null ? undefined : v;
  }
  const target = name.toLowerCase();
  for (const [k, v] of Object.entries(headers as Record<string, string | string[] | undefined>)) {
    if (k.toLowerCase() === target) return Array.isArray(v) ? v.join(', ') : v;
  }
  return undefined;
}

function normAsn(raw?: string | null): string | null {
  if (!raw) return null;
  const s = raw.trim().toUpperCase().replace(/^ASN?\s*/, '');
  return /^\d{1,10}$/.test(s) ? `AS${s}` : null;
}

function riskLevelOf(score: number): VpnRiskLevel {
  if (score >= 90) return 'critical';
  if (score >= 70) return 'high';
  if (score >= 45) return 'medium';
  if (score >= 20) return 'low';
  return 'clean';
}

export function evaluateLocalVpnShield(params: {
  ip: string | null;
  headers?: Record<string, string | string[] | undefined> | Headers;
  fleetIps: Set<string>;
  policy: VpnPolicyConfig;
  opts?: VpnCheckInitOptions;
  hasValidOwnEntitlement?: boolean;
  asn?: string | null;
}): VpnCheckResult {
  const evaluatedAt = new Date().toISOString();
  const ip = params.ip ? normIp(params.ip) : null;
  const policy = params.policy;
  const opts = params.opts;

  const mode: VpnPolicyMode =
    opts?.mode && opts.mode !== 'policy' ? opts.mode : policy.mode;
  const allowOwnVpnBypass = opts?.allowOwnVpnBypass ?? policy.allowOwnVpnBypass;
  const threshold = opts?.riskThreshold ?? policy.riskThreshold;
  const title = opts?.denyTitle ?? policy.denyResponse.title;
  const message = opts?.denyMessage ?? policy.denyResponse.message;
  const code = policy.denyResponse.code;
  const status = policy.denyResponse.status;
  const redirectUrl = opts?.redirectUrl !== undefined ? opts.redirectUrl : policy.denyResponse.redirectUrl;
  const shouldHtml = opts?.renderHtmlError ?? policy.denyResponse.renderHtml;
  const asn = normAsn(params.asn);
  const signals: VpnSignal[] = [];

  const finalize = (p: {
    allowed: boolean;
    isVpn: boolean;
    isOwnVpn: boolean;
    bypassed: boolean;
    verdict: VpnCheckVerdict;
    riskScore: number;
    category: VpnTrafficCategory | 'clean';
    matchedRule?: VpnPolicyRule | null;
    provider?: string | null;
    resolvedAsn?: string | null;
  }): VpnCheckResult => {
    const score = Math.max(0, Math.min(100, Math.round(p.riskScore)));
    const denied = !p.allowed;
    const body = denied
      ? {
          error: message,
          title,
          code,
          ip,
          riskScore: score,
          riskLevel: riskLevelOf(score),
          category: p.category,
          bypassHint: 'Disconnect your VPN or connect through your authorized StrictProxy VPN.',
        }
      : null;
    const html = denied && shouldHtml
      ? renderVpnDeniedHtml({
          title,
          message,
          code,
          ip,
          riskScore: score,
          category: p.category,
          provider: p.provider ?? null,
          asn: p.resolvedAsn ?? asn,
          evaluatedAt,
        })
      : null;
    return {
      allowed: p.allowed,
      ip,
      isVpn: p.isVpn,
      isOwnVpn: p.isOwnVpn,
      bypassed: p.bypassed,
      verdict: p.verdict,
      riskScore: score,
      riskLevel: p.isOwnVpn && p.bypassed ? 'clean' : riskLevelOf(score),
      policyMode: mode,
      category: p.category,
      matchedRule: p.matchedRule ?? null,
      asn: p.resolvedAsn ?? asn,
      provider: p.provider ?? null,
      country: readHdr(params.headers, 'cf-ipcountry')?.toUpperCase() ?? null,
      signals,
      status: denied ? status : 200,
      code: denied ? code : null,
      title: denied ? title : null,
      message: denied ? message : null,
      redirectUrl: denied ? redirectUrl : null,
      body,
      html,
      source: 'local',
      evaluatedAt,
    };
  };

  if (mode === 'off') {
    return finalize({ allowed: true, isVpn: false, isOwnVpn: false, bypassed: false, verdict: 'allow', riskScore: 0, category: 'clean' });
  }

  // Local SDK override bypass/block rules first
  if (ip && opts?.bypassCidrs?.some((c) => matchCidr(ip, c))) {
    signals.push({ code: 'SDK_BYPASS_CIDR', category: 'own_vpn', label: 'SDK Bypass CIDR', detail: `Matched local bypass list for ${ip}`, weight: 0, source: 'rule' });
    return finalize({ allowed: true, isVpn: true, isOwnVpn: true, bypassed: true, verdict: 'bypass_own_vpn', riskScore: 0, category: 'own_vpn' });
  }
  if (asn && opts?.bypassAsns?.map(normAsn).includes(asn)) {
    signals.push({ code: 'SDK_BYPASS_ASN', category: 'own_vpn', label: 'SDK Bypass ASN', detail: `Matched local bypass ASN ${asn}`, weight: 0, source: 'rule' });
    return finalize({ allowed: true, isVpn: true, isOwnVpn: true, bypassed: true, verdict: 'bypass_own_vpn', riskScore: 0, category: 'own_vpn' });
  }
  if (ip && opts?.blockedCidrs?.some((c) => matchCidr(ip, c))) {
    signals.push({ code: 'SDK_BLOCKED_CIDR', category: 'commercial_vpn', label: 'SDK Blocked CIDR', detail: `Matched local blocklist for ${ip}`, weight: 100, source: 'rule' });
    return finalize({ allowed: mode === 'monitor', isVpn: true, isOwnVpn: false, bypassed: false, verdict: mode === 'monitor' ? 'monitor_flagged' : 'deny_vpn_detected', riskScore: 100, category: 'commercial_vpn' });
  }
  if (asn && opts?.blockedAsns?.map(normAsn).includes(asn)) {
    signals.push({ code: 'SDK_BLOCKED_ASN', category: 'high_risk_asn', label: 'SDK Blocked ASN', detail: `Matched local block ASN ${asn}`, weight: 100, source: 'rule' });
    return finalize({ allowed: mode === 'monitor', isVpn: true, isOwnVpn: false, bypassed: false, verdict: mode === 'monitor' ? 'monitor_flagged' : 'deny_vpn_detected', riskScore: 100, category: 'high_risk_asn' });
  }

  // Controller policy rules
  for (const rule of policy.rules) {
    if (!rule.enabled) continue;
    const hit =
      (rule.type === 'ip' && ip && normIp(rule.value) === ip) ||
      (rule.type === 'cidr' && ip && matchCidr(ip, rule.value)) ||
      (rule.type === 'asn' && asn && normAsn(rule.value) === asn) ||
      (rule.type === 'country' && readHdr(params.headers, 'cf-ipcountry')?.toUpperCase() === rule.value.toUpperCase());
    if (hit) {
      const ok = rule.action === 'allow' || rule.action === 'bypass';
      signals.push({ code: `RULE_${rule.action.toUpperCase()}`, category: ok ? 'own_vpn' : 'commercial_vpn', label: rule.label || rule.value, detail: `Admin rule ${rule.type}:${rule.value} -> ${rule.action}`, weight: ok ? 0 : 100, source: 'rule' });
      if (ok) {
        return finalize({ allowed: true, isVpn: rule.action === 'bypass', isOwnVpn: rule.action === 'bypass', bypassed: rule.action === 'bypass', verdict: rule.action === 'bypass' ? 'bypass_own_vpn' : 'allow', riskScore: 0, category: rule.action === 'bypass' ? 'own_vpn' : 'clean', matchedRule: rule });
      }
      return finalize({ allowed: mode === 'monitor', isVpn: true, isOwnVpn: false, bypassed: false, verdict: mode === 'monitor' ? 'monitor_flagged' : 'deny_vpn_detected', riskScore: 100, category: 'commercial_vpn', matchedRule: rule });
    }
  }

  // Own StrictProxy Fleet Bypass
  const isOwnVpn = Boolean(ip && params.fleetIps.has(ip));
  if (isOwnVpn) {
    signals.push({ code: 'OWN_STRICT_PROXY_FLEET', category: 'own_vpn', label: 'StrictProxy Fleet Node', detail: `Exit IP ${ip} verified in StrictProxy fleet.`, weight: 0, source: 'fleet' });
    const entOk = !policy.requireEntitlementForOwnVpn || Boolean(params.hasValidOwnEntitlement);
    if (allowOwnVpnBypass && policy.categoryActions.own_vpn !== 'deny' && entOk) {
      return finalize({ allowed: true, isVpn: true, isOwnVpn: true, bypassed: true, verdict: 'bypass_own_vpn', riskScore: 0, category: 'own_vpn' });
    }
    return finalize({
      allowed: mode === 'monitor',
      isVpn: true,
      isOwnVpn: true,
      bypassed: false,
      verdict: mode === 'monitor' ? 'monitor_flagged' : 'deny_vpn_detected',
      riskScore: 90,
      category: 'own_vpn',
    });
  }

  if (mode === 'strict_fleet_only') {
    signals.push({ code: 'STRICT_FLEET_ONLY', category: 'commercial_vpn', label: 'Strict Fleet-Only Mode', detail: 'Only StrictProxy fleet exit nodes are permitted.', weight: 100, source: 'fleet' });
    return finalize({ allowed: false, isVpn: false, isOwnVpn: false, bypassed: false, verdict: 'deny_vpn_detected', riskScore: 100, category: 'commercial_vpn' });
  }

  // Built-in CIDR intel
  let score = 0;
  let category: VpnTrafficCategory | 'clean' = 'clean';
  let provider: string | null = null;
  let resolvedAsn: string | null = asn;
  if (ip) {
    for (const entry of SDK_THREAT_CIDRS) {
      if (matchCidr(ip, entry.cidr)) {
        score = entry.weight;
        category = entry.category;
        provider = entry.provider;
        resolvedAsn = resolvedAsn ?? entry.asn;
        signals.push({ code: `CIDR_${entry.category.toUpperCase()}`, category: entry.category, label: entry.provider, detail: `${ip} matched ${entry.cidr} (${entry.asn})`, weight: entry.weight, source: 'intel_db' });
        break;
      }
    }
  }

  // Header anomaly checks
  if (policy.headerInspection.enabled && policy.headerInspection.flagProxyHeaders) {
    for (const h of PROXY_HEADERS) {
      const v = readHdr(params.headers, h);
      if (v) {
        const w = h === 'x-tor-exit' ? 95 : 42;
        score = Math.max(score, Math.min(100, score + (score === 0 ? w : 15)));
        if (category === 'clean') category = h === 'x-tor-exit' ? 'tor' : 'suspicious_headers';
        signals.push({ code: `HDR_${h.toUpperCase().replace(/[^A-Z0-9]/g, '_')}`, category: h === 'x-tor-exit' ? 'tor' : 'suspicious_headers', label: `Proxy Header: ${h}`, detail: `Detected header ${h}`, weight: w, source: 'headers' });
      }
    }
  }

  if (policy.headerInspection.enabled && policy.headerInspection.flagMultiHopXff) {
    const xff = readHdr(params.headers, 'x-forwarded-for');
    if (xff) {
      const hops = xff.split(',').map((x) => x.trim()).filter(Boolean);
      if (hops.length > policy.headerInspection.maxTrustedXffHops) {
        score = Math.max(score, score === 0 ? 35 : Math.min(100, score + 15));
        if (category === 'clean') category = 'suspicious_headers';
        signals.push({ code: 'HDR_MULTI_HOP_XFF', category: 'suspicious_headers', label: 'Multi-Hop XFF', detail: `${hops.length} forwarding hops detected`, weight: 35, source: 'headers' });
      }
    }
  }

  const action: VpnRuleAction = category === 'clean' ? 'allow' : policy.categoryActions[category];
  const shouldDeny = action === 'deny' && (score >= threshold || category === 'tor' || category === 'commercial_vpn');
  if (shouldDeny) {
    return finalize({
      allowed: mode === 'monitor',
      isVpn: true,
      isOwnVpn: false,
      bypassed: false,
      verdict: mode === 'monitor' ? 'monitor_flagged' : 'deny_vpn_detected',
      riskScore: score,
      category,
      provider,
      resolvedAsn,
    });
  }
  if (action === 'monitor' && signals.length > 0) {
    return finalize({ allowed: true, isVpn: score >= threshold, isOwnVpn: false, bypassed: false, verdict: 'monitor_flagged', riskScore: score, category, provider, resolvedAsn });
  }
  return finalize({ allowed: true, isVpn: false, isOwnVpn: false, bypassed: false, verdict: 'allow', riskScore: score, category: 'clean', provider, resolvedAsn });
}
