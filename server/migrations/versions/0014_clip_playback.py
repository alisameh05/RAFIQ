from alembic import op

revision = "0014_clip_playback"
down_revision = "0013_clips"


def upgrade():
    op.execute("""
        ALTER TABLE rafiq_fixture.session_incidents
        ADD COLUMN started_ms bigint CHECK (started_ms BETWEEN 0 AND 9007199254740991)
    """)
    op.execute("""
        CREATE INDEX clips_owner_capture_idx
        ON rafiq_fixture.clips (driver_id, captured_at DESC, id DESC)
        WHERE deleted_at IS NULL
    """)


def downgrade():
    op.execute("DROP INDEX rafiq_fixture.clips_owner_capture_idx")
    op.execute("ALTER TABLE rafiq_fixture.session_incidents DROP COLUMN started_ms")
