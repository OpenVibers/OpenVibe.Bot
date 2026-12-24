-- phase: expand
-- A job whose input is named by a ref may carry the old inline copy beside it for one release (`audio_b64` beside `audio`,
-- server/jobs/input-refs.js). `job` keeps neither copy; args_inline holds the copies only while the job may still be sent
-- again (until the Link answers it, or it is cancelled or refused), and args_inline_ended keeps their SHA-256 and size for
-- good. NULL for every row before this, and the previous release never writes them.
ALTER TABLE run_jobs ADD COLUMN args_inline jsonb;
ALTER TABLE run_jobs ADD COLUMN args_inline_ended jsonb;
