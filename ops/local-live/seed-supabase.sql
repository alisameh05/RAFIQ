-- Idempotent initial publication & channel seed for `local-live` after `alembic upgrade head`.
-- Run as `rafiq_local_migration` (or Supabase `postgres`).

BEGIN;

INSERT INTO rafiq_fixture.controlled_use_publication (singleton, version, conditions)
VALUES (
    true,
    'controlled-use-1',
    '{
        "stationary": "Set up and operate driver controls while stationary.",
        "supervised": "Use the approved supervised procedure when the vehicle is moving.",
        "camera": "Check the front-facing camera view at readiness.",
        "recording": "Choose separately at readiness whether to allow recording."
    }'::jsonb
)
ON CONFLICT (singleton) DO NOTHING;

UPDATE rafiq_fixture.emergency_channel_qualification
SET status = 'eligible'
WHERE channel = 'email';

COMMIT;
