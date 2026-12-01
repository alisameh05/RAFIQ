from alembic import op

revision = "0012_phase_2_records"
down_revision = "0011_session_records"


OWNER = """
    driver_id IN (
        SELECT id FROM rafiq_fixture.driver_accounts
        WHERE clerk_subject = current_setting('rafiq.driver_subject', true)
    )
"""

ITEM_KINDS = (
    "'observationInterval', 'measurement', 'detection', "
    "'incident', 'warning', 'warningAcknowledgment'"
)
RECEIPT_STATUSES = (
    "'committed', 'duplicate', 'retryable', 'invalid', 'conflict', 'permanentlyIneligible'"
)


def upgrade():
    op.execute("""
        ALTER TABLE rafiq_fixture.session_items
        DROP CONSTRAINT session_items_kind_check
    """)
    op.execute(f"""
        ALTER TABLE rafiq_fixture.session_items
        ADD CONSTRAINT session_items_kind_check CHECK (kind IN ({ITEM_KINDS}))
    """)
    # A receipt can carry a durable non-committed outcome such as a bounded retry
    # or a terminal ineligibility. The API role still only inserts its own rows.
    op.execute("""
        ALTER TABLE rafiq_fixture.sync_receipts
        DROP CONSTRAINT sync_receipts_status_check
    """)
    op.execute(f"""
        ALTER TABLE rafiq_fixture.sync_receipts
        ADD CONSTRAINT sync_receipts_status_check CHECK (status IN ({RECEIPT_STATUSES}))
    """)
    # The validated output is written by the API-side analytics seam (worker
    # publication is a later phase) and read back only for the owning driver.
    op.execute(f"""
        CREATE POLICY analytics_results_insert ON rafiq_fixture.analytics_results
        FOR INSERT TO rafiq_api
        WITH CHECK ({OWNER})
    """)
    op.execute("""
        GRANT INSERT ON rafiq_fixture.analytics_results TO rafiq_api
    """)


def downgrade():
    op.execute("""
        REVOKE INSERT ON rafiq_fixture.analytics_results FROM rafiq_api
    """)
    op.execute("""
        DROP POLICY analytics_results_insert ON rafiq_fixture.analytics_results
    """)
    op.execute("""
        ALTER TABLE rafiq_fixture.sync_receipts
        DROP CONSTRAINT sync_receipts_status_check
    """)
    op.execute("""
        ALTER TABLE rafiq_fixture.sync_receipts
        ADD CONSTRAINT sync_receipts_status_check CHECK (status IN ('committed', 'invalid'))
    """)
    op.execute("""
        ALTER TABLE rafiq_fixture.session_items
        DROP CONSTRAINT session_items_kind_check
    """)
    op.execute("""
        ALTER TABLE rafiq_fixture.session_items
        ADD CONSTRAINT session_items_kind_check CHECK (kind IN ('observationInterval', 'measurement', 'detection'))
    """)
