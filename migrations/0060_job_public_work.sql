-- phase: expand
-- Authoritative public-work attestation for jobs (item 172, plan-ai-activity-1217): the dispatching
-- first-party service (Run, the payer — the only caller the jobs API accepts) attests at dispatch
-- time that the job's work is public. Bot records the attestation verbatim; the ai.activity
-- producer counts a succeeded job ONLY when it is set. Success, machine ownership and consent to
-- lend (shared_jobs) prove nothing about publicity, and legacy rows default false (unknown work
-- is never counted).
ALTER TABLE run_jobs ADD COLUMN IF NOT EXISTS public_work boolean NOT NULL DEFAULT false;
