"""Enterprise VPN Check & StrictProxy Bypass helpers for strict-proxy-gatekeeper."""

from __future__ import annotations

import html
import ipaddress
import json
import urllib.error
import urllib.request
from dataclasses import dataclass, field
from datetime import datetime, timezone
from typing import Any, Mapping, Optional, Sequence


@dataclass(frozen=True)
class VpnCheckResult:
    """Result returned by `Gatekeeper.check_vpn()` or `check_vpn_remote()`."""

    allowed: bool
    ip: Optional[str]
    is_vpn: bool
    is_own_vpn: bool
    bypassed: bool
    verdict: str
    risk_score: int
    risk_level: str
    policy_mode: str
    category: str
    asn: Optional[str] = None
    provider: Optional[str] = None
    country: Optional[str] = None
    signals: list[dict[str, Any]] = field(default_factory=list)
    status: int = 200
    code: Optional[str] = None
    title: Optional[str] = None
    message: Optional[str] = None
    redirect_url: Optional[str] = None
    html: Optional[str] = None
    evaluated_at: str = ""


BUILTIN_THREAT_CIDRS: tuple[tuple[str, str, str, str, int], ...] = (
    ("185.220.100.0/22", "tor", "Tor Exit Relay Network", "AS205100", 98),
    ("199.249.230.0/24", "tor", "Tor Exit Relay", "AS396507", 98),
    ("104.244.72.0/21", "tor", "Tor Exit Network", "AS53667", 95),
    ("193.218.118.0/24", "commercial_vpn", "Mullvad VPN", "AS39351", 92),
    ("146.70.0.0/16", "commercial_vpn", "M247 / Commercial VPN", "AS9009", 88),
    ("212.102.32.0/19", "commercial_vpn", "Datacamp / Commercial VPN", "AS212238", 88),
    ("185.156.72.0/22", "commercial_vpn", "NordVPN / PacketHub", "AS136787", 90),
    ("185.159.156.0/22", "commercial_vpn", "ProtonVPN Exit Pool", "AS209103", 90),
    ("194.187.248.0/22", "commercial_vpn", "Surfshark / VPN Pool", "AS206092", 88),
    ("162.159.192.0/22", "commercial_vpn", "Cloudflare WARP", "AS13335", 72),
    ("198.51.100.0/24", "commercial_vpn", "Documentation VPN Test Range", "AS64512", 85),
    ("203.0.113.0/24", "proxy", "Documentation Proxy Test Range", "AS64513", 80),
    ("3.0.0.0/8", "datacenter", "Amazon AWS EC2", "AS16509", 68),
    ("34.64.0.0/10", "datacenter", "Google Cloud Platform", "AS15169", 68),
    ("20.0.0.0/11", "datacenter", "Microsoft Azure", "AS8075", 68),
    ("104.131.0.0/16", "datacenter", "DigitalOcean Droplet", "AS14061", 74),
    ("95.216.0.0/15", "datacenter", "Hetzner Online", "AS24940", 74),
    ("51.38.0.0/16", "datacenter", "OVHcloud", "AS16276", 74),
    ("149.28.0.0/16", "datacenter", "Vultr / Choopa", "AS20473", 76),
    ("192.0.2.0/24", "datacenter", "Documentation Datacenter Test Range", "AS64514", 72),
)


def _match_cidr(ip: str, cidr: str) -> bool:
    try:
        return ipaddress.ip_address(ip) in ipaddress.ip_network(cidr, strict=False)
    except ValueError:
        return False


