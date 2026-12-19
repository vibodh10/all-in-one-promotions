-- Apply once with the reviewed migrator, never at app startup. One app per
-- existing credential database. No backfill, entitlement change or token copy.
BEGIN;
SET LOCAL lock_timeout = '2s';

-- Fail on an incompatible baseline before enabling the writer.
SELECT shop, installed_at, isgrandfathered FROM shops LIMIT 0;
SELECT shop, access_token, refresh_token, scope, access_token_expires_at,
       refresh_token_expires_at, token_type, migrated_at, updated_at
FROM shop_tokens LIMIT 0;

DO $check$
DECLARE target regclass;
BEGIN
    FOREACH target IN ARRAY ARRAY['shops'::regclass, 'shop_tokens'::regclass] LOOP
        IF NOT EXISTS (
            SELECT FROM pg_index i JOIN pg_attribute a
              ON a.attrelid=i.indrelid AND a.attnum=i.indkey[0]
            WHERE i.indrelid=target AND i.indisunique AND i.indisvalid AND i.indimmediate
              AND i.indpred IS NULL AND i.indnkeyatts=1 AND a.attname='shop' AND a.attnotnull
        ) THEN
            RAISE EXCEPTION 'Missing required non-null unique shop key';
        END IF;
    END LOOP;
END $check$;

CREATE TABLE merchant_onboarding (
    shop text PRIMARY KEY,
    app_key text NOT NULL,
    shop_gid text,
    installation_gid text,
    installation_started timestamptz,
    generation bigint NOT NULL DEFAULT 0,
    credential_version bigint NOT NULL DEFAULT 0,
    version bigint NOT NULL DEFAULT 0,
    status text NOT NULL DEFAULT 'new'
        CHECK (status IN ('new','active','uninstalled','uncertain','held','reauth')),
    verified_at timestamptz,
    last_uninstall timestamptz,
    last_event text,
    owner_id uuid,
    lease_until timestamptz,
    last_commit uuid,
    retry_after timestamptz,
    UNIQUE (app_key, shop_gid),
    CHECK ((owner_id IS NULL) = (lease_until IS NULL))
);
COMMIT;
