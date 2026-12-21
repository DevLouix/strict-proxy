/**
 * Admin Console — VPN Shield & Enterprise Policy Flow.
 *
 * Lets administrators control the complete VPN detection & StrictProxy bypass
 * decision pipeline, manage allow/block rules, configure encrypted threat-intel
 * providers, customize the in-app "VPN Detected — Access Denied" response,
 * simulate any request live, inspect enforcement events, and copy SDK snippets.
 */
import { h, mount, toast, copyText, ago } from './dom.js';

const MODES = [
  { id: 'off', label: 'Off', desc: 'Checks disabled — all traffic passes through' },
  { id: 'monitor', label: 'Monitor Only', desc: 'Detect, score & log without blocking users' },
  { id: 'enforce', label: 'Enforce & Block', desc: 'Block unauthorized VPNs; allow own StrictProxy bypass' },
  { id: 'strict_fleet_only', label: 'Strict Fleet Only', desc: 'Allow ONLY StrictProxy fleet IPs & explicit bypass rules' },
];

const CATEGORIES = [
  { id: 'own_vpn', label: 'Own StrictProxy VPN', hint: 'Traffic exiting your enrolled node fleet' },
  { id: 'commercial_vpn', label: 'Commercial VPN', hint: 'NordVPN, Mullvad, ProtonVPN, Surfshark, M247, WARP' },
  { id: 'tor', label: 'Tor Exit Nodes', hint: 'Verified Tor exit relay infrastructure' },
  { id: 'proxy', label: 'Open / Residential Proxy', hint: 'High-risk anonymizing proxy pools' },
  { id: 'datacenter', label: 'Datacenter / Hosting', hint: 'AWS, GCP, Azure, Hetzner, DigitalOcean, OVH, Vultr' },
  { id: 'high_risk_asn', label: 'High-Risk ASN', hint: 'Bulletproof or anonymizer autonomous systems' },
  { id: 'suspicious_headers', label: 'Suspicious Proxy Headers', hint: 'Via, Forwarded, multi-hop XFF, geo/TZ mismatch' },
  { id: 'unknown_error', label: 'Intel Lookup Error', hint: 'Fallback when external threat providers fail' },
];

const ACTIONS = ['bypass', 'allow', 'monitor', 'deny'];

const SIM_PRESETS = [
  {
    name: 'Own StrictProxy Exit',
    kind: 'ok',
    ip: '198.51.100.10',
    asn: '',
    country: 'DE',
    simulateOwnVpn: true,
    hasValidOwnEntitlement: true,
    via: '',
    xff: '',
  },
  {
    name: 'Commercial VPN (Mullvad)',
    kind: 'bad',
    ip: '193.218.118.42',
    asn: 'AS39351',
    country: 'SE',
    simulateOwnVpn: false,
    hasValidOwnEntitlement: false,
    via: '',
    xff: '',
  },
  {
    name: 'Tor Exit Relay',
    kind: 'bad',
    ip: '185.220.101.4',
    asn: 'AS205100',
    country: 'NL',
    simulateOwnVpn: false,
    hasValidOwnEntitlement: false,
    via: '',
    xff: '',
  },
  {
    name: 'Cloud Datacenter (AWS)',
    kind: 'warn',
    ip: '3.120.44.8',
    asn: 'AS16509',
    country: 'DE',
    simulateOwnVpn: false,
    hasValidOwnEntitlement: false,
    via: '',
    xff: '',
  },
  {
    name: 'Proxy Header Leak',
    kind: 'warn',
    ip: '73.162.14.9',
    asn: 'AS7922',
    country: 'US',
    simulateOwnVpn: false,
    hasValidOwnEntitlement: false,
    via: '1.1 squid-proxy',
    xff: '198.51.100.2, 203.0.113.5, 10.0.0.1, 73.162.14.9',
  },
  {
    name: 'Clean Residential ISP',
    kind: 'ok',
    ip: '73.162.14.9',
    asn: 'AS7922',
    country: 'US',
    simulateOwnVpn: false,
    hasValidOwnEntitlement: false,
    via: '',
    xff: '',
  },
];

function verdictPill(verdict) {
  const v = String(verdict || 'allow');
  const map = {
    bypass_own_vpn: { cls: 'vpn-pill ok', label: 'BYPASSED · OWN VPN' },
    allow: { cls: 'vpn-pill clean', label: 'ALLOWED · CLEAN' },
    monitor_flagged: { cls: 'vpn-pill warn', label: 'MONITOR · FLAGGED' },
    deny_vpn_detected: { cls: 'vpn-pill bad', label: 'DENIED · VPN BLOCKED' },
  };
  const info = map[v] ?? { cls: 'vpn-pill', label: v };
  return h('span', { class: info.cls }, info.label);
}

function sdkSnippets(controllerUrl) {
  return {
    express: `import express from 'express';
import { Gatekeeper } from '@strict-proxy/gatekeeper';

const gk = Gatekeeper.init({
  controllerUrl: '${controllerUrl}',
  apiKey: process.env.STRICT_PROXY_GATEKEEPER_KEY, // sp_gk_...
  trustForwardedFor: true,
  trustedProxyHops: 1,
  vpnCheck: {
    enforceInAuth: true,       // Enforce VPN Shield on gk.auth() too
    mode: 'policy',            // Follows Admin -> VPN Shield flow live
    checkMode: 'hybrid',       // Fast local fleet/CIDR + remote intel
    allowOwnVpnBypass: true,   // Own StrictProxy exit nodes bypass
    renderHtmlError: true,     // Shows branded "VPN Detected — Access Denied" page
  },
});

const app = express();
// Protect all routes with VPN check + StrictProxy bypass:
app.use(gk.enforceVpn());

app.get('/dashboard', (req, res) => {
  res.json({ ok: true, vpn: req.strictProxyVpn });
});`,
    nextjs: `// middleware.ts (Next.js App Router)
import { NextResponse, type NextRequest } from 'next/server';
import { Gatekeeper } from '@strict-proxy/gatekeeper';

const gk = Gatekeeper.init({
  controllerUrl: process.env.STRICT_PROXY_CONTROLLER_URL!,
  apiKey: process.env.STRICT_PROXY_GATEKEEPER_KEY,
  trustForwardedFor: true,
  trustedProxyHops: 1,
});

export async function middleware(request: NextRequest) {
  const result = await gk.checkVpn({
    ip: request.headers.get('x-forwarded-for')?.split(',')[0] ?? null,
    headers: request.headers,
    path: request.nextUrl.pathname,
  });

  if (!result.allowed) {
    if (result.redirectUrl) return NextResponse.redirect(result.redirectUrl);
    const wantsHtml = request.headers.get('accept')?.includes('text/html');
    if (wantsHtml && result.html) {
      return new NextResponse(result.html, {
        status: result.status,
        headers: { 'content-type': 'text/html; charset=utf-8' },
      });
    }
    return NextResponse.json(result.body, { status: result.status });
  }
  return NextResponse.next();
}`,
    python: `from strict_proxy_gatekeeper import check_vpn_remote, evaluate_vpn_local

# Real-time enterprise check against the Controller API:
result = check_vpn_remote(
    controller_url="${controllerUrl}",
    api_key="sp_gk_YOUR_SITE_KEY",
    ip=request.remote_addr,
    headers=dict(request.headers),
)

if not result.allowed:
    # Browser request -> return result.html (403 "VPN Detected — Access Denied")
    # API request     -> return {"error": result.message, "code": result.code}, 403
    return result.html or result.message, result.status`,
  };
}

