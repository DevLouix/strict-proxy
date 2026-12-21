/**
 * Unit tests for Enterprise VPN Detection, StrictProxy Bypass & SDK enforcement.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  defaultVpnPolicy,
  evaluateVpnPolicy,
  ipMatchesCidr,
  normalizeAsn,
  renderVpnDeniedHtml,
} from '../../packages/types/src/main.js';
import {
  defaultSdkVpnPolicy,
  evaluateLocalVpnShield,
  matchCidr,
} from '../../packages/gatekeeper/src/vpn-shield.js';

describe('CIDR & ASN matching', () => {
  it('matches IPv4 CIDRs accurately', () => {
    assert.equal(ipMatchesCidr('185.220.101.4', '185.220.100.0/22'), true);
    assert.equal(ipMatchesCidr('185.220.104.1', '185.220.100.0/22'), false);
    assert.equal(matchCidr('193.218.118.42', '193.218.118.0/24'), true);
    assert.equal(matchCidr('193.218.119.42', '193.218.118.0/24'), false);
  });

  it('matches IPv6 CIDRs accurately', () => {
    assert.equal(ipMatchesCidr('2001:db8::1', '2001:db8::/32'), true);
    assert.equal(ipMatchesCidr('2001:db9::1', '2001:db8::/32'), false);
  });

  it('normalizes ASN formats', () => {
    assert.equal(normalizeAsn('16509'), 'AS16509');
    assert.equal(normalizeAsn('as39351'), 'AS39351');
    assert.equal(normalizeAsn('invalid'), null);
  });
});

describe('Enterprise VPN Policy Flow', () => {
  it('allows own StrictProxy fleet exit node to bypass VPN blocking', () => {
    const policy = defaultVpnPolicy();
    const res = evaluateVpnPolicy(policy, {
      ip: '198.51.100.10',
      fleetIps: ['198.51.100.10'],
    });
    assert.equal(res.allowed, true);
    assert.equal(res.isOwnVpn, true);
    assert.equal(res.bypassed, true);
    assert.equal(res.verdict, 'bypass_own_vpn');
  });

  it('blocks own StrictProxy VPN when admin disables own-VPN bypass', () => {
    const policy = defaultVpnPolicy();
    policy.allowOwnVpnBypass = false;
    const res = evaluateVpnPolicy(policy, {
      ip: '198.51.100.10',
      fleetIps: ['198.51.100.10'],
    });
    assert.equal(res.allowed, false);
    assert.equal(res.verdict, 'deny_vpn_detected');
    assert.equal(res.httpStatus, 403);
    assert.equal(res.errorCode, 'VPN_DETECTED_ACCESS_DENIED');
  });

  it('enforces entitlement token requirement when enabled for own VPN bypass', () => {
    const policy = defaultVpnPolicy();
    policy.requireEntitlementForOwnVpn = true;
    const withoutToken = evaluateVpnPolicy(policy, {
      ip: '198.51.100.10',
      fleetIps: ['198.51.100.10'],
      hasValidOwnEntitlement: false,
    });
    assert.equal(withoutToken.allowed, false);
    assert.equal(withoutToken.verdict, 'deny_vpn_detected');

    const withToken = evaluateVpnPolicy(policy, {
      ip: '198.51.100.10',
      fleetIps: ['198.51.100.10'],
      hasValidOwnEntitlement: true,
      entitlementTier: 'pro',
    });
    assert.equal(withToken.allowed, true);
    assert.equal(withToken.bypassed, true);
  });

  it('blocks commercial VPN (Mullvad) and Tor exit nodes with 403', () => {
    const policy = defaultVpnPolicy();
    const mullvad = evaluateVpnPolicy(policy, { ip: '193.218.118.42', fleetIps: ['198.51.100.10'] });
    assert.equal(mullvad.allowed, false);
    assert.equal(mullvad.category, 'commercial_vpn');
    assert.equal(mullvad.httpStatus, 403);

    const tor = evaluateVpnPolicy(policy, { ip: '185.220.101.4', fleetIps: ['198.51.100.10'] });
    assert.equal(tor.allowed, false);
    assert.equal(tor.category, 'tor');
    assert.ok(tor.riskScore >= 95);
  });

  it('respects monitor mode (flags without blocking)', () => {
    const policy = defaultVpnPolicy();
    policy.mode = 'monitor';
    const res = evaluateVpnPolicy(policy, { ip: '185.220.101.4' });
    assert.equal(res.allowed, true);
    assert.equal(res.isVpn, true);
    assert.equal(res.verdict, 'monitor_flagged');
  });

  it('respects strict_fleet_only mode', () => {
    const policy = defaultVpnPolicy();
    policy.mode = 'strict_fleet_only';
    const clean = evaluateVpnPolicy(policy, { ip: '73.162.14.9', fleetIps: ['198.51.100.10'] });
    assert.equal(clean.allowed, false);
    assert.equal(clean.verdict, 'deny_vpn_detected');

    const own = evaluateVpnPolicy(policy, { ip: '198.51.100.10', fleetIps: ['198.51.100.10'] });
    assert.equal(own.allowed, true);
    assert.equal(own.bypassed, true);
  });

  it('honors admin allow/bypass and deny rules before threat intel', () => {
    const policy = defaultVpnPolicy();
    policy.rules = [
      {
        id: '1',
        type: 'ip',
        value: '193.218.118.42',
        action: 'bypass',
        label: 'Approved Partner Exit',
        enabled: true,
        createdAt: new Date().toISOString(),
      },
    ];
    const res = evaluateVpnPolicy(policy, { ip: '193.218.118.42' });
    assert.equal(res.allowed, true);
    assert.equal(res.bypassed, true);
  });

  it('detects proxy headers and multi-hop forwarding chains', () => {
    const policy = defaultVpnPolicy();
    const res = evaluateVpnPolicy(policy, {
      ip: '73.162.14.9',
      headers: {
        via: '1.1 proxy.internal',
        'x-forwarded-for': '198.51.100.1, 203.0.113.2, 10.0.0.1, 73.162.14.9',
      },
    });
    assert.ok(res.signals.length >= 2);
    assert.equal(res.verdict, 'monitor_flagged');
  });

  it('applies per-site policy overrides', () => {
    const policy = defaultVpnPolicy();
    const res = evaluateVpnPolicy(policy, {
      ip: '198.51.100.10',
      fleetIps: ['198.51.100.10'],
      siteOverride: {
        siteId: 'site-1',
        enabled: true,
        allowOwnVpnBypass: false,
        denyTitle: 'Site-Specific Block',
        updatedAt: new Date().toISOString(),
      },
    });
    assert.equal(res.allowed, false);
    assert.equal(res.errorTitle, 'Site-Specific Block');
  });

  it('escapes HTML safely in branded error screen', () => {
    const html = renderVpnDeniedHtml({
      errorTitle: 'VPN Detected <script>alert(1)</script>',
      errorMessage: 'Access denied',
      errorCode: 'VPN_DETECTED_ACCESS_DENIED',
      ip: '193.218.118.42',
      riskScore: 92,
      category: 'commercial_vpn',
    });
    assert.equal(html.includes('<script>alert(1)</script>'), false);
    assert.equal(html.includes('&lt;script&gt;alert(1)&lt;/script&gt;'), true);
  });
});

describe('Gatekeeper SDK local VPN Shield', () => {
  it('bypasses own fleet IP and denies Tor with branded HTML', () => {
    const policy = defaultSdkVpnPolicy();
    const fleetIps = new Set(['198.51.100.10']);

    const own = evaluateLocalVpnShield({ ip: '198.51.100.10', fleetIps, policy });
    assert.equal(own.allowed, true);
    assert.equal(own.bypassed, true);

    const tor = evaluateLocalVpnShield({ ip: '185.220.101.4', fleetIps, policy });
    assert.equal(tor.allowed, false);
    assert.equal(tor.status, 403);
    assert.equal(tor.code, 'VPN_DETECTED_ACCESS_DENIED');
    assert.ok(tor.html && tor.html.includes('VPN Detected'));
  });
});
