/**
 * @strict-proxy/gatekeeper — Official StrictProxy Gatekeeper SDK for Node.js & TypeScript.
 *
 * Protect any web app or API so only users connected through your StrictProxy
 * fleet (and optionally holding a paid plan) can access it, and enforce
 * enterprise VPN detection with automatic StrictProxy fleet bypass.
 */
export {
  Gatekeeper,
  TIER_RANK,
  clientIpOf,
  createGatekeeperMiddleware,
  entitlementTokenOf,
  entitlementTokenWithSourceOf,
  formatFetchError,
  safeReturnPath,
  tierSatisfies,
  verifyEntitlementToken,
} from './gatekeeper.js';
export {
  canonicalJson,
  loadSigningPublicKey,
  normalizePem,
  validatePublicKeyPem,
  verifyJson,
} from './crypto.js';
export {
  defaultSdkVpnPolicy,
  evaluateLocalVpnShield,
  matchCidr,
  renderVpnDeniedHtml,
} from './vpn-shield.js';
export type {
  AuthAllowedDecision,
  AuthDecision,
  AuthDeniedDecision,
  AuthInput,
  DenialReason,
  DenyResponseConfig,
  EntitlementClaims,
  EntitlementIdentity,
  EntitlementRejectReason,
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
export type {
  SignedVpnPolicyBundle,
  VpnCheckInitOptions,
  VpnCheckResult,
  VpnCheckVerdict,
  VpnPolicyConfig,
  VpnPolicyMode,
  VpnPolicyRule,
  VpnRiskLevel,
  VpnRuleAction,
  VpnSignal,
  VpnTrafficCategory,
} from './vpn-shield.js';

import type { EntitlementIdentity } from './types.js';
import type { VpnCheckResult } from './vpn-shield.js';

declare global {
  // eslint-disable-next-line @typescript-eslint/no-namespace
  namespace Express {
    interface Request {
      /** Present when the Gatekeeper middleware verified a signed entitlement token. */
      strictProxy?: EntitlementIdentity;
      /** Present when the Gatekeeper VPN Shield middleware evaluated the request. */
      strictProxyVpn?: VpnCheckResult;
    }
  }
}
