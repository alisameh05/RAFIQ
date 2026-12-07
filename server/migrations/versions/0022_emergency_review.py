"""Retain the reason an emergency sequence stopped for owner-only review."""

from alembic import op

revision = "0022_emergency_review"
down_revision = "0021_paired_study"


def upgrade():
    op.execute("""
        ALTER TABLE rafiq_fixture.emergency_sequences
            ADD COLUMN stop_reason text CHECK (
                stop_reason IS NULL OR (
                    stop_reason IN ('canceled', 'recovered', 'paused', 'observationLost',
                                    'ended', 'revoked', 'disconnected') AND invalidated_at IS NOT NULL
                )
            );
        GRANT UPDATE (stop_reason) ON rafiq_fixture.emergency_sequences TO rafiq_api;
    """)


def downgrade():
    op.execute("ALTER TABLE rafiq_fixture.emergency_sequences DROP COLUMN stop_reason")
