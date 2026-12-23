-- phase: expand
-- The devices whose Link refused a job (nack). A Link remembers its answer to every job id and gives that same answer
-- again to the same id, so a job it refused as busy is never sent to it again (server/jobs/store.js requeue). Empty for
-- every row before this, and the previous release never writes it.
ALTER TABLE run_jobs ADD COLUMN nacked_by text[] NOT NULL DEFAULT '{}';
