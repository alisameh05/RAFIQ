"""Persist structured detection/observation dataset rows with owner RLS."""

from alembic import op

revision = "0035_dataset_rows"
down_revision = "0034_admin_audit"

OWNER = """
    driver_id IN (
        SELECT id FROM rafiq_fixture.driver_accounts
        WHERE clerk_subject = current_setting('rafiq.driver_subject', true)
    )
"""

ITEM_KINDS_WITH_DATASET = (
    "'observationInterval', 'measurement', 'detection', "
    "'incident', 'warning', 'warningAcknowledgment', 'datasetRecord'"
)
PREVIOUS_ITEM_KINDS = (
    "'observationInterval', 'measurement', 'detection', "
    "'incident', 'warning', 'warningAcknowledgment'"
)


def upgrade():
    op.execute("""
        ALTER TABLE rafiq_fixture.session_items
        DROP CONSTRAINT session_items_kind_check
    """)
    op.execute(f"""
        ALTER TABLE rafiq_fixture.session_items
        ADD CONSTRAINT session_items_kind_check CHECK (kind IN ({ITEM_KINDS_WITH_DATASET}))
    """)
    op.execute(f"""
        CREATE TABLE rafiq_fixture.session_dataset_rows (
            item_id uuid PRIMARY KEY,
            session_id uuid NOT NULL,
            driver_id uuid NOT NULL,
            recorded_at timestamptz NOT NULL,
            at_ms bigint NOT NULL CHECK (at_ms >= 0),
            behavior text NOT NULL CHECK (
                behavior IN ('Normal', 'Drowsy', 'Distracted', 'Using Phone', 'Eating', 'Drinking')
            ),
            ear double precision CHECK (ear IS NULL OR (ear >= 0 AND ear <= 2)),
            head_pose text CHECK (head_pose IS NULL OR head_pose IN ('Forward', 'Down/Side', 'Left', 'Right')),
            confidence double precision NOT NULL CHECK (confidence >= 0 AND confidence <= 1),
            alert text NOT NULL CHECK (alert IN ('ON', 'OFF')),
            created_at timestamptz NOT NULL DEFAULT now(),
            UNIQUE (item_id, session_id, driver_id),
            FOREIGN KEY (item_id, session_id, driver_id)
                REFERENCES rafiq_fixture.session_items (item_id, session_id, driver_id) ON DELETE CASCADE
        );
        CREATE INDEX session_dataset_rows_session_idx
            ON rafiq_fixture.session_dataset_rows (driver_id, session_id, at_ms, recorded_at, item_id);
        ALTER TABLE rafiq_fixture.session_dataset_rows ENABLE ROW LEVEL SECURITY;
        ALTER TABLE rafiq_fixture.session_dataset_rows FORCE ROW LEVEL SECURITY;
        CREATE POLICY session_dataset_rows_select ON rafiq_fixture.session_dataset_rows
            FOR SELECT TO rafiq_api
            USING ({OWNER});
        CREATE POLICY session_dataset_rows_insert ON rafiq_fixture.session_dataset_rows
            FOR INSERT TO rafiq_api
            WITH CHECK ({OWNER});
        CREATE POLICY lifecycle_operator ON rafiq_fixture.session_dataset_rows
            FOR ALL TO CURRENT_USER USING (true) WITH CHECK (true);
        GRANT SELECT, INSERT ON rafiq_fixture.session_dataset_rows TO rafiq_api;
    """)


def downgrade():
    op.drop_table("session_dataset_rows", schema="rafiq_fixture")
    # The previous kind constraint cannot hold dataset items, so a downgrade
    # removes them with their receipts. Other session evidence is unchanged.
    op.execute("""
        DELETE FROM rafiq_fixture.session_items WHERE kind = 'datasetRecord'
    """)
    op.execute("""
        ALTER TABLE rafiq_fixture.session_items
        DROP CONSTRAINT session_items_kind_check
    """)
    op.execute(f"""
        ALTER TABLE rafiq_fixture.session_items
        ADD CONSTRAINT session_items_kind_check CHECK (kind IN ({PREVIOUS_ITEM_KINDS}))
    """)
