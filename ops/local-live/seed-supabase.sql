-- Idempotent initial publication & channel seed for `local-live` after `alembic upgrade head`.
-- Run as `rafiq_local_migration`, which owns the migrated tables. Supabase `postgres` is not a
-- superuser and gets `permission denied` here, so do not use the SQL Editor (see docs/LOCAL_LIVE.md).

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

-- Baseline A05 Release Readiness catalog for the Phase 9 local-live gates. Every gate starts
-- `pending`, matching the dispositions in the linked records. The release owner records a result
-- by updating its row as `rafiq_local_migration`. Reruns never overwrite a recorded result.
INSERT INTO rafiq_fixture.admin_release_gates
    (gate_id, display_order, status, last_verified_at, evidence_reference, supporting_detail)
VALUES
    ('public-launch', 1, 'pending', NULL,
     'https://github.com/alisameh05/RAFIQ/blob/master/docs/IMPLEMENTATION_GUIDE.md#7-day-17-approval-and-day-18-release-record',
     'Ali Sameh approves the exact public release candidate. Production rollout needs its own evidence.'),
    ('campus-demo', 2, 'pending', NULL,
     'https://github.com/alisameh05/RAFIQ/blob/master/docs/PRD.md#81-public-signup-milestone-and-rollout',
     'The campus demo needs its own evidence, separate from the public release.'),
    ('local-live-readiness', 3, 'pending', NULL,
     'https://github.com/alisameh05/RAFIQ/blob/master/docs/PHASE_9_LOCAL_READINESS_VERIFICATION.md',
     'J1-J8 local-live sign-off across all 45 touchpoints against cloud Supabase, Clerk Dev and Resend.'),
    ('emergency-email', 4, 'pending', NULL,
     'https://github.com/alisameh05/RAFIQ/blob/master/docs/PHASE_4_LIVE_EMAIL_QUALIFICATION.md',
     'Live accepted and delivered dispatch to an approved test recipient is not recorded yet.'),
    ('admin-console-live', 5, 'pending', NULL,
     'https://github.com/alisameh05/RAFIQ/blob/master/docs/PHASE_8_J8_EVIDENCE.md',
     'Local J8 fixture evidence is recorded. Live A01-A09 verification against cloud Supabase is pending.'),
    ('optional-chat-chatgpt', 6, 'pending', NULL,
     'https://github.com/alisameh05/RAFIQ/blob/master/docs/PHASE_7_CHATGPT_QUALIFICATION.md',
     'Hosted ChatGPT qualification (REQ-09) is pending. Optional chat stays notQualified.')
ON CONFLICT (gate_id) DO NOTHING;

COMMIT;