function showHtmlPreviewDialog(title, htmlContent) {
  const dlg = h('dialog', { class: 'wide' },
    h('div', { class: 'dlg-head' }, h('h3', {}, title)),
    h('div', { class: 'dlg-body' },
      h('iframe', {
        class: 'vpn-preview-frame',
        sandbox: '',
        srcdoc: htmlContent,
        title: 'VPN Denied Error Page Preview',
      }),
    ),
    h('div', { class: 'dlg-foot' },
      h('button', { class: 'btn primary', onClick: () => dlg.close() }, 'Close Preview'),
    ),
  );
  document.body.append(dlg);
  dlg.addEventListener('close', () => dlg.remove(), { once: true });
  dlg.showModal();
}

export async function vpnPolicyView(api) {
  const host = h('div', { class: 'vpn-view-root' });
  let state;
  let keys = [];
  try {
    const [policyRes, keysRes] = await Promise.all([
      api.get('/api/v1/admin/vpn-policy'),
      api.get('/api/v1/admin/gatekeeper/keys').catch(() => ({ keys: [] })),
    ]);
    state = policyRes;
    keys = keysRes.keys ?? [];
  } catch (err) {
    mount(host,
      h('div', { class: 'page-head' }, h('h2', {}, 'VPN Shield')),
      h('div', { class: 'panel' },
        h('div', { class: 'body' },
          h('p', { class: 'muted' }, `Could not load VPN Shield policy: ${err.message}`),
        ),
      ),
    );
    return host;
  }

  let policy = structuredClone(state.policy);
  let stats = state.stats ?? {};
  let events = state.events ?? [];
  let fleetCount = state.fleetCount ?? 0;
  let fleetIps = state.fleetIps ?? [];
  let activeSnippetTab = 'express';
  let activeSectionTab = 'flow';
  let simResult = null;
  let eventFilter = '';
  let selectedSiteId = '';
  let siteOverride = null;

  const SECTION_TABS = [
    { id: 'flow', label: 'Flow & Mode' },
    { id: 'simulator', label: 'Simulator' },
    { id: 'rules', label: 'Rules & Sites' },
    { id: 'intel', label: 'Error & Intel' },
    { id: 'events', label: 'Events & SDK' },
  ];

  const computeFlowNodes = () => [
      {
        num: '01',
        title: 'Mode Gate',
        status: policy.mode === 'off' ? 'skipped' : 'active',
        meta: policy.mode.replace(/_/g, ' ').toUpperCase(),
      },
      {
        num: '02',
        title: 'Admin Rules',
        status: policy.rules.length > 0 ? 'active' : 'muted',
        meta: `${policy.rules.filter((r) => r.enabled).length} rule(s)`,
      },
      {
        num: '03',
        title: 'Own VPN Bypass',
        status: policy.allowOwnVpnBypass && policy.categoryActions.own_vpn !== 'deny' ? 'ok' : 'bad',
        meta: policy.allowOwnVpnBypass ? `BYPASS · ${fleetCount} node(s)` : 'BLOCKED',
      },
      {
        num: '04',
        title: 'CIDR / ASN Intel',
        status: policy.mode === 'off' ? 'skipped' : 'active',
        meta: 'VPN · Tor · Cloud',
      },
      {
        num: '05',
        title: 'Header Scan',
        status: policy.headerInspection.enabled ? 'active' : 'skipped',
        meta: policy.headerInspection.enabled ? `Max ${policy.headerInspection.maxTrustedXffHops} XFF` : 'OFF',
      },
      {
        num: '06',
        title: 'Threat Intel',
        status: policy.providers.enabled ? 'active' : 'skipped',
        meta: `${[policy.providers.ipqsConfigured, policy.providers.abuseIpDbConfigured, policy.providers.proxyCheckConfigured, policy.providers.ipHubConfigured, Boolean(policy.providers.customIntelUrl)].filter(Boolean).length} active`,
      },
      {
        num: '07',
        title: 'Risk Threshold',
        status: 'active',
        meta: `≥ ${policy.riskThreshold}/100`,
      },
      {
        num: '08',
        title: 'Error Route',
        status: policy.mode === 'monitor' ? 'warn' : 'bad',
        meta: policy.mode === 'monitor' ? 'LOG ONLY' : `${policy.denyResponse.status} DENIED`,
      },
    ];

    const configuredProviderCount = () => [
      policy.providers.ipqsConfigured,
      policy.providers.abuseIpDbConfigured,
      policy.providers.proxyCheckConfigured,
      policy.providers.ipHubConfigured,
      Boolean(policy.providers.customIntelUrl),
    ].filter(Boolean).length;

    const buildStatsBar = () => h('div', { class: 'stats' },
      h('div', { class: 'stat' },
        h('div', { class: 'label' }, 'Active Mode'),
        h('div', { class: 'value vpn-stat-mode' }, policy.mode.replace(/_/g, ' ')),
        h('div', { class: 'sub muted small' }, `Policy v${policy.version}`),
      ),
      h('div', { class: 'stat' },
        h('div', { class: 'label' }, 'Own VPN Bypass'),
        h('div', { class: 'value', style: `color:${policy.allowOwnVpnBypass ? 'var(--accent)' : 'var(--danger)'}` },
          policy.allowOwnVpnBypass ? 'Allowed' : 'Denied',
        ),
        h('div', { class: 'sub muted small' }, `${fleetCount} fleet exit node(s)`),
      ),
      h('div', { class: 'stat' },
        h('div', { class: 'label' }, 'VPNs Blocked'),
        h('div', { class: 'value', style: 'color:var(--danger)' }, String(stats.blockedCount ?? 0)),
        h('div', { class: 'sub muted small' }, `${stats.totalChecks ?? 0} total checks`),
      ),
      h('div', { class: 'stat' },
        h('div', { class: 'label' }, 'StrictProxy Bypasses'),
        h('div', { class: 'value', style: 'color:var(--accent)' }, String(stats.ownVpnBypassCount ?? 0)),
        h('div', { class: 'sub muted small' }, `Avg risk ${stats.avgRiskScore ?? 0}/100`),
      ),
    );

    const buildFlowTrack = () => {
      const flowNodes = computeFlowNodes();
      return h('div', { class: 'vpn-flow' },
        ...flowNodes.map((n, idx) =>
          h('div', { class: `vpn-flow-step ${n.status}` },
            h('div', { class: 'vpn-flow-num' }, n.num),
            h('div', { class: 'vpn-flow-title' }, n.title),
            h('div', { class: 'vpn-flow-meta' }, n.meta),
            idx < flowNodes.length - 1 ? h('span', { class: 'vpn-flow-arrow', 'aria-hidden': 'true' }, '→') : null,
          ),
        ),
      );
    };

    const statsSlot = h('div', {});
    const flowSlot = h('div', {});
    const simOutSlot = h('div', {});
    const eventsBodySlot = h('div', {});
    const snippetSlot = h('div', {});
    const providerStatusPill = h('span', { class: 'vpn-pill' });

    const refreshSummarySlots = () => {
      mount(statsSlot, buildStatsBar());
      mount(flowSlot, buildFlowTrack());
      const count = configuredProviderCount();
      providerStatusPill.className = `vpn-pill ${count > 0 ? 'ok' : 'warn'}`;
      providerStatusPill.textContent = count > 0
        ? `${count} 3RD-PARTY ACTIVE`
        : 'BUILT-IN INTEL ONLY';
    };

    const rerender = () => {
      const savePolicy = async (patch, successMsg = 'VPN Shield policy saved') => {
        try {
          const res = await api.put('/api/v1/admin/vpn-policy', patch);
          policy = structuredClone(res.policy);
          toast(successMsg);
          refreshSummarySlots();
          if (patch.mode || patch.categoryActions || patch.allowOwnVpnBypass !== undefined || patch.requireEntitlementForOwnVpn !== undefined || patch.failMode) {
            rerender();
          }
        } catch (err) {
          toast(err.message || 'Failed to save policy', 'err');
        }
      };

    // -- Header --
    const header = h('div', { class: 'page-head' },
      h('div', {},
        h('h2', {}, 'VPN Shield — Policy Flow'),
        h('p', { class: 'muted small', style: 'margin:4px 0 0' },
          'Block unauthorized third-party VPNs, proxies & Tor with an in-app Access Denied screen while allowing your own StrictProxy VPN fleet to bypass.',
        ),
      ),
      h('div', { class: 'vpn-head-actions' },
        h('a', { class: 'btn sm', href: '/vpn-denied', target: '_blank', rel: 'noopener noreferrer' }, 'Preview Denied'),
        h('a', { class: 'btn sm', href: '/vpn-demo', target: '_blank', rel: 'noopener noreferrer' }, 'Live SDK Demo'),
        h('button', {
          class: 'btn primary sm vpn-head-refresh',
          type: 'button',
          onClick: async () => {
            try {
              const refreshed = await api.get('/api/v1/admin/vpn-policy');
              policy = structuredClone(refreshed.policy);
              stats = refreshed.stats ?? {};
              events = refreshed.events ?? [];
              fleetCount = refreshed.fleetCount ?? 0;
              fleetIps = refreshed.fleetIps ?? [];
              toast('Refreshed policy & telemetry');
              rerender();
            } catch (err) {
              toast(err.message, 'err');
            }
          },
        }, 'Refresh'),
      ),
    );

    refreshSummarySlots();

    // -- Interactive Flow Diagram (snap rail on mobile) --
    const flowPanel = h('div', { class: 'panel' },
      h('header', {},
        h('h3', {}, 'Live Enforcement Flow'),
        h('span', { class: 'muted small' }, 'Every incoming request traverses these stages in order'),
      ),
      h('div', { class: 'body' },
        h('div', { class: 'muted small vpn-flow-hint' }, 'Swipe horizontally to trace all 8 stages →'),
        flowSlot,
      ),
    );

    // -- Main Flow Controls Panel --
    const thresholdValue = h('strong', { style: 'font-family:var(--mono);color:var(--text)' }, `${policy.riskThreshold}/100`);
    const thresholdSlider = h('input', {
      type: 'range',
      min: '0',
      max: '100',
      step: '5',
      value: String(policy.riskThreshold),
      onInput: (e) => {
        policy.riskThreshold = Number(e.target.value);
        thresholdValue.textContent = `${policy.riskThreshold}/100`;
      },
    });
    const ownBypassToggle = h('input', {
      type: 'checkbox',
      checked: policy.allowOwnVpnBypass,
      onChange: (e) => savePolicy({ allowOwnVpnBypass: e.target.checked }, e.target.checked ? 'Own StrictProxy VPN bypass enabled' : 'Own StrictProxy VPN bypass disabled'),
    });
    const reqEntToggle = h('input', {
      type: 'checkbox',
      checked: policy.requireEntitlementForOwnVpn,
      onChange: (e) => savePolicy({ requireEntitlementForOwnVpn: e.target.checked }, 'Updated entitlement requirement'),
    });
    const failModeSel = h('select', {
      value: policy.failMode,
      onChange: (e) => savePolicy({ failMode: e.target.value }, `Fail mode set to ${e.target.value}`),
    },
      h('option', { value: 'closed', selected: policy.failMode === 'closed' }, 'Fail Closed (block on lookup outage)'),
      h('option', { value: 'open', selected: policy.failMode === 'open' }, 'Fail Open (allow & flag on outage)'),
    );

    const modeButtons = h('div', { class: 'vpn-mode-grid' },
      ...MODES.map((m) =>
        h('button', {
          type: 'button',
          class: `vpn-mode-card${policy.mode === m.id ? ' active' : ''}${m.id === 'enforce' || m.id === 'strict_fleet_only' ? ' enforce' : ''}`,
          onClick: () => savePolicy({ mode: m.id }, `Policy mode switched to ${m.label}`),
        },
          h('strong', {}, m.label),
          h('span', { class: 'muted small' }, m.desc),
        ),
      ),
    );

    const categoryRows = CATEGORIES.map((cat) => {
      const current = policy.categoryActions[cat.id];
      const sel = h('select', {
        class: `vpn-action-sel ${current}`,
        value: current,
        onChange: (e) => {
          const nextAction = e.target.value;
          savePolicy(
            { categoryActions: { [cat.id]: nextAction } },
            `${cat.label} set to ${nextAction.toUpperCase()}`,
          );
        },
      },
        ...ACTIONS.map((a) => h('option', { value: a, selected: a === current }, a.toUpperCase())),
      );
      return h('tr', {},
        h('td', { class: 'card-lead' },
          h('strong', {}, cat.label),
          h('div', { class: 'muted small' }, cat.hint),
        ),
        h('td', { class: 'right card-full', 'data-label': 'Flow Decision' }, sel),
      );
    });

    const controlsPanel = h('div', { class: 'panel' },
      h('header', {}, h('h3', {}, 'Enforcement Policy & Category Actions')),
      h('div', { class: 'body stack' },
        h('div', {},
          h('div', { class: 'muted small', style: 'margin-bottom:8px;font-weight:600;text-transform:uppercase;letter-spacing:.06em' }, 'Global Mode'),
          modeButtons,
        ),
        h('div', { class: 'grid-2' },
          h('label', { class: 'switch' },
            ownBypassToggle,
            h('span', { class: 'switch-track' }, h('span', { class: 'switch-knob' })),
            h('span', { class: 'switch-text' },
              h('strong', {}, 'Allow My StrictProxy VPN to Bypass'),
              h('span', { class: 'muted small' }, `Verified exits in your fleet (${fleetCount} nodes) automatically skip the VPN block.`),
            ),
          ),
          h('label', { class: 'switch' },
            reqEntToggle,
            h('span', { class: 'switch-track' }, h('span', { class: 'switch-knob' })),
            h('span', { class: 'switch-text' },
              h('strong', {}, 'Require Signed Entitlement Token'),
              h('span', { class: 'muted small' }, 'Require an active sp1.* user pass in addition to a StrictProxy exit IP.'),
            ),
          ),
        ),
        h('div', { class: 'grid-2' },
          h('label', { class: 'field' },
            h('span', {}, 'Risk Score Denial Threshold: ', thresholdValue),
            thresholdSlider,
            h('div', { class: 'inline', style: 'justify-content:space-between;margin-top:4px' },
              h('span', { class: 'muted small' }, 'Stricter (lower) ↔ Permissive (higher)'),
              h('button', {
                class: 'btn sm',
                type: 'button',
                onClick: () => savePolicy({ riskThreshold: policy.riskThreshold }, `Threshold saved at ${policy.riskThreshold}/100`),
              }, 'Save Threshold'),
            ),
          ),
          h('label', { class: 'field' },
            h('span', {}, 'Failure Posture'),
            failModeSel,
          ),
        ),
        h('div', { class: 'table-wrap' },
          h('table', { class: 'vpn-cards-table' },
            h('thead', {},
              h('tr', {}, h('th', {}, 'Traffic Category'), h('th', { class: 'right' }, 'Flow Decision')),
            ),
            h('tbody', {}, ...categoryRows),
          ),
        ),
      ),
    );

    // -- Live Simulator Panel --
    const simIp = h('input', { type: 'text', value: '193.218.118.42', placeholder: 'e.g. 193.218.118.42' });
    const simAsn = h('input', { type: 'text', value: 'AS39351', placeholder: 'Optional (e.g. AS39351)' });
    const simCountry = h('input', { type: 'text', value: 'SE', maxlength: '2', placeholder: 'US' });
    const simVia = h('input', { type: 'text', value: '', placeholder: 'e.g. 1.1 squid-proxy' });
    const simXff = h('input', { type: 'text', value: '', placeholder: 'Comma-separated proxy chain' });
    const simOwnVpn = h('input', { type: 'checkbox', checked: false });
    const simEntitlement = h('input', { type: 'checkbox', checked: false });
    const simLog = h('input', { type: 'checkbox', checked: true });

    const runSim = async (override) => {
      const ipVal = override?.ip ?? simIp.value.trim();
      const asnVal = override?.asn ?? simAsn.value.trim();
      const countryVal = override?.country ?? simCountry.value.trim();
      const viaVal = override?.via ?? simVia.value.trim();
      const xffVal = override?.xff ?? simXff.value.trim();
      const ownVal = override?.simulateOwnVpn ?? simOwnVpn.checked;
      const entVal = override?.hasValidOwnEntitlement ?? simEntitlement.checked;

      if (override) {
        simIp.value = ipVal;
        simAsn.value = asnVal;
        simCountry.value = countryVal;
        simVia.value = viaVal;
        simXff.value = xffVal;
        simOwnVpn.checked = ownVal;
        simEntitlement.checked = entVal;
      }

      const headers = {};
      if (viaVal) headers.via = viaVal;
      if (xffVal) headers['x-forwarded-for'] = xffVal;

      try {
        const res = await api.post('/api/v1/admin/vpn-policy/simulate', {
          ip: ipVal || null,
          asn: asnVal || null,
          country: countryVal || null,
          headers,
          simulateOwnVpn: ownVal,
          hasValidOwnEntitlement: entVal,
          siteId: selectedSiteId || null,
          recordEvent: simLog.checked,
        });
        simResult = res;
        if (simLog.checked) {
          const evRes = await api.get('/api/v1/admin/vpn-policy/events?limit=30');
          events = evRes.events ?? [];
          stats = evRes.stats ?? stats;
          refreshSummarySlots();
          mount(eventsBodySlot, buildEventsTable());
        }
        mount(simOutSlot, buildSimOutput());
      } catch (err) {
        toast(err.message || 'Simulation failed', 'err');
      }
    };

    const buildSimOutput = () => (simResult
      ? h('div', { class: `vpn-sim-result ${simResult.evaluation.allowed ? (simResult.evaluation.bypassed ? 'ok' : 'clean') : 'bad'}` },
          h('div', { class: 'inline', style: 'justify-content:space-between;flex-wrap:wrap;gap:8px;margin-bottom:10px' },
            verdictPill(simResult.evaluation.verdict),
            h('span', { class: 'muted small', style: 'font-family:var(--mono)' },
              `Score ${simResult.evaluation.riskScore}/100 · HTTP ${simResult.evaluation.httpStatus} · ${simResult.evaluation.category}`,
            ),
          ),
          h('div', { class: 'vpn-trace-list' },
            ...simResult.evaluation.flowTrace.map((step) =>
              h('div', { class: `vpn-trace-item ${step.status}` },
                h('span', { class: 'vpn-trace-badge' }, step.status.toUpperCase()),
                h('div', {},
                  h('strong', {}, `${step.step}. ${step.title}`),
                  h('div', { class: 'muted small' }, step.detail),
                ),
              ),
            ),
          ),
          simResult.evaluation.signals.length > 0
            ? h('div', { class: 'vpn-signals' },
                h('div', { class: 'muted small', style: 'font-weight:600;margin-bottom:6px' }, 'Signals Detected'),
                ...simResult.evaluation.signals.map((sig) =>
                  h('div', { class: 'vpn-signal-row' },
                    h('code', {}, sig.code),
                    h('span', {}, sig.label),
                    h('span', { class: 'muted small' }, `+${sig.weight}`),
                  ),
                ),
              )
            : null,
          simResult.htmlPreview
            ? h('div', { style: 'margin-top:12px' },
                h('button', {
                  class: 'btn danger sm',
                  type: 'button',
                  onClick: () => showHtmlPreviewDialog('In-App Error Routed to User', simResult.htmlPreview),
                }, 'Inspect Routed HTML Error Page'),
              )
            : null,
        )
      : h('div', { class: 'notice muted small' }, 'Pick a preset or enter any IP above to watch every stage of the VPN Shield flow execute live.'));

    mount(simOutSlot, buildSimOutput());

    const simPanel = h('div', { class: 'panel' },
      h('header', {},
        h('h3', {}, 'Live Policy Flow Simulator'),
        h('span', { class: 'muted small' }, 'Local engine test — does not spend third-party API quota'),
      ),
      h('div', { class: 'body stack' },
        h('div', { class: 'vpn-presets' },
          ...SIM_PRESETS.map((p) =>
            h('button', {
              type: 'button',
              class: `btn sm vpn-preset ${p.kind}`,
              onClick: () => runSim(p),
            }, p.name),
          ),
        ),
        h('div', { class: 'form-grid' },
          h('label', { class: 'field' }, h('span', {}, 'Test IP'), simIp),
          h('label', { class: 'field' }, h('span', {}, 'ASN (optional)'), simAsn),
          h('label', { class: 'field' }, h('span', {}, 'Country'), simCountry),
          h('label', { class: 'field' }, h('span', {}, 'Via header'), simVia),
        ),
        h('label', { class: 'field' }, h('span', {}, 'X-Forwarded-For chain'), simXff),
        h('div', { class: 'vpn-sim-actions' },
          h('label', { class: 'vpn-check-row small' }, simOwnVpn, 'Own StrictProxy Node'),
          h('label', { class: 'vpn-check-row small' }, simEntitlement, 'Valid Entitlement Pass'),
          h('label', { class: 'vpn-check-row small' }, simLog, 'Log to Events'),
          h('button', { class: 'btn primary sm vpn-sim-run', type: 'button', onClick: () => runSim() }, 'Run Simulation'),
        ),
        simOutSlot,
      ),
    );

    // -- Custom Error Response Designer --
    const errTitle = h('input', { type: 'text', value: policy.denyResponse.title, maxlength: '120' });
    const errCode = h('input', { type: 'text', value: policy.denyResponse.code, maxlength: '64' });
    const errStatus = h('input', { type: 'number', min: '400', max: '451', value: String(policy.denyResponse.status) });
    const errMsg = h('textarea', { rows: '3', maxlength: '600' }, policy.denyResponse.message);
    const errRedirect = h('input', { type: 'text', value: policy.denyResponse.redirectUrl ?? '', placeholder: 'Optional: https://app.example.com/vpn-blocked or /vpn-denied' });
    const errSupport = h('input', { type: 'text', value: policy.denyResponse.supportUrl ?? '', placeholder: 'Optional: https://support.example.com' });
    const errRenderHtml = h('input', { type: 'checkbox', checked: policy.denyResponse.renderHtml });

    const denyPanel = h('div', { class: 'panel' },
      h('header', {}, h('h3', {}, 'In-App Denial Response & Routing')),
      h('div', { class: 'body stack' },
        h('div', { class: 'form-grid' },
          h('label', { class: 'field' }, h('span', {}, 'Error Title'), errTitle),
          h('label', { class: 'field' }, h('span', {}, 'Error Code'), errCode),
          h('label', { class: 'field' }, h('span', {}, 'HTTP Status'), errStatus),
        ),
        h('label', { class: 'field' }, h('span', {}, 'User-Facing Error Message'), errMsg),
        h('div', { class: 'grid-2' },
          h('label', { class: 'field' }, h('span', {}, 'Optional Redirect URL'), errRedirect),
          h('label', { class: 'field' }, h('span', {}, 'Optional Support URL'), errSupport),
        ),
        h('div', { class: 'inline', style: 'justify-content:space-between;flex-wrap:wrap;gap:10px' },
          h('label', { class: 'inline small', style: 'gap:8px;cursor:pointer' }, errRenderHtml, 'Render branded HTML error page for browser requests'),
          h('button', {
            class: 'btn primary sm',
            type: 'button',
            onClick: () => savePolicy({
              denyResponse: {
                title: errTitle.value.trim(),
                code: errCode.value.trim(),
                status: Number(errStatus.value),
                message: errMsg.value.trim(),
                redirectUrl: errRedirect.value.trim() || null,
                supportUrl: errSupport.value.trim() || null,
                renderHtml: errRenderHtml.checked,
              },
            }, 'Updated in-app VPN error response'),
          }, 'Save Error Response'),
        ),
      ),
    );

    // -- Header Inspection & External Threat Providers --
    const hiEnabled = h('input', { type: 'checkbox', checked: policy.headerInspection.enabled });
    const hiProxy = h('input', { type: 'checkbox', checked: policy.headerInspection.flagProxyHeaders });
    const hiXff = h('input', { type: 'checkbox', checked: policy.headerInspection.flagMultiHopXff });
    const hiGeo = h('input', { type: 'checkbox', checked: policy.headerInspection.flagGeoMismatch });
    const hiTz = h('input', { type: 'checkbox', checked: policy.headerInspection.flagTimezoneMismatch });
    const hiMaxHops = h('input', { type: 'number', min: '1', max: '10', value: String(policy.headerInspection.maxTrustedXffHops) });

    const ipqsInput = h('input', { type: 'password', placeholder: policy.providers.ipqsConfigured ? '•••••••• (configured — leave blank to keep)' : 'Optional IPQualityScore API key' });
    const abuseInput = h('input', { type: 'password', placeholder: policy.providers.abuseIpDbConfigured ? '•••••••• (configured — leave blank to keep)' : 'Optional AbuseIPDB API key' });
    const proxyCheckInput = h('input', { type: 'password', placeholder: policy.providers.proxyCheckConfigured ? '•••••••• (configured — leave blank to keep)' : 'Optional ProxyCheck.io API key' });
    const ipHubInput = h('input', { type: 'password', placeholder: policy.providers.ipHubConfigured ? '•••••••• (configured — leave blank to keep)' : 'Optional IPHub API key' });
    const customUrlInput = h('input', { type: 'text', value: policy.providers.customIntelUrl ?? '', placeholder: 'https://intel.example.com/check (HTTPS only)' });

    const intelPanel = h('div', { class: 'panel' },
      h('header', {},
        h('h3', {}, 'Deep Inspection & Enterprise Threat Providers'),
        providerStatusPill,
      ),
      h('div', { class: 'body stack' },
        h('div', { class: 'grid-2' },
          h('div', { class: 'stack' },
            h('strong', { class: 'small', style: 'text-transform:uppercase;letter-spacing:.06em;color:var(--muted)' }, 'HTTP & Leak Heuristics'),
            h('label', { class: 'vpn-check-row small' }, hiEnabled, 'Enable Header Anomaly Inspection'),
            h('label', { class: 'vpn-check-row small' }, hiProxy, 'Flag Via / Forwarded / Proxy-Connection / Tor headers'),
            h('label', { class: 'vpn-check-row small' }, hiXff, 'Flag Multi-Hop X-Forwarded-For chains'),
            h('label', { class: 'vpn-check-row small' }, hiGeo, 'Flag Country / Geo mismatch'),
            h('label', { class: 'vpn-check-row small' }, hiTz, 'Flag Browser Timezone / IP mismatch'),
            h('label', { class: 'field' }, h('span', {}, 'Max Trusted Proxy Hops'), hiMaxHops),
            h('button', {
              class: 'btn sm',
              type: 'button',
              onClick: () => savePolicy({
                headerInspection: {
                  enabled: hiEnabled.checked,
                  flagProxyHeaders: hiProxy.checked,
                  flagMultiHopXff: hiXff.checked,
                  flagGeoMismatch: hiGeo.checked,
                  flagTimezoneMismatch: hiTz.checked,
                  maxTrustedXffHops: Number(hiMaxHops.value),
                },
              }, 'Saved header inspection settings'),
            }, 'Save Heuristics'),
          ),
          h('div', { class: 'stack' },
            h('strong', { class: 'small', style: 'text-transform:uppercase;letter-spacing:.06em;color:var(--muted)' }, 'External API Keys (encrypted at rest)'),
            h('label', { class: 'field' }, h('span', {}, 'IPQualityScore Key'), ipqsInput),
            h('label', { class: 'field' }, h('span', {}, 'AbuseIPDB Key'), abuseInput),
            h('label', { class: 'field' }, h('span', {}, 'ProxyCheck.io Key'), proxyCheckInput),
            h('label', { class: 'field' }, h('span', {}, 'IPHub Key'), ipHubInput),
            h('label', { class: 'field' }, h('span', {}, 'Custom HTTPS Intel URL'), customUrlInput),
            h('button', {
              class: 'btn sm',
              type: 'button',
              onClick: () => {
                const providers = { customIntelUrl: customUrlInput.value.trim() || null };
                if (ipqsInput.value) providers.ipqsApiKey = ipqsInput.value.trim();
                if (abuseInput.value) providers.abuseIpDbApiKey = abuseInput.value.trim();
                if (proxyCheckInput.value) providers.proxyCheckApiKey = proxyCheckInput.value.trim();
                if (ipHubInput.value) providers.ipHubApiKey = ipHubInput.value.trim();
                savePolicy({ providers }, 'Saved threat-intel provider configuration');
              },
            }, 'Save Provider Keys'),
          ),
        ),
      ),
    );

    // -- Rules Manager --
    const ruleType = h('select', {},
      h('option', { value: 'cidr' }, 'CIDR'),
      h('option', { value: 'ip' }, 'IP'),
      h('option', { value: 'asn' }, 'ASN'),
      h('option', { value: 'country' }, 'Country'),
    );
    const ruleVal = h('input', { type: 'text', placeholder: 'e.g. 203.0.113.0/24 or AS16509' });
    const ruleAction = h('select', {},
      h('option', { value: 'bypass' }, 'BYPASS (Own VPN / Partner)'),
      h('option', { value: 'allow' }, 'ALLOW (Whitelist)'),
      h('option', { value: 'deny' }, 'DENY (Always Block)'),
    );
    const ruleLabel = h('input', { type: 'text', placeholder: 'Label (e.g. HQ Corporate VPN)' });

    const rulesPanel = h('div', { class: 'panel' },
      h('header', {},
        h('h3', {}, 'Allow / Bypass / Deny Rules'),
        h('span', { class: 'muted small' }, 'Evaluated before threat intelligence checks'),
      ),
      h('div', { class: 'body stack' },
        h('form', {
          class: 'form-grid',
          onSubmit: async (e) => {
            e.preventDefault();
            try {
              const res = await api.post('/api/v1/admin/vpn-policy/rules', {
                type: ruleType.value,
                value: ruleVal.value.trim(),
                action: ruleAction.value,
                label: ruleLabel.value.trim(),
              });
              policy.rules = [res.rule, ...policy.rules];
              toast('Rule added');
              rerender();
            } catch (err) {
              toast(err.message || 'Could not add rule', 'err');
            }
          },
        },
          h('label', { class: 'field' }, h('span', {}, 'Type'), ruleType),
          h('label', { class: 'field' }, h('span', {}, 'Value'), ruleVal),
          h('label', { class: 'field' }, h('span', {}, 'Action'), ruleAction),
          h('label', { class: 'field' }, h('span', {}, 'Label'), ruleLabel),
          h('div', { style: 'display:flex;align-items:flex-end' },
            h('button', { class: 'btn primary sm', type: 'submit' }, 'Add Rule'),
          ),
        ),
        policy.rules.length === 0
          ? h('div', { class: 'notice muted small' }, 'No custom rules yet. Your live StrictProxy fleet exit nodes bypass automatically when Own VPN Bypass is enabled.')
          : h('div', { class: 'table-wrap' },
              h('table', { class: 'vpn-cards-table' },
                h('thead', {},
                  h('tr', {}, h('th', {}, 'Type'), h('th', {}, 'Value'), h('th', {}, 'Action'), h('th', {}, 'Label'), h('th', { class: 'right' }, 'Remove')),
                ),
                h('tbody', {},
                  ...policy.rules.map((r) =>
                    h('tr', {},
                      h('td', { 'data-label': 'Type' }, h('code', {}, r.type.toUpperCase())),
                      h('td', { 'data-label': 'Value', style: 'font-family:var(--mono);overflow-wrap:anywhere' }, r.value),
                      h('td', { 'data-label': 'Action' }, h('span', { class: `vpn-pill ${r.action === 'deny' ? 'bad' : 'ok'}` }, r.action.toUpperCase())),
                      h('td', { 'data-label': 'Label' }, r.label || '—'),
                      h('td', { class: 'right card-full', 'data-label': 'Remove' },
                        h('button', {
                          class: 'btn sm danger',
                          type: 'button',
                          onClick: async () => {
                            try {
                              await api.del(`/api/v1/admin/vpn-policy/rules/${r.id}`);
                              policy.rules = policy.rules.filter((x) => x.id !== r.id);
                              toast('Rule removed');
                              rerender();
                            } catch (err) {
                              toast(err.message, 'err');
                            }
                          },
                        }, 'Delete'),
                      ),
                    ),
                  ),
                ),
              ),
            ),
      ),
    );

    // -- Per-Site Override Selector --
    const siteSelect = h('select', {
      value: selectedSiteId,
      onChange: async (e) => {
        selectedSiteId = e.target.value;
        siteOverride = null;
        if (selectedSiteId) {
          try {
            const res = await api.get(`/api/v1/admin/vpn-policy/sites/${selectedSiteId}`);
            siteOverride = res.override;
          } catch (err) {
            toast(err.message, 'err');
          }
        }
        rerender();
      },
    },
      h('option', { value: '', selected: !selectedSiteId }, 'Global policy (select a site key to override)'),
      ...keys.map((k) => h('option', { value: k.id, selected: k.id === selectedSiteId }, `${k.name} (${k.keyPrefix})`)),
    );

    const siteEnabled = h('input', { type: 'checkbox', checked: Boolean(siteOverride?.enabled) });
    const siteMode = h('select', {},
      h('option', { value: '', selected: !siteOverride?.mode }, 'Inherit Global Mode'),
      ...MODES.map((m) => h('option', { value: m.id, selected: siteOverride?.mode === m.id }, m.label)),
    );
    const siteOwnBypass = h('select', {},
      h('option', { value: '', selected: siteOverride?.allowOwnVpnBypass === undefined }, 'Inherit Global'),
      h('option', { value: 'true', selected: siteOverride?.allowOwnVpnBypass === true }, 'Allow Own VPN Bypass'),
      h('option', { value: 'false', selected: siteOverride?.allowOwnVpnBypass === false }, 'Block Own VPN Bypass'),
    );

    const sitePanel = keys.length > 0
      ? h('div', { class: 'panel' },
          h('header', {}, h('h3', {}, 'Per-Site Policy Override (Gatekeeper Key)')),
          h('div', { class: 'body stack' },
            h('label', { class: 'field' }, h('span', {}, 'Target Site Key'), siteSelect),
            selectedSiteId
              ? h('div', { class: 'stack' },
                  h('label', { class: 'inline small', style: 'gap:8px;cursor:pointer' }, siteEnabled, 'Enable override for this site'),
                  h('div', { class: 'grid-2' },
                    h('label', { class: 'field' }, h('span', {}, 'Mode Override'), siteMode),
                    h('label', { class: 'field' }, h('span', {}, 'Own VPN Bypass'), siteOwnBypass),
                  ),
                  h('div', {},
                    h('button', {
                      class: 'btn primary sm',
                      type: 'button',
                      onClick: async () => {
                        try {
                          const payload = {
                            enabled: siteEnabled.checked,
                            mode: siteMode.value || null,
                            allowOwnVpnBypass: siteOwnBypass.value === '' ? undefined : siteOwnBypass.value === 'true',
                          };
                          const res = await api.put(`/api/v1/admin/vpn-policy/sites/${selectedSiteId}`, payload);
                          siteOverride = res.override;
                          toast('Per-site VPN override saved');
                        } catch (err) {
                          toast(err.message, 'err');
                        }
                      },
                    }, 'Save Site Override'),
                  ),
                )
              : null,
          ),
        )
      : null;

    // -- SDK Integration Snippets (targeted tab updates, no full rerender) --
    const snippets = sdkSnippets(location.origin);
    const snippetTabButtons = ['express', 'nextjs', 'python'].map((tab) =>
      h('button', {
        type: 'button',
        class: `btn sm${activeSnippetTab === tab ? ' primary' : ''}`,
        onClick: () => {
          activeSnippetTab = tab;
          snippetTabButtons.forEach((btn, i) => {
            const id = ['express', 'nextjs', 'python'][i];
            btn.classList.toggle('primary', id === tab);
          });
          mount(snippetSlot, h('pre', { class: 'copy' }, snippets[activeSnippetTab]));
        },
      }, tab === 'express' ? 'Express / Node' : tab === 'nextjs' ? 'Next.js' : 'Python'),
    );
    mount(snippetSlot, h('pre', { class: 'copy' }, snippets[activeSnippetTab]));

    const sdkPanel = h('div', { class: 'panel' },
      h('header', {},
        h('h3', {}, 'SDK Enforcement Integration'),
        h('div', { class: 'inline', style: 'gap:6px;flex-wrap:wrap' }, ...snippetTabButtons),
      ),
      h('div', { class: 'body stack' },
        snippetSlot,
        h('div', {},
          h('button', {
            class: 'btn sm',
            type: 'button',
            onClick: () => copyText(snippets[activeSnippetTab]),
          }, 'Copy Snippet'),
        ),
      ),
    );

    // -- Enforcement Events Table (targeted filter update + mobile cards) --
    const buildEventsTable = () => {
      const filteredEvents = eventFilter
        ? events.filter((e) => e.verdict === eventFilter)
        : events;
      return filteredEvents.length === 0
        ? h('div', { class: 'notice muted small', style: 'margin:14px' }, 'No VPN check events yet. Run the simulator or hit /vpn-demo to generate real enforcement events.')
        : h('table', { class: 'vpn-cards-table' },
            h('thead', {},
              h('tr', {},
                h('th', {}, 'Verdict'),
                h('th', {}, 'Client IP'),
                h('th', {}, 'Risk'),
                h('th', {}, 'Category'),
                h('th', {}, 'Site / Source'),
                h('th', { class: 'right' }, 'When'),
              ),
            ),
            h('tbody', {},
              ...filteredEvents.map((ev) =>
                h('tr', {},
                  h('td', { class: 'card-lead' }, verdictPill(ev.verdict)),
                  h('td', { 'data-label': 'Client IP', style: 'font-family:var(--mono);overflow-wrap:anywhere' }, ev.clientIp || '—'),
                  h('td', { 'data-label': 'Risk', style: 'font-family:var(--mono)' }, `${ev.riskScore}/100`),
                  h('td', { 'data-label': 'Category' }, String(ev.category || 'clean').replace(/_/g, ' ')),
                  h('td', { 'data-label': 'Source', class: 'muted small' }, ev.siteName || 'Controller'),
                  h('td', { 'data-label': 'When', class: 'right muted small' }, ago(ev.createdAt)),
                ),
              ),
            ),
          );
    };
    mount(eventsBodySlot, buildEventsTable());

    const eventsPanel = h('div', { class: 'panel' },
      h('header', {},
        h('h3', {}, 'Recent Enforcement Events'),
        h('div', { class: 'inline', style: 'gap:8px;width:auto' },
          h('select', {
            value: eventFilter,
            'aria-label': 'Filter events by verdict',
            onChange: (e) => {
              eventFilter = e.target.value;
              mount(eventsBodySlot, buildEventsTable());
            },
          },
            h('option', { value: '', selected: eventFilter === '' }, 'All Verdicts'),
            h('option', { value: 'deny_vpn_detected', selected: eventFilter === 'deny_vpn_detected' }, 'Denied (VPN)'),
            h('option', { value: 'bypass_own_vpn', selected: eventFilter === 'bypass_own_vpn' }, 'Bypassed (Own VPN)'),
            h('option', { value: 'monitor_flagged', selected: eventFilter === 'monitor_flagged' }, 'Monitor Flagged'),
            h('option', { value: 'allow', selected: eventFilter === 'allow' }, 'Allowed Clean'),
          ),
        ),
      ),
      h('div', { class: 'table-wrap' }, eventsBodySlot),
    );

    const fleetNote = fleetIps.length > 0
      ? h('div', { class: 'panel' },
          h('header', {}, h('h3', {}, 'Authorized StrictProxy Bypass Exit IPs')),
          h('div', { class: 'body inline', style: 'flex-wrap:wrap;gap:8px' },
            ...fleetIps.map((fip) => h('code', { class: 'vpn-ip-chip' }, fip)),
          ),
        )
      : null;

    // -- Sticky Section Tabs (cuts mobile scroll depth cleanly without losing state) --
    const tabPanels = {
      flow: h('div', { class: 'vpn-tab-panel', hidden: activeSectionTab !== 'flow' }, flowPanel, controlsPanel, fleetNote),
      simulator: h('div', { class: 'vpn-tab-panel', hidden: activeSectionTab !== 'simulator' }, simPanel),
      rules: h('div', { class: 'vpn-tab-panel', hidden: activeSectionTab !== 'rules' }, rulesPanel, sitePanel),
      intel: h('div', { class: 'vpn-tab-panel', hidden: activeSectionTab !== 'intel' }, denyPanel, intelPanel),
      events: h('div', { class: 'vpn-tab-panel', hidden: activeSectionTab !== 'events' }, eventsPanel, sdkPanel),
    };

    const tabButtons = SECTION_TABS.map((t) =>
      h('button', {
        type: 'button',
        role: 'tab',
        'aria-selected': String(activeSectionTab === t.id),
        class: `vpn-tab${activeSectionTab === t.id ? ' active' : ''}`,
        onClick: () => {
          activeSectionTab = t.id;
          tabButtons.forEach((btn, idx) => {
            const selected = SECTION_TABS[idx].id === t.id;
            btn.classList.toggle('active', selected);
            btn.setAttribute('aria-selected', String(selected));
          });
          Object.entries(tabPanels).forEach(([id, el]) => {
            el.hidden = id !== t.id;
          });
        },
      }, t.label),
    );

    const tabBar = h('nav', { class: 'vpn-tabs', role: 'tablist', 'aria-label': 'VPN Shield sections' }, ...tabButtons);

    mount(host, header, statsSlot, tabBar, tabPanels.flow, tabPanels.simulator, tabPanels.rules, tabPanels.intel, tabPanels.events);
  };

  rerender();
  return host;
}
