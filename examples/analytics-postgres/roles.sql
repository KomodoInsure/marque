-- Least-privilege logins for the event log. Run it as the owner, after schema.sql.
--
-- 1. Production needs the schema "marque_analytics", and test needs "marque_analytics_test". If a
--    database has only one of them, run only that part. Each part is one transaction.
-- 2. Replace every <REPLACE_WITH_STRONG_RANDOM_PASSWORD> with a different value, for example from
--    `openssl rand -hex 32`. Hex needs no escaping in a URL. An unchanged placeholder stops the part.
-- 3. Never commit the edited copy. The Supabase SQL Editor can keep it as a snippet: delete that.
--
-- Running a part again sets the passwords again, which is also how to rotate them.
--
-- NO ROLE HERE CAN DELETE. pruneDelivered() needs DELETE, so run retention as the owner or as the
-- optional maintenance role at the end. Never grant DELETE to an ingress or worker role.
--
-- The grants are the output of createPostgresGrantsSql() in analytics/postgres.mjs.

-- === Production ================================================================

BEGIN;

-- The reader is optional. To leave it out, delete its line here and its statements below.
DO $$
DECLARE
  login RECORD;
BEGIN
  FOR login IN
    SELECT * FROM (VALUES
      ('marque_analytics_reader', '<REPLACE_WITH_STRONG_RANDOM_PASSWORD>'),
      ('marque_analytics_ingress', '<REPLACE_WITH_STRONG_RANDOM_PASSWORD>'),
      ('marque_analytics_worker', '<REPLACE_WITH_STRONG_RANDOM_PASSWORD>')
    ) AS given (role_name, role_password)
  LOOP
    IF login.role_password LIKE '<REPLACE%' OR length(login.role_password) < 32 THEN
      RAISE EXCEPTION 'marque: set a random password of at least 32 characters for %', login.role_name;
    END IF;
    IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = login.role_name) THEN
      EXECUTE format('ALTER ROLE %I LOGIN PASSWORD %L', login.role_name, login.role_password);
    ELSE
      EXECUTE format('CREATE ROLE %I LOGIN PASSWORD %L NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS',
        login.role_name, login.role_password);
    END IF;
  END LOOP;
END
$$;

ALTER ROLE "marque_analytics_ingress" SET statement_timeout = '2500ms';
ALTER ROLE "marque_analytics_ingress" SET idle_in_transaction_session_timeout = '5000ms';
ALTER ROLE "marque_analytics_worker" SET statement_timeout = '5000ms';
ALTER ROLE "marque_analytics_worker" SET idle_in_transaction_session_timeout = '5000ms';
ALTER ROLE "marque_analytics_reader" SET statement_timeout = '10000ms';
ALTER ROLE "marque_analytics_reader" SET idle_in_transaction_session_timeout = '5000ms';

-- Marque analytics grants. Nothing here is for PUBLIC or an API role.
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

-- Ingress: store an event, and recognize a repeat. The id column is GENERATED ALWAYS AS
-- IDENTITY, so an INSERT needs no privilege on its sequence.
GRANT USAGE ON SCHEMA "marque_analytics" TO "marque_analytics_ingress";
GRANT INSERT (idempotency_key, payload_sha256, schema_version, event_ts, environment, adapter, page, reader, result, reason, html_bytes_before, html_bytes_after, canonical_event) ON TABLE "marque_analytics"."events" TO "marque_analytics_ingress";
GRANT SELECT (id, idempotency_key, payload_sha256) ON TABLE "marque_analytics"."events" TO "marque_analytics_ingress";

-- Worker: lease and settle events. It cannot insert, delete or change what was stored.
GRANT USAGE ON SCHEMA "marque_analytics" TO "marque_analytics_worker";
GRANT SELECT ON TABLE "marque_analytics"."events" TO "marque_analytics_worker";
GRANT UPDATE (delivery_state, delivery_count, available_at, lease_owner, lease_token, lease_expires_at, delivered_at, dead_lettered_at, last_error_reason, last_error_status, dead_letter_poison, dead_letter_exhausted, updated_at) ON TABLE "marque_analytics"."events" TO "marque_analytics_worker";

-- Reader: reports.
GRANT USAGE ON SCHEMA "marque_analytics" TO "marque_analytics_reader";
GRANT SELECT ON TABLE "marque_analytics"."events" TO "marque_analytics_reader";

COMMIT;