def render_vpn_denied_html(result: VpnCheckResult) -> str:
    """Render the branded in-app `VPN Detected — Access Denied` error page."""
    title = html.escape(result.title or "VPN Detected — Access Denied")
    msg = html.escape(
        result.message
        or "Access to this application is restricted while connected through an unauthorized VPN, proxy, or Tor exit node. Disconnect your VPN or connect through your authorized StrictProxy tunnel to continue."
    )
    code = html.escape(result.code or "VPN_DETECTED_ACCESS_DENIED")
    ip = html.escape(result.ip or "unavailable")
    category = html.escape((result.category or "vpn").replace("_", " "))
    detail = html.escape(result.provider or result.asn or "StrictProxy VPN Shield")
    ts = html.escape(result.evaluated_at or datetime.now(timezone.utc).isoformat())
    return (
        f"<!doctype html><html lang=\"en\"><head><meta charset=\"utf-8\" />"
        f"<meta name=\"viewport\" content=\"width=device-width, initial-scale=1\" />"
        f"<title>{title}</title></head>"
        f"<body style=\"margin:0;min-height:100vh;display:grid;place-items:center;"
        f"background:#0b0d10;color:#e6edf3;font:15px/1.5 system-ui,sans-serif;padding:24px\">"
        f"<main style=\"max-width:520px;width:100%;background:#14181d;border:1px solid #262d36;"
        f"border-radius:14px;padding:28px\">"
        f"<div style=\"display:inline-block;color:#f87171;background:rgba(248,113,113,.14);"
        f"padding:5px 10px;border-radius:6px;font:600 11px ui-monospace,monospace\">{code}</div>"
        f"<h1 style=\"margin:12px 0 8px;font-size:22px\">{title}</h1>"
        f"<p style=\"margin:0 0 16px;color:#8b97a6\">{msg}</p>"
        f"<p style=\"font:12px ui-monospace,monospace;color:#8b97a6\">"
        f"IP: {ip} · Score: {result.risk_score}/100 · {category} · {detail}</p>"
        f"<p style=\"margin:14px 0 0;font-size:13px;color:#d7fbe5\">"
        f"Authorized StrictProxy VPN users bypass this check automatically.</p>"
        f"<p style=\"margin:12px 0 0;font:11px ui-monospace,monospace;color:#6e7681\">{ts}</p>"
        f"</main></body></html>"
    )


def evaluate_vpn_local(
    ip: Optional[str],
    fleet_ips: Sequence[str],
    headers: Optional[Mapping[str, str]] = None,
    *,
    mode: str = "enforce",
    allow_own_vpn_bypass: bool = True,
    risk_threshold: int = 60,
    deny_title: str = "VPN Detected — Access Denied",
    deny_message: str = (
        "Access to this application is restricted while connected through an unauthorized VPN, "
        "proxy, or Tor exit node. Disconnect your VPN or connect through your authorized "
        "StrictProxy tunnel to continue."
    ),
) -> VpnCheckResult:
    """Offline VPN check matching the StrictProxy controller policy flow."""
    ts = datetime.now(timezone.utc).isoformat()
    if mode == "off":
        return VpnCheckResult(True, ip, False, False, False, "allow", 0, "clean", mode, "clean", evaluated_at=ts)

    if ip and ip in set(fleet_ips):
        if allow_own_vpn_bypass:
            return VpnCheckResult(
                True, ip, True, True, True, "bypass_own_vpn", 0, "clean", mode, "own_vpn",
                signals=[{"code": "OWN_STRICT_PROXY_FLEET", "source": "fleet", "weight": 0}],
                evaluated_at=ts,
            )
        return VpnCheckResult(
            mode == "monitor", ip, True, True, False,
            "monitor_flagged" if mode == "monitor" else "deny_vpn_detected",
            90, "critical", mode, "own_vpn",
            status=200 if mode == "monitor" else 403,
            code=None if mode == "monitor" else "VPN_DETECTED_ACCESS_DENIED",
            title=None if mode == "monitor" else deny_title,
            message=None if mode == "monitor" else deny_message,
            evaluated_at=ts,
        )

    if mode == "strict_fleet_only":
        r = VpnCheckResult(
            False, ip, False, False, False, "deny_vpn_detected", 100, "critical", mode, "commercial_vpn",
            status=403, code="VPN_DETECTED_ACCESS_DENIED", title=deny_title, message=deny_message, evaluated_at=ts,
        )
        return VpnCheckResult(**{**r.__dict__, "html": render_vpn_denied_html(r)})

    score = 0
    category = "clean"
    provider: Optional[str] = None
    asn: Optional[str] = None
    signals: list[dict[str, Any]] = []

    if ip:
        for cidr, cat, prov, entry_asn, weight in BUILTIN_THREAT_CIDRS:
            if _match_cidr(ip, cidr):
                score = weight
                category = cat
                provider = prov
                asn = entry_asn
                signals.append({"code": f"CIDR_{cat.upper()}", "label": prov, "weight": weight, "source": "intel_db"})
                break

    if headers:
        lower_hdrs = {k.lower(): v for k, v in headers.items()}
        for h in ("via", "forwarded", "proxy-connection", "x-proxy-id", "x-tor-exit"):
            if lower_hdrs.get(h):
                w = 95 if h == "x-tor-exit" else 42
                score = max(score, min(100, score + (w if score == 0 else 15)))
                if category == "clean":
                    category = "tor" if h == "x-tor-exit" else "suspicious_headers"
                signals.append({"code": f"HDR_{h.upper()}", "label": f"Proxy header {h}", "weight": w, "source": "headers"})

    should_deny = category in ("tor", "commercial_vpn", "proxy", "datacenter") and score >= risk_threshold
    if should_deny:
        allowed = mode == "monitor"
        r = VpnCheckResult(
            allowed=allowed, ip=ip, is_vpn=True, is_own_vpn=False, bypassed=False,
            verdict="monitor_flagged" if allowed else "deny_vpn_detected",
            risk_score=score,
            risk_level="critical" if score >= 90 else "high" if score >= 70 else "medium",
            policy_mode=mode, category=category, asn=asn, provider=provider, signals=signals,
            status=200 if allowed else 403,
            code=None if allowed else "VPN_DETECTED_ACCESS_DENIED",
            title=None if allowed else deny_title,
            message=None if allowed else deny_message,
            evaluated_at=ts,
        )
        return r if allowed else VpnCheckResult(**{**r.__dict__, "html": render_vpn_denied_html(r)})

    return VpnCheckResult(True, ip, False, False, False, "allow", score, "clean" if score < 20 else "low", mode, "clean", asn=asn, provider=provider, signals=signals, evaluated_at=ts)


