-- Enterprise VPN Check Policy rules and detection telemetry events.

CREATE TABLE IF NOT EXISTS "vpn_policy_rules" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "type" text NOT NULL,
  "value" text NOT NULL,
  "action" text NOT NULL,
  "label" text DEFAULT '' NOT NULL,
  "enabled" boolean DEFAULT true NOT NULL,
  "created_by" uuid REFERENCES "users"("id") ON DELETE set null,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL
);

CREATE INDEX IF NOT EXISTS "vpn_policy_rules_enabled_idx" ON "vpn_policy_rules" ("enabled");
CREATE INDEX IF NOT EXISTS "vpn_policy_rules_type_value_idx" ON "vpn_policy_rules" ("type", "value");

CREATE TABLE IF NOT EXISTS "vpn_check_events" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "site_key_id" uuid REFERENCES "gatekeeper_keys"("id") ON DELETE set null,
  "site_name" text,
  "client_ip" text,
  "verdict" text NOT NULL,
  "allowed" boolean NOT NULL,
  "is_vpn" boolean DEFAULT false NOT NULL,
  "is_own_vpn" boolean DEFAULT false NOT NULL,
  "bypassed" boolean DEFAULT false NOT NULL,
  "risk_score" integer DEFAULT 0 NOT NULL,
  "risk_level" text DEFAULT 'clean' NOT NULL,
  "category" text DEFAULT 'clean' NOT NULL,
  "policy_mode" text DEFAULT 'enforce' NOT NULL,
  "asn" text,
  "country" text,
  "signals" jsonb DEFAULT '[]'::jsonb NOT NULL,
  "request_path" text,
  "user_agent" text,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL
);

CREATE INDEX IF NOT EXISTS "vpn_check_events_created_idx" ON "vpn_check_events" ("created_at");
CREATE INDEX IF NOT EXISTS "vpn_check_events_verdict_idx" ON "vpn_check_events" ("verdict");
CREATE INDEX IF NOT EXISTS "vpn_check_events_site_idx" ON "vpn_check_events" ("site_key_id");
