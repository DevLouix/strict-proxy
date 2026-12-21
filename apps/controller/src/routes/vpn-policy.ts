/**
 * Enterprise VPN Check Policy & Enforcement routes.
 *
 * - Public (Ed25519-signed):
 *   GET    /api/v1/network/vpn-policy
 *   GET    /vpn-denied                 (live branded in-app error page preview)
 *
 * - Site SDK (`sp_gk_...` authenticated):
 *   POST   /api/v1/gatekeeper/vpn-check
 *
 * - Admin console (JWT + admin role required):
 *   GET    /api/v1/admin/vpn-policy
 *   PUT    /api/v1/admin/vpn-policy
 *   POST   /api/v1/admin/vpn-policy/rules
 *   DELETE /api/v1/admin/vpn-policy/rules/:id
 *   GET    /api/v1/admin/vpn-policy/sites/:keyId
 *   PUT    /api/v1/admin/vpn-policy/sites/:keyId
 *   POST   /api/v1/admin/vpn-policy/simulate
 *   GET    /api/v1/admin/vpn-policy/events
 */
import { Router, type Request, type Response } from 'express';
import {
  evaluateVpnPolicy,
  normalizeIpAddress,
  renderVpnDeniedHtml,
  type VpnEvaluateInput,
  type VpnPolicyConfig,
} from '@strict-proxy/types';
import type { Db } from '../db/client.js';
import type { ControllerConfig } from '../env.js';
import { asyncHandler, requireJwt } from '../middleware.js';
import { auditActor, recordAudit } from '../services/audit.js';
import { verifyGatekeeperKey, type VerifiedGatekeeperSite } from '../services/gatekeeper-keys.js';
import {
  VPN_SECRET_KEYS,
  applyPolicyPatch,
  createDbVpnCheckStore,
  lookupExternalVpnIntel,
  normalizeSiteOverride,
  normalizeVpnRuleInput,
  signVpnPolicyBundle,
  type VpnCheckStore,
} from '../services/vpn-check.js';

export interface VpnPolicyRouterCtx {
  cfg: ControllerConfig;
  db?: Db;
  store?: VpnCheckStore;
  verifySiteKey?: (rawKey: string | undefined, clientIp?: string | null) => Promise<VerifiedGatekeeperSite | null>;
  recordAuditFn?: (req: Request, entry: { action: string; targetType: string; targetId?: string; summary: string; metadata?: Record<string, unknown> }) => Promise<void>;
  requireAdminMiddleware?: Array<(req: Request, res: Response, next: () => void) => void>;
}

function extractPresentedKey(req: Request): string | undefined {
  const auth = req.header('authorization');
  if (auth && /^bearer\s+/i.test(auth)) {
    const token = auth.replace(/^bearer\s+/i, '').trim();
    if (token) return token;
  }
  const direct = req.header('x-gatekeeper-key') ?? req.header('x-api-key');
  return direct?.trim() || undefined;
}

function requestClientIp(req: Request): string | null {
  const raw = req.ip || req.socket?.remoteAddress || null;
  if (!raw) return null;
  return normalizeIpAddress(raw);
}

function sanitizeHeaders(raw: unknown): Record<string, string | string[] | undefined> {
  if (!raw || typeof raw !== 'object') return {};
  const out: Record<string, string | string[] | undefined> = {};
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    const key = k.trim().toLowerCase();
    if (!key || key.length > 64) continue;
    if (typeof v === 'string') out[key] = v.slice(0, 512);
    else if (Array.isArray(v)) out[key] = v.filter((x): x is string => typeof x === 'string').slice(0, 8).map((s) => s.slice(0, 256));
  }
  return out;
}

