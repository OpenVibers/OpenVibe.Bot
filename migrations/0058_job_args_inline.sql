-- phase: expand
-- A job whose input is named by a ref may carry the old inline copy beside it for one release (`audio_b64` beside `audio`,
-- server/jobs/input-refs.js). run_jobs never holds the copy: args_inline_ended keeps its SHA-256 and size for good. The
-- copy itself (a person's voice) waits in run_job_inputs only while the job may still be sent again on a reconnect: until
-- the Link answers it, it is cancelled or refused, or its own ttl runs out (expires_at, ms: created_at + ttl_ms). Nothing
-- reads a row past expires_at, a sweep deletes it a minute later at most, and it goes with the account (server/account-data.js).
-- NULL / no row for every job before this, and the previous release never writes them.
ALTER TABLE run_jobs ADD COLUMN args_inline_ended jsonb;

CREATE TABLE run_job_inputs (
    job_id     text PRIMARY KEY REFERENCES run_jobs (id) ON DELETE CASCADE,
    subject    text,                -- the job's own subject (user:usr_…): erased with the account
    inline     jsonb NOT NULL,      -- { "<name>_b64": "<base64>" }: the copies the job's `job` leaves out
    expires_at bigint NOT NULL
);
CREATE INDEX run_job_inputs_expires ON run_job_inputs (expires_at);
