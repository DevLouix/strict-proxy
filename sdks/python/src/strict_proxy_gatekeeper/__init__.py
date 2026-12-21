"""Official StrictProxy Gatekeeper SDK for Python."""

from .crypto import (
    canonical_json,
    load_signing_public_key,
    normalize_pem,
    validate_public_key_pem,
    verify_json,
)
from .gatekeeper import (
    TIER_RANK,
    AuthDecision,
    EntitlementIdentity,
    EntitlementVerification,
    Gatekeeper,
    PassHandoffResult,
    client_ip_of,
    entitlement_token_of,
    entitlement_token_with_source_of,
    safe_return_path,
    tier_satisfies,
    verify_entitlement_token,
)
from .vpn_shield import (
    VpnCheckResult,
    check_vpn_remote,
    evaluate_vpn_local,
    render_vpn_denied_html,
)

__version__ = "0.3.0"

__all__ = [
    "__version__",
    "AuthDecision",
    "EntitlementIdentity",
    "EntitlementVerification",
    "Gatekeeper",
    "PassHandoffResult",
    "TIER_RANK",
    "VpnCheckResult",
    "canonical_json",
    "check_vpn_remote",
    "client_ip_of",
    "entitlement_token_of",
    "entitlement_token_with_source_of",
    "evaluate_vpn_local",
    "load_signing_public_key",
    "normalize_pem",
    "render_vpn_denied_html",
    "safe_return_path",
    "validate_public_key_pem",
    "tier_satisfies",
    "verify_entitlement_token",
    "verify_json",
]
