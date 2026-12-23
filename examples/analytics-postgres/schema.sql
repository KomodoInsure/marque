-- The production event log and outbox. Run it once as the owner, in the Supabase SQL Editor or with
-- psql, and then roles.sql. It is safe to repeat, but does not alter a table that already exists.
--
-- This is the output of createPostgresSchemaSql() in analytics/postgres.mjs. It creates no test
-- tables: the end of this file shows how. It grants nothing and has no row level security policy.
-- Never add this schema to the exposed schemas of Supabase's Data API.

-- Marque analytics event log and outbox. Private: reachable only by the roles you grant.
CREATE SCHEMA IF NOT EXISTS "marque_analytics";

CREATE TABLE IF NOT EXISTS "marque_analytics"."events" (
  id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  idempotency_key TEXT NOT NULL UNIQUE CHECK (idempotency_key ~ '^[A-Za-z0-9._-]{8,128}$'),
  payload_sha256 TEXT NOT NULL CHECK (payload_sha256 ~ '^[0-9a-f]{64}$'),
  received_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  schema_version TEXT NOT NULL CHECK (schema_version = 'marque.response.v1'),
  event_ts TIMESTAMPTZ NOT NULL,
  environment TEXT NOT NULL CHECK (environment IN ('production', 'test')),
  adapter TEXT NOT NULL CHECK (adapter IN ('cloudflare', 'vercel', 'aws', 'static', 'custom')),
  page TEXT NOT NULL CHECK (char_length(page) BETWEEN 1 AND 255),
  reader TEXT NOT NULL CHECK (reader IN ('ChatGPT-User', 'Claude-User', 'Perplexity-User')),
  result TEXT NOT NULL CHECK (result IN ('compact', 'original', 'error')),
  reason TEXT NOT NULL CHECK (reason ~ '^[a-z][a-z0-9_]{0,63}$'),
  html_bytes_before BIGINT NULL CHECK (html_bytes_before IS NULL OR (result <> 'error' AND html_bytes_before >= 0)),
  html_bytes_after BIGINT NULL CHECK (html_bytes_after IS NULL OR (result <> 'error' AND html_bytes_after >= 0)),
  canonical_event TEXT NOT NULL CHECK (octet_length(canonical_event) BETWEEN 2 AND 4096),
  delivery_state TEXT NOT NULL DEFAULT 'pending' CHECK (delivery_state IN ('pending', 'leased', 'delivered', 'dead_letter')),
  delivery_count INTEGER NOT NULL DEFAULT 0 CHECK (delivery_count >= 0),
  available_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  lease_owner TEXT NULL CHECK (lease_owner IS NULL OR char_length(lease_owner) BETWEEN 1 AND 128),
  lease_token TEXT NULL CHECK (lease_token IS NULL OR char_length(lease_token) BETWEEN 8 AND 128),
  lease_expires_at TIMESTAMPTZ NULL,
  delivered_at TIMESTAMPTZ NULL,
  dead_lettered_at TIMESTAMPTZ NULL,
  last_error_reason TEXT NULL CHECK (last_error_reason IS NULL OR last_error_reason ~ '^[a-z][a-z0-9_]{0,63}$'),
  last_error_status SMALLINT NULL CHECK (last_error_status IS NULL OR last_error_status BETWEEN 100 AND 599),
  dead_letter_poison BOOLEAN NOT NULL DEFAULT FALSE,
  dead_letter_exhausted BOOLEAN NOT NULL DEFAULT FALSE,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT "marque_delivery_state_fields" CHECK (
    (delivery_state = 'leased' AND lease_owner IS NOT NULL AND lease_token IS NOT NULL AND lease_expires_at IS NOT NULL
      AND delivery_count >= 1 AND delivered_at IS NULL AND dead_lettered_at IS NULL)
    OR (delivery_state = 'pending' AND lease_owner IS NULL AND lease_token IS NULL AND lease_expires_at IS NULL
      AND delivered_at IS NULL AND dead_lettered_at IS NULL)
    OR (delivery_state = 'delivered' AND delivered_at IS NOT NULL AND lease_owner IS NULL AND lease_token IS NULL
      AND lease_expires_at IS NULL AND dead_lettered_at IS NULL)
    OR (delivery_state = 'dead_letter' AND dead_lettered_at IS NOT NULL AND lease_owner IS NULL AND lease_token IS NULL
      AND lease_expires_at IS NULL AND delivered_at IS NULL)
  )
);

REVOKE ALL ON SCHEMA "marque_analytics" FROM PUBLIC;
REVOKE ALL ON TABLE "marque_analytics"."events" FROM PUBLIC;
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'anon') THEN
    REVOKE ALL ON SCHEMA "marque_analytics" FROM "anon";
    REVOKE ALL ON TABLE "marque_analytics"."events" FROM "anon";
  END IF;
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'authenticated') THEN
    REVOKE ALL ON SCHEMA "marque_analytics" FROM "authenticated";
    REVOKE ALL ON TABLE "marque_analytics"."events" FROM "authenticated";
  END IF;
END
$$;

CREATE INDEX IF NOT EXISTS "events_pending_fresh_idx" ON "marque_analytics"."events" (available_at, id) WHERE delivery_state = 'pending' AND delivery_count = 0;
CREATE INDEX IF NOT EXISTS "events_pending_env_idx" ON "marque_analytics"."events" (environment, available_at, id) WHERE delivery_state = 'pending' AND delivery_count = 0;
CREATE INDEX IF NOT EXISTS "events_pending_retry_idx" ON "marque_analytics"."events" (available_at, id) WHERE delivery_state = 'pending' AND delivery_count > 0;
CREATE INDEX IF NOT EXISTS "events_leased_expiry_idx" ON "marque_analytics"."events" (lease_expires_at, id) WHERE delivery_state = 'leased';
CREATE INDEX IF NOT EXISTS "events_dead_letter_idx" ON "marque_analytics"."events" (dead_lettered_at, id) WHERE delivery_state = 'dead_letter';
CREATE INDEX IF NOT EXISTS "events_reporting_idx" ON "marque_analytics"."events" (environment, event_ts DESC);
CREATE INDEX IF NOT EXISTS "events_retention_idx" ON "marque_analytics"."events" (delivery_state, received_at);

-- Test and preview events belong in a schema of their own, or better in another database. This prints
-- the same SQL for "marque_analytics_test". Run it from the repository root, then run what it prints:
--
--   node --input-type=module -e '
--     import { createPostgresSchemaSql } from "./analytics/postgres.mjs";
--     process.stdout.write(createPostgresSchemaSql({ schema: "marque_analytics_test" }));'
--
-- Without Node: sed 's/"marque_analytics"/"marque_analytics_test"/g' schema.sql
