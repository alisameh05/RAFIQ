"""Restrict optional chat providers to ChatGPT."""

from alembic import op

revision = "0028_chatgpt_only_chat"
down_revision = "0027_chat_lifecycle_recovery"


def upgrade():
    op.execute("""
        DELETE FROM rafiq_fixture.chat_link_states WHERE provider = 'claude';
        DELETE FROM rafiq_fixture.chat_connections WHERE provider = 'claude';
        DELETE FROM rafiq_fixture.chat_provider_qualification WHERE provider = 'claude';

        DO $$
        DECLARE
            entry record;
        BEGIN
            FOR entry IN
                SELECT c.conrelid::regclass AS table_name, c.conname AS constraint_name
                FROM pg_constraint c
                JOIN pg_namespace n ON n.oid = c.connamespace
                WHERE n.nspname = 'rafiq_fixture' AND c.contype = 'c'
                    AND c.conrelid IN (
                        'rafiq_fixture.chat_provider_qualification'::regclass,
                        'rafiq_fixture.chat_connections'::regclass,
                        'rafiq_fixture.chat_link_states'::regclass
                    )
                    AND (
                        pg_get_constraintdef(c.oid) LIKE '%claude%'
                        OR pg_get_constraintdef(c.oid) LIKE '%anthropic_hosted%'
                    )
            LOOP
                EXECUTE format('ALTER TABLE %s DROP CONSTRAINT %I', entry.table_name, entry.constraint_name);
            END LOOP;
        END
        $$;

        ALTER TABLE rafiq_fixture.chat_provider_qualification
            ADD CONSTRAINT chat_provider_qualification_chatgpt_only CHECK (provider = 'chatgpt');
        ALTER TABLE rafiq_fixture.chat_provider_qualification
            ADD CONSTRAINT chat_provider_qualification_adapter_chatgpt_only
            CHECK (adapter_kind IN ('none', 'local_test', 'openai_hosted'));
        ALTER TABLE rafiq_fixture.chat_connections
            ADD CONSTRAINT chat_connections_chatgpt_only CHECK (provider = 'chatgpt');
        ALTER TABLE rafiq_fixture.chat_link_states
            ADD CONSTRAINT chat_link_states_chatgpt_only CHECK (provider = 'chatgpt');
    """)


def downgrade():
    raise RuntimeError("Preserve optional chat connection history and repair forward")