def check_vpn_remote(
    controller_url: str,
    api_key: str,
    ip: Optional[str],
    headers: Optional[Mapping[str, str]] = None,
    *,
    timeout: float = 5.0,
) -> VpnCheckResult:
    """Call `POST /api/v1/gatekeeper/vpn-check` on the StrictProxy controller."""
    url = controller_url.rstrip("/") + "/api/v1/gatekeeper/vpn-check"
    payload = json.dumps({"ip": ip, "headers": dict(headers or {})}).encode("utf-8")
    req = urllib.request.Request(
        url,
        data=payload,
        method="POST",
        headers={
            "Authorization": f"Bearer {api_key}",
            "Content-Type": "application/json",
            "Accept": "application/json",
        },
    )
    with urllib.request.urlopen(req, timeout=timeout) as resp:
        d = json.loads(resp.read().decode("utf-8"))
    return VpnCheckResult(
        allowed=bool(d.get("allowed")),
        ip=d.get("ip"),
        is_vpn=bool(d.get("isVpn")),
        is_own_vpn=bool(d.get("isOwnVpn")),
        bypassed=bool(d.get("bypassed")),
        verdict=str(d.get("verdict", "allow")),
        risk_score=int(d.get("riskScore", 0)),
        risk_level=str(d.get("riskLevel", "clean")),
        policy_mode=str(d.get("policyMode", "enforce")),
        category=str(d.get("category", "clean")),
        asn=d.get("asn"),
        provider=d.get("provider"),
        country=d.get("country"),
        signals=list(d.get("signals") or []),
        status=int(d.get("httpStatus", 200)),
        code=d.get("errorCode"),
        title=d.get("errorTitle"),
        message=d.get("errorMessage"),
        redirect_url=d.get("redirectUrl"),
        html=d.get("html"),
        evaluated_at=str(d.get("evaluatedAt", "")),
    )
