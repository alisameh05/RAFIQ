"""Add atomic M01 account lifecycle transition routines and durable idempotency table."""

from alembic import op

revision = "0033_admin_account_lifecycle"
down_revision = "0032_admin_service_health"


def upgrade():
    op.execute("""
        CREATE TABLE rafiq_fixture.admin_support_lifecycle_ops (
            id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
            actor_id uuid NOT NULL REFERENCES rafiq_fixture.admin_principals(id),
            account_id uuid NOT NULL,
            action text NOT NULL CHECK (action IN ('suspend', 'reinstate')),
            reason_code text NOT NULL CHECK (length(reason_code) BETWEEN 1 AND 64),
            idempotency_key text NOT NULL CHECK (length(idempotency_key) BETWEEN 1 AND 128),
            state text NOT NULL CHECK (state IN ('pending', 'committed', 'failed')),
            result_account jsonb,
            request_id text NOT NULL CHECK (length(request_id) BETWEEN 1 AND 128),
            created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
            updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
            UNIQUE (actor_id, idempotency_key)
        );

        CREATE INDEX admin_support_lifecycle_ops_account_idx
            ON rafiq_fixture.admin_support_lifecycle_ops (account_id, created_at DESC);

        GRANT SELECT, INSERT, UPDATE ON rafiq_fixture.admin_support_lifecycle_ops TO rafiq_admin_auth;

        CREATE FUNCTION rafiq_fixture.m01_support_lifecycle_target(p_account_id uuid)
        RETURNS TABLE (
            account_id uuid,
            clerk_subject text,
            registered_email text,
            verification_status text,
            account_status text,
            signed_up_at timestamptz,
            provider_revision bigint,
            restriction_revision bigint,
            fresh_session_after bigint
        )
        LANGUAGE sql
        SECURITY DEFINER
        SET search_path = pg_catalog, rafiq_fixture
        AS $$
            SELECT
                a.id AS account_id,
                a.clerk_subject AS clerk_subject,
                a.registered_email AS registered_email,
                CASE WHEN a.email_verified THEN 'verified' ELSE 'unverified' END AS verification_status,
                CASE
                    WHEN a.restricted OR l.state = 'restricted' THEN 'restricted'
                    ELSE 'active'
                END AS account_status,
                a.created_at AS signed_up_at,
                COALESCE(l.provider_revision, 0) AS provider_revision,
                COALESCE(l.restriction_revision, 0) AS restriction_revision,
                COALESCE(l.fresh_session_after, 0) AS fresh_session_after
            FROM rafiq_fixture.driver_accounts AS a
            LEFT JOIN rafiq_fixture.driver_identity_lifecycle AS l
                ON l.clerk_subject = a.clerk_subject
            WHERE a.id = p_account_id
              AND a.registered_email IS NOT NULL
              AND (l.state IS NULL OR l.state <> 'deleted')
              AND NOT EXISTS (
                  SELECT 1 FROM rafiq_fixture.lifecycle_events AS e
                  WHERE e.kind = 'account' AND e.reference = a.clerk_subject AND e.reason = 'deleted'
              );
        $$;

        REVOKE ALL ON FUNCTION rafiq_fixture.m01_support_lifecycle_target(uuid) FROM PUBLIC;
        GRANT EXECUTE ON FUNCTION rafiq_fixture.m01_support_lifecycle_target(uuid) TO rafiq_admin_auth;

        CREATE FUNCTION rafiq_fixture.m01_apply_account_lifecycle(
            p_account_id uuid,
            p_action text,
            p_provider_revision bigint,
            p_fresh_session_after bigint
        )
        RETURNS TABLE (
            outcome text,
            account_id uuid,
            clerk_subject text,
            registered_email text,
            verification_status text,
            account_status text,
            signed_up_at timestamptz
        )
        LANGUAGE plpgsql
        SECURITY DEFINER
        SET search_path = pg_catalog, rafiq_fixture
        AS $$
        #variable_conflict use_column
        DECLARE
            acct record;
            v_life_state text;
            v_provider_rev bigint := 0;
            v_restriction_rev bigint := 0;
            v_fresh_after bigint := 0;
            current_status text;
            next_provider bigint;
            next_restriction bigint;
            next_cutoff bigint;
        BEGIN
            IF p_action NOT IN ('suspend', 'reinstate') THEN
                RAISE EXCEPTION 'Invalid lifecycle action';
            END IF;

            SELECT a.id, a.clerk_subject, a.registered_email, a.email_verified, a.restricted, a.created_at
            INTO acct
            FROM rafiq_fixture.driver_accounts AS a
            WHERE a.id = p_account_id
              AND a.registered_email IS NOT NULL
            FOR UPDATE;

            IF NOT FOUND THEN
                RETURN QUERY SELECT 'not_found'::text, NULL::uuid, NULL::text, NULL::text, NULL::text, NULL::text, NULL::timestamptz;
                RETURN;
            END IF;

            PERFORM pg_advisory_xact_lock(hashtextextended(acct.clerk_subject, 6140));

            SELECT l.state, COALESCE(l.provider_revision, 0), COALESCE(l.restriction_revision, 0), COALESCE(l.fresh_session_after, 0)
            INTO v_life_state, v_provider_rev, v_restriction_rev, v_fresh_after
            FROM rafiq_fixture.driver_identity_lifecycle AS l
            WHERE l.clerk_subject = acct.clerk_subject;

            IF NOT FOUND THEN
                v_life_state := NULL;
                v_provider_rev := 0;
                v_restriction_rev := 0;
                v_fresh_after := 0;
            END IF;

            IF v_life_state = 'deleted' OR EXISTS (
                SELECT 1 FROM rafiq_fixture.lifecycle_events AS e
                WHERE e.kind = 'account' AND e.reference = acct.clerk_subject AND e.reason = 'deleted'
            ) THEN
                RETURN QUERY SELECT 'not_found'::text, NULL::uuid, NULL::text, NULL::text, NULL::text, NULL::text, NULL::timestamptz;
                RETURN;
            END IF;

            current_status := CASE
                WHEN acct.restricted OR v_life_state = 'restricted' THEN 'restricted'
                ELSE 'active'
            END;

            IF (p_action = 'suspend' AND current_status = 'restricted')
               OR (p_action = 'reinstate' AND current_status = 'active') THEN
                RETURN QUERY SELECT
                    'conflict'::text,
                    acct.id,
                    acct.clerk_subject,
                    acct.registered_email,
                    CASE WHEN acct.email_verified THEN 'verified' ELSE 'unverified' END,
                    current_status,
                    acct.created_at;
                RETURN;
            END IF;

            next_provider := GREATEST(v_provider_rev, COALESCE(p_provider_revision, 0));

            IF p_action = 'suspend' THEN
                next_restriction := GREATEST(v_restriction_rev, next_provider);
                next_cutoff := GREATEST(v_fresh_after, next_provider, COALESCE(p_fresh_session_after, 0));

                UPDATE rafiq_fixture.driver_accounts
                SET restricted = true
                WHERE id = acct.id;

                INSERT INTO rafiq_fixture.driver_identity_lifecycle
                    (clerk_subject, state, provider_revision, restriction_revision, fresh_session_after)
                VALUES
                    (acct.clerk_subject, 'restricted', next_provider, next_restriction, next_cutoff)
                ON CONFLICT ON CONSTRAINT driver_identity_lifecycle_pkey DO UPDATE SET
                    state = 'restricted',
                    provider_revision = GREATEST(driver_identity_lifecycle.provider_revision, EXCLUDED.provider_revision),
                    restriction_revision = GREATEST(driver_identity_lifecycle.restriction_revision, EXCLUDED.restriction_revision),
                    fresh_session_after = GREATEST(driver_identity_lifecycle.fresh_session_after, EXCLUDED.fresh_session_after)
                WHERE driver_identity_lifecycle.state <> 'deleted';

                UPDATE rafiq_fixture.workspace_links
                SET deleted_at = COALESCE(deleted_at, clock_timestamp())
                WHERE driver_id = acct.id AND deleted_at IS NULL;

                current_status := 'restricted';
            ELSE
                next_restriction := v_restriction_rev;
                next_cutoff := GREATEST(v_fresh_after, next_provider, COALESCE(p_fresh_session_after, 0));

                UPDATE rafiq_fixture.driver_accounts
                SET restricted = false
                WHERE id = acct.id;

                INSERT INTO rafiq_fixture.driver_identity_lifecycle
                    (clerk_subject, state, provider_revision, restriction_revision, fresh_session_after)
                VALUES
                    (acct.clerk_subject, 'active', next_provider, next_restriction, next_cutoff)
                ON CONFLICT ON CONSTRAINT driver_identity_lifecycle_pkey DO UPDATE SET
                    state = 'active',
                    provider_revision = GREATEST(driver_identity_lifecycle.provider_revision, EXCLUDED.provider_revision),
                    fresh_session_after = GREATEST(driver_identity_lifecycle.fresh_session_after, EXCLUDED.fresh_session_after)
                WHERE driver_identity_lifecycle.state <> 'deleted';

                current_status := 'active';
            END IF;

            RETURN QUERY SELECT
                'committed'::text,
                acct.id,
                acct.clerk_subject,
                acct.registered_email,
                CASE WHEN acct.email_verified THEN 'verified' ELSE 'unverified' END,
                current_status,
                acct.created_at;
        END
        $$;

        REVOKE ALL ON FUNCTION rafiq_fixture.m01_apply_account_lifecycle(uuid, text, bigint, bigint) FROM PUBLIC;
        GRANT EXECUTE ON FUNCTION rafiq_fixture.m01_apply_account_lifecycle(uuid, text, bigint, bigint) TO rafiq_admin_auth;
    """)


def downgrade():
    op.execute("""
        REVOKE EXECUTE ON FUNCTION rafiq_fixture.m01_apply_account_lifecycle(uuid, text, bigint, bigint) FROM rafiq_admin_auth;
        DROP FUNCTION IF EXISTS rafiq_fixture.m01_apply_account_lifecycle(uuid, text, bigint, bigint);
        REVOKE EXECUTE ON FUNCTION rafiq_fixture.m01_support_lifecycle_target(uuid) FROM rafiq_admin_auth;
        DROP FUNCTION IF EXISTS rafiq_fixture.m01_support_lifecycle_target(uuid);
        DROP TABLE IF EXISTS rafiq_fixture.admin_support_lifecycle_ops;
    """)