-- === Test and preview ==========================================================

BEGIN;

DO $$
DECLARE
  login RECORD;
BEGIN
  FOR login IN
    SELECT * FROM (VALUES
      ('marque_analytics_test_ingress', '<REPLACE_WITH_STRONG_RANDOM_PASSWORD>'),
      ('marque_analytics_test_worker', '<REPLACE_WITH_STRONG_RANDOM_PASSWORD>')
    ) AS given (role_name, role_password)
  LOOP
    IF login.role_password LIKE '<REPLACE%' OR length(login.role_password) < 32 THEN
      RAISE EXCEPTION 'marque: set a random password of at least 32 characters for %', login.role_name;
    END IF;
    IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = login.role_name) THEN
      EXECUTE format('ALTER ROLE %I LOGIN PASSWORD %L', login.role_name, login.role_password);
    ELSE
      EXECUTE format('CREATE ROLE %I LOGIN PASSWORD %L NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS',
        login.role_name, login.role_password);
    END IF;
  END LOOP;
END
$$;

ALTER ROLE "marque_analytics_test_ingress" SET statement_timeout = '2500ms';
ALTER ROLE "marque_analytics_test_ingress" SET idle_in_transaction_session_timeout = '5000ms';
ALTER ROLE "marque_analytics_test_worker" SET statement_timeout = '5000ms';
ALTER ROLE "marque_analytics_test_worker" SET idle_in_transaction_session_timeout = '5000ms';

-- Marque analytics grants. Nothing here is for PUBLIC or an API role.
REVOKE ALL ON SCHEMA "marque_analytics_test" FROM PUBLIC;
REVOKE ALL ON TABLE "marque_analytics_test"."events" FROM PUBLIC;
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'anon') THEN
    REVOKE ALL ON SCHEMA "marque_analytics_test" FROM "anon";
    REVOKE ALL ON TABLE "marque_analytics_test"."events" FROM "anon";
  END IF;
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'authenticated') THEN
    REVOKE ALL ON SCHEMA "marque_analytics_test" FROM "authenticated";
    REVOKE ALL ON TABLE "marque_analytics_test"."events" FROM "authenticated";
  END IF;
END
$$;

-- Ingress: store an event, and recognize a repeat. The id column is GENERATED ALWAYS AS
-- IDENTITY, so an INSERT needs no privilege on its sequence.
GRANT USAGE ON SCHEMA "marque_analytics_test" TO "marque_analytics_test_ingress";
GRANT INSERT (idempotency_key, payload_sha256, schema_version, event_ts, environment, adapter, page, reader, result, reason, html_bytes_before, html_bytes_after, canonical_event) ON TABLE "marque_analytics_test"."events" TO "marque_analytics_test_ingress";
GRANT SELECT (id, idempotency_key, payload_sha256) ON TABLE "marque_analytics_test"."events" TO "marque_analytics_test_ingress";

-- Worker: lease and settle events. It cannot insert, delete or change what was stored.
GRANT USAGE ON SCHEMA "marque_analytics_test" TO "marque_analytics_test_worker";
GRANT SELECT ON TABLE "marque_analytics_test"."events" TO "marque_analytics_test_worker";
GRANT UPDATE (delivery_state, delivery_count, available_at, lease_owner, lease_token, lease_expires_at, delivered_at, dead_lettered_at, last_error_reason, last_error_status, dead_letter_poison, dead_letter_exhausted, updated_at) ON TABLE "marque_analytics_test"."events" TO "marque_analytics_test_worker";

COMMIT;

-- === Optional: a maintenance role for retention ================================
-- Only for an operator or a separate retention job. Its URL never belongs in the ingress or the
-- forwarder. Create the login "marque_analytics_maintenance" as above, then run:
--
--   ALTER ROLE "marque_analytics_maintenance" SET statement_timeout = '30000ms';
--   ALTER ROLE "marque_analytics_maintenance" SET idle_in_transaction_session_timeout = '5000ms';
--   GRANT USAGE ON SCHEMA "marque_analytics" TO "marque_analytics_maintenance";
--   -- UPDATE (updated_at): pruneDelivered() uses FOR UPDATE SKIP LOCKED, which needs UPDATE on at least one column. Stored events stay unchangeable.
--   GRANT SELECT, DELETE, UPDATE (updated_at) ON TABLE "marque_analytics"."events" TO "marque_analytics_maintenance";