export function buildVpnPolicyRouter(ctx: VpnPolicyRouterCtx): Router {
  const router = Router();
  const store = ctx.store ?? createDbVpnCheckStore(ctx.db!, ctx.cfg);

  const verifySite = ctx.verifySiteKey ?? (async (rawKey, ip) => verifyGatekeeperKey(ctx.db!, rawKey, ip));

  const audit = ctx.recordAuditFn ?? (async (req, entry) => {
    if (!ctx.db) return;
    await recordAudit(ctx.db, {
      ...auditActor(req),
      ...entry,
    });
  });

  const adminOnly = ctx.requireAdminMiddleware ?? [
    requireJwt(ctx.cfg, ctx.db!),
    (req: Request, res: Response, next: () => void) => {
      if (req.auth?.role !== 'admin') {
        res.status(403).json({ error: 'administrator access required', code: 'FORBIDDEN' });
        return;
      }
      next();
    },
  ];

  // -- Public Ed25519-signed VPN Policy bundle -------------------------------
  router.get(
    '/api/v1/network/vpn-policy',
    asyncHandler(async (_req: Request, res: Response) => {
      res.setHeader('Cache-Control', 'public, max-age=60');
      const [policy, fleetIps] = await Promise.all([store.getPolicy(), store.getFleetIps()]);
      const bundle = signVpnPolicyBundle(ctx.cfg, policy, fleetIps, null, 300);
      res.json(bundle);
    }),
  );

  // -- Branded HTML error page preview (for SDK redirects / iframe preview) --
  router.get(
    '/vpn-denied',
    asyncHandler(async (req: Request, res: Response) => {
      res.setHeader('Cache-Control', 'no-store');
      const policy = await store.getPolicy();
      const html = renderVpnDeniedHtml({
        errorTitle: policy.denyResponse.title,
        errorMessage: policy.denyResponse.message,
        errorCode: policy.denyResponse.code,
        ip: typeof req.query.ip === 'string' ? req.query.ip : requestClientIp(req),
        riskScore: typeof req.query.score === 'string' ? Number(req.query.score) || 92 : 92,
        category: typeof req.query.category === 'string' ? req.query.category : 'commercial_vpn',
        provider: typeof req.query.provider === 'string' ? req.query.provider : 'Commercial VPN Exit Node',
        supportUrl: policy.denyResponse.supportUrl,
      });
      res.status(policy.denyResponse.status).type('html').send(html);
    }),
  );

  // -- Site SDK real-time enterprise VPN check endpoint ----------------------
  router.post(
    '/api/v1/gatekeeper/vpn-check',
    asyncHandler(async (req: Request, res: Response) => {
      res.setHeader('Cache-Control', 'no-store');
      const presented = extractPresentedKey(req);
      const site = await verifySite(presented, requestClientIp(req));
      if (!site) {
        res.status(401).json({
          error: 'Invalid, revoked, or expired Gatekeeper site key.',
          code: 'GATEKEEPER_KEY_INVALID',
        });
        return;
      }

      const body = (req.body && typeof req.body === 'object' ? req.body : {}) as Record<string, unknown>;
      const rawIp = typeof body.ip === 'string' ? body.ip : requestClientIp(req);
      const normalizedIp = rawIp ? normalizeIpAddress(rawIp) : null;

      const [policy, fleetIps, siteOverride, secrets] = await Promise.all([
        store.getPolicy(),
        store.getFleetIps(),
        store.getSiteOverride(site.id),
        store.getProviderSecrets(),
      ]);

      const providerIntel =
        normalizedIp && !fleetIps.includes(normalizedIp) && policy.mode !== 'off'
          ? await lookupExternalVpnIntel(normalizedIp, policy, secrets)
          : [];

      const input: VpnEvaluateInput = {
        ip: normalizedIp,
        headers: sanitizeHeaders(body.headers),
        fleetIps,
        hasValidOwnEntitlement: Boolean(body.hasValidOwnEntitlement),
        entitlementTier: typeof body.entitlementTier === 'string' ? body.entitlementTier : null,
        asn: typeof body.asn === 'string' ? body.asn : null,
        country: typeof body.country === 'string' ? body.country : null,
        clientTimezone: typeof body.clientTimezone === 'string' ? body.clientTimezone : null,
        expectedCountry: typeof body.expectedCountry === 'string' ? body.expectedCountry : null,
        providerIntel,
        siteId: site.id,
        siteOverride,
      };

      const evaluation = evaluateVpnPolicy(policy, input);

      await store.recordEvent({
        siteKeyId: site.id,
        siteName: site.name,
        clientIp: evaluation.ip,
        verdict: evaluation.verdict,
        allowed: evaluation.allowed,
        isVpn: evaluation.isVpn,
        isOwnVpn: evaluation.isOwnVpn,
        bypassed: evaluation.bypassed,
        riskScore: evaluation.riskScore,
        riskLevel: evaluation.riskLevel,
        category: evaluation.category,
        policyMode: evaluation.policyMode,
        asn: evaluation.asn,
        country: evaluation.country,
        signals: evaluation.signals,
        requestPath: typeof body.path === 'string' ? body.path.slice(0, 240) : null,
        userAgent: typeof body.userAgent === 'string' ? body.userAgent.slice(0, 240) : null,
      });

      const html = !evaluation.allowed && policy.denyResponse.renderHtml
        ? renderVpnDeniedHtml({ ...evaluation, supportUrl: policy.denyResponse.supportUrl })
        : null;

      res.json({
        ...evaluation,
        site: { id: site.id, name: site.name, keyPrefix: site.keyPrefix },
        ...(html ? { html } : {}),
      });
    }),
  );

  // -- Admin VPN Policy Management -------------------------------------------
  router.get(
    '/api/v1/admin/vpn-policy',
    ...adminOnly,
    asyncHandler(async (_req: Request, res: Response) => {
      res.setHeader('Cache-Control', 'no-store');
      const [policy, fleetIps, stats, events] = await Promise.all([
        store.getPolicy(),
        store.getFleetIps(),
        store.getStats(),
        store.listEvents({ limit: 30 }),
      ]);
      res.json({
        policy,
        fleetCount: fleetIps.length,
        fleetIps,
        stats,
        events,
      });
    }),
  );

  router.put(
    '/api/v1/admin/vpn-policy',
    ...adminOnly,
    asyncHandler(async (req: Request, res: Response) => {
      res.setHeader('Cache-Control', 'no-store');
      const current = await store.getPolicy();
      let updated: VpnPolicyConfig;
      try {
        updated = applyPolicyPatch(current, req.body, req.auth?.sub ?? null);
      } catch (err) {
        res.status(400).json({ error: (err as Error).message, code: 'VALIDATION_ERROR' });
        return;
      }

      // Persist encrypted provider API keys when explicitly supplied in payload.
      const body = (req.body && typeof req.body === 'object' ? req.body : {}) as Record<string, unknown>;
      const providersObj =
        body.providers && typeof body.providers === 'object'
          ? (body.providers as Record<string, unknown>)
          : null;
      if (providersObj) {
        const keyMap: Array<[keyof typeof VPN_SECRET_KEYS, string]> = [
          ['ipqs', 'ipqsApiKey'],
          ['abuseIpDb', 'abuseIpDbApiKey'],
          ['proxyCheck', 'proxyCheckApiKey'],
          ['ipHub', 'ipHubApiKey'],
          ['customToken', 'customIntelToken'],
        ];
        for (const [secretKey, field] of keyMap) {
          if (typeof providersObj[field] === 'string') {
            await store.setProviderSecret(secretKey, providersObj[field] as string, req.auth?.sub ?? null);
          }
        }
      }

      const saved = await store.savePolicy(updated, req.auth?.sub ?? null);
      await audit(req, {
        action: 'vpn_policy.updated',
        targetType: 'vpn_policy',
        summary: `Updated VPN Shield policy (mode: ${saved.mode}, ownVpnBypass: ${saved.allowOwnVpnBypass}, threshold: ${saved.riskThreshold})`,
        metadata: {
          mode: saved.mode,
          allowOwnVpnBypass: saved.allowOwnVpnBypass,
          riskThreshold: saved.riskThreshold,
          version: saved.version,
        },
      });
      res.json({ policy: saved });
    }),
  );

  router.post(
    '/api/v1/admin/vpn-policy/rules',
    ...adminOnly,
    asyncHandler(async (req: Request, res: Response) => {
      res.setHeader('Cache-Control', 'no-store');
      let input;
      try {
        input = normalizeVpnRuleInput(req.body);
      } catch (err) {
        res.status(400).json({ error: (err as Error).message, code: 'VALIDATION_ERROR' });
        return;
      }
      const rule = await store.addRule(input, req.auth?.sub ?? null);
      await audit(req, {
        action: 'vpn_policy.rule_created',
        targetType: 'vpn_policy_rule',
        targetId: rule.id,
        summary: `Added VPN rule: ${rule.type.toUpperCase()} ${rule.value} → ${rule.action.toUpperCase()}`,
        metadata: { type: rule.type, value: rule.value, action: rule.action },
      });
      res.status(201).json({ rule });
    }),
  );

  router.delete(
    '/api/v1/admin/vpn-policy/rules/:id',
    ...adminOnly,
    asyncHandler(async (req: Request, res: Response) => {
      const id = String(req.params.id ?? '');
      const deleted = await store.deleteRule(id);
      if (!deleted) {
        res.status(404).json({ error: 'VPN policy rule not found', code: 'NOT_FOUND' });
        return;
      }
      await audit(req, {
        action: 'vpn_policy.rule_deleted',
        targetType: 'vpn_policy_rule',
        targetId: id,
        summary: `Deleted VPN policy rule ${id}`,
      });
      res.json({ ok: true });
    }),
  );

  router.get(
    '/api/v1/admin/vpn-policy/sites/:keyId',
    ...adminOnly,
    asyncHandler(async (req: Request, res: Response) => {
      res.setHeader('Cache-Control', 'no-store');
      const keyId = String(req.params.keyId ?? '');
      const override = await store.getSiteOverride(keyId);
      res.json({ override });
    }),
  );

  router.put(
    '/api/v1/admin/vpn-policy/sites/:keyId',
    ...adminOnly,
    asyncHandler(async (req: Request, res: Response) => {
      res.setHeader('Cache-Control', 'no-store');
      const keyId = String(req.params.keyId ?? '');
      let override;
      try {
        override = normalizeSiteOverride(keyId, req.body);
      } catch (err) {
        res.status(400).json({ error: (err as Error).message, code: 'VALIDATION_ERROR' });
        return;
      }
      const saved = await store.saveSiteOverride(override, req.auth?.sub ?? null);
      await audit(req, {
        action: 'vpn_policy.site_override_updated',
        targetType: 'gatekeeper_key',
        targetId: keyId,
        summary: `Updated VPN Shield override for site ${keyId} (enabled: ${saved.enabled})`,
        metadata: { enabled: saved.enabled, mode: saved.mode ?? 'inherit' },
      });
      res.json({ override: saved });
    }),
  );

  // -- Interactive Admin Flow Simulator (dry-run or log event) ---------------
  router.post(
    '/api/v1/admin/vpn-policy/simulate',
    ...adminOnly,
    asyncHandler(async (req: Request, res: Response) => {
      res.setHeader('Cache-Control', 'no-store');
      const body = (req.body && typeof req.body === 'object' ? req.body : {}) as Record<string, unknown>;
      const [policy, liveFleetIps] = await Promise.all([store.getPolicy(), store.getFleetIps()]);
      const simulateOwnVpn = Boolean(body.simulateOwnVpn);
      const inputIp = typeof body.ip === 'string' && body.ip.trim() ? normalizeIpAddress(body.ip.trim()) : null;
      const fleetIps = simulateOwnVpn && inputIp
        ? [...new Set([...liveFleetIps, inputIp])]
        : liveFleetIps;

      const siteId = typeof body.siteId === 'string' && body.siteId.trim() ? body.siteId.trim() : null;
      const siteOverride = siteId ? await store.getSiteOverride(siteId) : null;

      const evaluation = evaluateVpnPolicy(policy, {
        ip: inputIp,
        headers: sanitizeHeaders(body.headers),
        fleetIps,
        hasValidOwnEntitlement: Boolean(body.hasValidOwnEntitlement),
        entitlementTier: typeof body.entitlementTier === 'string' ? body.entitlementTier : null,
        asn: typeof body.asn === 'string' ? body.asn : null,
        country: typeof body.country === 'string' ? body.country : null,
        clientTimezone: typeof body.clientTimezone === 'string' ? body.clientTimezone : null,
        expectedCountry: typeof body.expectedCountry === 'string' ? body.expectedCountry : null,
        siteId,
        siteOverride,
      });

      if (body.recordEvent === true) {
        await store.recordEvent({
          siteKeyId: siteId,
          siteName: siteId ? 'Site Override Sim' : 'Admin Flow Simulator',
          clientIp: evaluation.ip,
          verdict: evaluation.verdict,
          allowed: evaluation.allowed,
          isVpn: evaluation.isVpn,
          isOwnVpn: evaluation.isOwnVpn,
          bypassed: evaluation.bypassed,
          riskScore: evaluation.riskScore,
          riskLevel: evaluation.riskLevel,
          category: evaluation.category,
          policyMode: evaluation.policyMode,
          asn: evaluation.asn,
          country: evaluation.country,
          signals: evaluation.signals,
          requestPath: '/admin/simulate',
          userAgent: 'StrictProxy-Admin-Simulator/1.0',
        });
      }

      const htmlPreview = !evaluation.allowed
        ? renderVpnDeniedHtml({ ...evaluation, supportUrl: policy.denyResponse.supportUrl })
        : null;

      res.json({
        evaluation,
        jsonResponse: !evaluation.allowed
          ? {
              error: evaluation.errorMessage,
              title: evaluation.errorTitle,
              code: evaluation.errorCode,
              riskScore: evaluation.riskScore,
              riskLevel: evaluation.riskLevel,
              category: evaluation.category,
              bypassHint: 'Connect through your authorized StrictProxy VPN to bypass this restriction.',
            }
          : null,
        htmlPreview,
      });
    }),
  );

  router.get(
    '/api/v1/admin/vpn-policy/events',
    ...adminOnly,
    asyncHandler(async (req: Request, res: Response) => {
      res.setHeader('Cache-Control', 'no-store');
      const limit = Number(req.query.limit ?? 50);
      const events = await store.listEvents({
        verdict: typeof req.query.verdict === 'string' && req.query.verdict ? req.query.verdict : undefined,
        siteKeyId: typeof req.query.siteKeyId === 'string' && req.query.siteKeyId ? req.query.siteKeyId : undefined,
        ip: typeof req.query.ip === 'string' && req.query.ip ? req.query.ip : undefined,
        limit: Number.isFinite(limit) ? limit : 50,
      });
      const stats = await store.getStats();
      res.json({ events, stats });
    }),
  );

  return router;
}
